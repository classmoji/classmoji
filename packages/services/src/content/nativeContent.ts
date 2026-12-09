/**
 * The content store of a git-less (NATIVE) classroom.
 *
 * A native classroom has no git host, so the files its content repo would hold
 * (pages' `content.json` and assets, decks, shared themes) live in Postgres:
 * `native_content_files` maps a path to a git blob sha, `native_content_blobs`
 * holds the bytes by that sha. `ContentService` calls this for a NATIVE
 * organization and answers in the shapes the Github path answers, so its
 * callers need no branch of their own.
 *
 * Scoping: every function takes the classroom id, and `nativeClassroomIdFor`
 * derives it from the organization row the server loaded (each native
 * classroom has an organization row of its own, `provider_id` `native:<id>`).
 * No function takes an id from a client.
 *
 * Writes are serialized per classroom (a transaction-scoped advisory lock), so
 * a compare-and-swap is a plain read, compare and write inside the lock. A
 * blob no file names any more (an orphan) is kept for a day from the moment it
 * was orphaned (`orphaned_at`: a stale editor's merge base, read by sha) and
 * then pruned, at every write. Orphans are also
 * bounded in bytes: every write keeps only the newest ones that fit both
 * `NATIVE_ORPHAN_MAX_BYTES` and what the quota leaves beside the live files,
 * so every stored blob, orphan or not, stays within `NATIVE_CONTENT_MAX_BYTES`.
 *
 * There are no branches: one tree per classroom. A ref read names the current
 * tree (`isCurrentRef`) or nothing.
 */

import { createHash, randomBytes } from 'node:crypto';
import getPrisma from '@classmoji/database';
import { REPO_REST_MAX_BYTES, formatMegabytes, isNativeOrg } from '@classmoji/utils';
import { RepoFileTooLargeError } from './repoLimits.ts';
import { gitBlobSha } from './gitlabContent.ts';

/** Git's blob sha of some bytes, the id Github and Gitlab give the same file. */
export { gitBlobSha };

/**
 * Most bytes one native classroom's content may hold: every file counted once
 * (a copy too), and every stored blob, orphans included, held under it.
 */
export const NATIVE_CONTENT_MAX_BYTES = 1024 * 1024 * 1024;

/** Most bytes of blobs no file names that one native classroom keeps. */
export const NATIVE_ORPHAN_MAX_BYTES = 256 * 1024 * 1024;

/** How long a blob no file names is kept before it is pruned. */
const ORPHAN_BLOB_TTL_HOURS = 24;

/** What a git-less classroom answers to a preview or any other branch write. */
export const NATIVE_NO_BRANCHES =
  'This classroom has no Github or Gitlab, so its pages and slides have no preview branches.';

/** The one branch a native classroom has. */
export const NATIVE_BRANCH = 'main';

type StatusError = Error & { status: number; code?: string };

function statusError(message: string, status: number, code?: string): StatusError {
  const error = new Error(message) as StatusError;
  error.status = status;
  if (code) error.code = code;
  return error;
}

/** A commit id for a native write: unique, shaped like a git sha, names no tree. */
export function nativeCommitId(): string {
  return randomBytes(20).toString('hex');
}

/**
 * Whether a ref names the native classroom's one tree. Its branch, `HEAD`, or
 * none at all. Any other ref (a preview branch, an old commit) names nothing:
 * there is no history to read it from.
 */
export function isCurrentRef(ref: string | undefined | null): boolean {
  return !ref || ref === NATIVE_BRANCH || ref === 'HEAD';
}

/** Thrown for a ref or branch a native classroom does not have (404 shaped, like git's). */
export function noSuchRef(ref: string): StatusError {
  return statusError(`This classroom has no git history or branches (${ref})`, 404);
}

/**
 * A repo-relative path, normalized: no leading or trailing slash, no empty,
 * `.` or `..` segment, no backslash or NUL. Throws a 400 for anything else, so
 * a path can never name a file outside the classroom's tree.
 */
export function normalizeNativePath(path: string, { allowRoot = false } = {}): string {
  const trimmed = String(path ?? '').replace(/^\/+|\/+$/g, '');
  if (!trimmed) {
    if (allowRoot) return '';
    throw statusError('A content path is required', 400);
  }
  if (/[\\\0]/.test(trimmed)) throw statusError(`Invalid content path: ${trimmed}`, 400);
  for (const segment of trimmed.split('/')) {
    if (!segment || segment === '.' || segment === '..') {
      throw statusError(`Invalid content path: ${trimmed}`, 400);
    }
  }
  return trimmed;
}

interface NativeOrgRef {
  provider?: string | null;
  provider_id?: string | null;
  id?: string | null;
  login?: string | null;
}

/**
 * The classroom whose store a NATIVE organization row names. From the row's
 * `provider_id` (`native:<classroom id>`, set when the classroom is made);
 * else, for a caller holding a partial row, from its id or, last, its login
 * when exactly one native organization has it. Throws when none answers: a
 * write must never land in a guessed classroom.
 */
export async function nativeClassroomIdFor(org: NativeOrgRef): Promise<string> {
  if (!isNativeOrg(org)) throw new Error('Not a git-less classroom organization');
  const fromProviderId = org.provider_id?.startsWith('native:')
    ? org.provider_id.slice('native:'.length)
    : null;
  if (fromProviderId) return fromProviderId;

  const prisma = getPrisma();
  if (org.id) {
    const classroom = await prisma.classroom.findFirst({
      where: { git_org_id: org.id },
      select: { id: true },
    });
    if (classroom) return classroom.id;
  } else if (org.login) {
    const rows = await prisma.gitOrganization.findMany({
      where: { provider: 'NATIVE', login: org.login },
      select: { provider_id: true },
      take: 2,
    });
    const only = rows.length === 1 ? rows[0]!.provider_id : null;
    if (only?.startsWith('native:')) return only.slice('native:'.length);
  }
  throw new Error('Could not resolve the git-less classroom of this organization');
}

type Tx = Parameters<Parameters<ReturnType<typeof getPrisma>['$transaction']>[0]>[0];

/** Run `fn` holding the classroom's write lock (released at commit or rollback). */
async function withClassroomLock<T>(classroomId: string, fn: (tx: Tx) => Promise<T>): Promise<T> {
  return getPrisma().$transaction(
    async tx => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${'native-content:' + classroomId}))`;
      return fn(tx);
    },
    // A 35 MB file is one statement; leave room for it and the lock wait.
    { maxWait: 10_000, timeout: 60_000 }
  );
}

/** One file's metadata, or null. */
export async function getMeta(
  classroomId: string,
  path: string
): Promise<{ sha: string; size: number } | null> {
  const row = await getPrisma().nativeContentFile.findUnique({
    where: {
      classroom_id_path: {
        classroom_id: classroomId,
        path: normalizeNativePath(path),
      },
    },
    select: { sha: true, size: true },
  });
  return row ? { sha: row.sha, size: row.size } : null;
}

/** A blob's bytes by sha, in this classroom only, or null. */
export async function getBlob(classroomId: string, sha: string): Promise<Buffer | null> {
  if (!/^[0-9a-f]{40}$/.test(sha)) return null;
  const row = await getPrisma().nativeContentBlob.findUnique({
    where: { classroom_id_sha: { classroom_id: classroomId, sha } },
    select: { bytes: true },
  });
  return row ? Buffer.from(row.bytes) : null;
}

/** One file's bytes and sha, or null. */
export async function getFile(
  classroomId: string,
  path: string
): Promise<{ bytes: Buffer; sha: string } | null> {
  const meta = await getMeta(classroomId, path);
  if (!meta) return null;
  const bytes = await getBlob(classroomId, meta.sha);
  return bytes ? { bytes, sha: meta.sha } : null;
}

/** Every file under `folder` (recursively; `''` = the whole tree): path, sha, size. */
export async function listFiles(
  classroomId: string,
  folder: string
): Promise<Array<{ path: string; sha: string; size: number }>> {
  const root = normalizeNativePath(folder, { allowRoot: true });
  return getPrisma().nativeContentFile.findMany({
    where: {
      classroom_id: classroomId,
      ...(root ? { path: { startsWith: `${root}/` } } : {}),
    },
    select: { path: true, sha: true, size: true },
    orderBy: { path: 'asc' },
  });
}

/**
 * The entries directly inside `folder`, as a git directory listing has them:
 * files with their blob sha and size, subfolders with a sha derived from what
 * they hold (it changes when anything under them changes). Empty when the
 * folder holds nothing (git has no empty folders either).
 */
export async function listFolder(
  classroomId: string,
  folder: string
): Promise<
  Array<{
    name: string;
    path: string;
    type: 'file' | 'dir';
    sha: string;
    size?: number;
  }>
> {
  const root = normalizeNativePath(folder, { allowRoot: true });
  const prefix = root ? `${root}/` : '';
  const files = await listFiles(classroomId, root);
  const dirs = new Map<string, string[]>();
  const entries: Array<{
    name: string;
    path: string;
    type: 'file' | 'dir';
    sha: string;
    size?: number;
  }> = [];
  for (const file of files) {
    const rest = file.path.slice(prefix.length);
    const slash = rest.indexOf('/');
    if (slash === -1) {
      entries.push({
        name: rest,
        path: file.path,
        type: 'file',
        sha: file.sha,
        size: file.size,
      });
    } else {
      const name = rest.slice(0, slash);
      const list = dirs.get(name) ?? [];
      list.push(`${rest.slice(slash + 1)}\0${file.sha}`);
      dirs.set(name, list);
    }
  }
  for (const [name, list] of dirs) {
    entries.push({
      name,
      path: `${prefix}${name}`,
      type: 'dir',
      sha: createHash('sha1').update(list.sort().join('\n')).digest('hex'),
    });
  }
  return entries.sort((a, b) => a.name.localeCompare(b.name));
}

/** Bytes this classroom's files hold now. */
async function storedBytes(tx: Tx, classroomId: string): Promise<number> {
  const total = await tx.nativeContentFile.aggregate({
    where: { classroom_id: classroomId },
    _sum: { size: true },
  });
  return total._sum.size ?? 0;
}

function assertWithinQuota(current: number, adding: number) {
  if (current + adding > NATIVE_CONTENT_MAX_BYTES) {
    throw statusError(
      `This class's pages and slides have reached their ${formatMegabytes(NATIVE_CONTENT_MAX_BYTES)} limit. Delete files you no longer need, then try again.`,
      413,
      'NATIVE_CONTENT_QUOTA'
    );
  }
}

/**
 * Store a blob, or take one already stored out of the orphans (it is about to
 * be named again). `created_at` is re-dated too, for a pruner of the previous
 * release still running mid-deploy, which counts from it.
 */
async function storeBlob(tx: Tx, classroomId: string, sha: string, bytes: Buffer): Promise<void> {
  await tx.$executeRaw`
    INSERT INTO native_content_blobs (classroom_id, sha, bytes, size, created_at)
    VALUES (${classroomId}, ${sha}, ${bytes}, ${bytes.length}, now())
    ON CONFLICT (classroom_id, sha) DO UPDATE SET created_at = now(), orphaned_at = NULL`;
}

async function setFile(tx: Tx, classroomId: string, path: string, sha: string, size: number) {
  await tx.$executeRaw`
    INSERT INTO native_content_files (classroom_id, path, sha, size, updated_at)
    VALUES (${classroomId}, ${path}, ${sha}, ${size}, now())
    ON CONFLICT (classroom_id, path) DO UPDATE SET sha = EXCLUDED.sha, size = EXCLUDED.size, updated_at = now()`;
}

/**
 * Mark the orphans: a blob a file names again loses its `orphaned_at`, and one
 * no file names any more gets it now. Then drop the orphans marked longer ago
 * than the TTL, then the longest-orphaned of the rest until those left fit
 * `NATIVE_ORPHAN_MAX_BYTES` and, beside the blobs files name,
 * `NATIVE_CONTENT_MAX_BYTES`. Inside the lock, after the write's files are set
 * or deleted (so its own blobs are named and never taken, and a blob it just
 * orphaned is marked at this write).
 */
async function pruneOrphanBlobs(tx: Tx, classroomId: string): Promise<void> {
  await tx.$executeRaw`
    UPDATE native_content_blobs b SET orphaned_at = NULL
    WHERE b.classroom_id = ${classroomId}
      AND b.orphaned_at IS NOT NULL
      AND EXISTS (
        SELECT 1 FROM native_content_files f
        WHERE f.classroom_id = b.classroom_id AND f.sha = b.sha
      )`;
  await tx.$executeRaw`
    UPDATE native_content_blobs b SET orphaned_at = now()
    WHERE b.classroom_id = ${classroomId}
      AND b.orphaned_at IS NULL
      AND NOT EXISTS (
        SELECT 1 FROM native_content_files f
        WHERE f.classroom_id = b.classroom_id AND f.sha = b.sha
      )`;
  await tx.$executeRaw`
    DELETE FROM native_content_blobs b
    WHERE b.classroom_id = ${classroomId}
      AND b.orphaned_at < now() - make_interval(hours => ${ORPHAN_BLOB_TTL_HOURS})`;
  const [live] = await tx.$queryRaw<{ bytes: bigint | null }[]>`
    SELECT SUM(b.size)::bigint AS bytes FROM native_content_blobs b
    WHERE b.classroom_id = ${classroomId}
      AND EXISTS (
        SELECT 1 FROM native_content_files f
        WHERE f.classroom_id = b.classroom_id AND f.sha = b.sha
      )`;
  const keep = Math.max(
    0,
    Math.min(NATIVE_ORPHAN_MAX_BYTES, NATIVE_CONTENT_MAX_BYTES - Number(live?.bytes ?? 0))
  );
  await tx.$executeRaw`
    DELETE FROM native_content_blobs d
    USING (
      SELECT b.sha,
             SUM(b.size) OVER (ORDER BY b.orphaned_at DESC, b.sha) AS newer_bytes
      FROM native_content_blobs b
      WHERE b.classroom_id = ${classroomId}
        AND b.orphaned_at IS NOT NULL
    ) o
    WHERE d.classroom_id = ${classroomId} AND d.sha = o.sha AND o.newer_bytes > ${keep}`;
}

/** One file ready to write: normalized path, bytes, blob sha. */
interface PreparedFile {
  path: string;
  bytes: Buffer;
  sha: string;
}

/**
 * Write prepared files inside the classroom's lock: the quota (every file
 * counted once, the paths replaced freed) checked first, a file already
 * holding the same bytes left as it is, then the orphans pruned. Whether
 * anything changed.
 */
async function writeLocked(tx: Tx, classroomId: string, files: PreparedFile[]): Promise<boolean> {
  let changed = false;
  if (files.length > 0) {
    const existing = await tx.nativeContentFile.findMany({
      where: {
        classroom_id: classroomId,
        path: { in: files.map(f => f.path) },
      },
      select: { path: true, sha: true, size: true },
    });
    const before = new Map(existing.map(row => [row.path, row]));
    const adding =
      files.reduce((sum, f) => sum + f.bytes.length, 0) -
      existing.reduce((sum, row) => sum + row.size, 0);
    if (adding > 0) assertWithinQuota(await storedBytes(tx, classroomId), adding);
    for (const file of files) {
      if (before.get(file.path)?.sha === file.sha) continue;
      changed = true;
      await storeBlob(tx, classroomId, file.sha, file.bytes);
      await setFile(tx, classroomId, file.path, file.sha, file.bytes.length);
    }
  }
  await pruneOrphanBlobs(tx, classroomId);
  return changed;
}

export interface NativeFileWrite {
  path: string;
  bytes: Buffer;
  /** The name a too-large refusal names (defaults to the path's last segment). */
  name?: string;
}

/**
 * Write files in one transaction: all of them or none. `check` runs inside the
 * classroom's lock before anything is written, with the CURRENT sha of any
 * path, so a caller's precondition (a compare-and-swap) cannot be overtaken.
 * Each file is held to the repository cap, and the classroom to its quota.
 */
export async function writeFiles(
  classroomId: string,
  files: NativeFileWrite[],
  {
    check,
  }: {
    check?: (getSha: (path: string) => Promise<string | null>) => Promise<void>;
  } = {}
): Promise<Array<{ path: string; sha: string }>> {
  const prepared: PreparedFile[] = files.map(file => {
    const path = normalizeNativePath(file.path);
    if (file.bytes.length > REPO_REST_MAX_BYTES) {
      throw new RepoFileTooLargeError(file.name ?? path.slice(path.lastIndexOf('/') + 1));
    }
    return { path, bytes: file.bytes, sha: gitBlobSha(file.bytes) };
  });
  const seen = new Set<string>();
  for (const file of prepared) {
    if (seen.has(file.path)) throw statusError(`Duplicate path: ${file.path}`, 400);
    seen.add(file.path);
  }

  return withClassroomLock(classroomId, async tx => {
    const currentSha = async (path: string) =>
      (
        await tx.nativeContentFile.findUnique({
          where: {
            classroom_id_path: {
              classroom_id: classroomId,
              path: normalizeNativePath(path),
            },
          },
          select: { sha: true },
        })
      )?.sha ?? null;
    if (check) await check(currentSha);
    await writeLocked(tx, classroomId, prepared);
    return prepared.map(f => ({ path: f.path, sha: f.sha }));
  });
}

/**
 * Write one file, with Github's `put` semantics: `expectedSha` is a
 * compare-and-swap (409 when the file moved or was deleted since it was
 * read); `createOnly` refuses an existing file with a 409.
 */
export async function putFile(
  classroomId: string,
  path: string,
  bytes: Buffer,
  { expectedSha, createOnly = false }: { expectedSha?: string; createOnly?: boolean } = {}
): Promise<{ sha: string }> {
  const [written] = await writeFiles(classroomId, [{ path, bytes }], {
    check: async getSha => {
      if (!expectedSha && !createOnly) return;
      const current = await getSha(path);
      if (createOnly && current) {
        throw statusError(`File already exists: ${path} (create-only write refused)`, 409);
      }
      if (expectedSha && !current) throw statusError('File was deleted since it was read', 409);
      if (expectedSha && current !== expectedSha) {
        throw statusError('File was modified by someone else', 409);
      }
    },
  });
  return { sha: written!.sha };
}

/** Delete one file; throws when it is not there (as the Github path does). */
export async function deleteFile(classroomId: string, path: string): Promise<void> {
  const normalized = normalizeNativePath(path);
  await withClassroomLock(classroomId, async tx => {
    const { count } = await tx.nativeContentFile.deleteMany({
      where: { classroom_id: classroomId, path: normalized },
    });
    if (count === 0) throw new Error(`File not found: ${normalized}`);
    await pruneOrphanBlobs(tx, classroomId);
  });
}

/** Delete every file under `folder`; how many went. */
export async function deleteFolder(classroomId: string, folder: string): Promise<number> {
  const root = normalizeNativePath(folder);
  return withClassroomLock(classroomId, async tx => {
    const { count } = await tx.nativeContentFile.deleteMany({
      where: { classroom_id: classroomId, path: { startsWith: `${root}/` } },
    });
    await pruneOrphanBlobs(tx, classroomId);
    return count;
  });
}

/**
 * Copy every file under `sourcePath` to the same place under `destPath`. The
 * copies name the same blobs, so no bytes are duplicated (the quota still
 * counts each file). Returns the destination files.
 */
export async function copyFolder(
  classroomId: string,
  sourcePath: string,
  destPath: string
): Promise<Array<{ path: string; sha: string }>> {
  const source = normalizeNativePath(sourcePath);
  const dest = normalizeNativePath(destPath);
  return withClassroomLock(classroomId, async tx => {
    const files = await tx.nativeContentFile.findMany({
      where: { classroom_id: classroomId, path: { startsWith: `${source}/` } },
      select: { path: true, sha: true, size: true },
    });
    if (files.length === 0) return [];
    assertWithinQuota(
      await storedBytes(tx, classroomId),
      files.reduce((sum, f) => sum + f.size, 0)
    );
    const copies = files.map(f => ({
      ...f,
      path: `${dest}/${f.path.slice(source.length + 1)}`,
    }));
    for (const copy of copies) {
      await setFile(tx, classroomId, copy.path, copy.sha, copy.size);
    }
    await pruneOrphanBlobs(tx, classroomId);
    return copies.map(c => ({ path: c.path, sha: c.sha }));
  });
}

/** One document's files for `commitGroups`: the checkpoint's `CommitGroup`. */
export interface NativeCommitGroup {
  id: string;
  files: Array<{ path: string; content: string | Buffer }>;
  /** As `CommitGroup.expectBase`: what the tree must hold for the group to be written. */
  expectBase?: { paths: string[]; sha: string | null; commit?: string | null };
}

/**
 * The live-editing checkpoint's commit, for a native classroom: what
 * `commitFilesToRemote` does against a git remote, in one transaction.
 *
 * A group whose `expectBase` no longer holds (its file changed outside the
 * live document) is left out, unless the tree already holds exactly the bytes
 * it writes (an earlier attempt of ours landed). The rest are written
 * together. `headCommit` of an exclusion is `HEAD`, the one ref a native read
 * answers, so the outside edit can be read back; there is no `before` (no
 * history to hold a merge base).
 */
export async function commitGroups(
  classroomId: string,
  groups: NativeCommitGroup[]
): Promise<{
  commit: string;
  pushed: boolean;
  included: string[];
  excluded: Array<{
    id: string;
    reason: 'outside-edit';
    headCommit: string;
    path: string;
    headSha: string | null;
  }>;
  blobShas: Record<string, string>;
}> {
  const prepared = groups.map(group => ({
    group,
    files: group.files.map(file => {
      const bytes = Buffer.isBuffer(file.content) ? file.content : Buffer.from(file.content);
      return {
        path: normalizeNativePath(file.path),
        bytes,
        sha: gitBlobSha(bytes),
      };
    }),
  }));
  const blobShas: Record<string, string> = {};
  for (const file of prepared.flatMap(g => g.files)) {
    if (blobShas[file.path]) throw statusError(`Duplicate path: ${file.path}`, 400);
    if (file.bytes.length > REPO_REST_MAX_BYTES) throw new RepoFileTooLargeError(file.path);
    blobShas[file.path] = file.sha;
  }

  return withClassroomLock(classroomId, async tx => {
    const shaAt = async (path: string) =>
      (
        await tx.nativeContentFile.findUnique({
          where: {
            classroom_id_path: {
              classroom_id: classroomId,
              path: normalizeNativePath(path),
            },
          },
          select: { sha: true },
        })
      )?.sha ?? null;

    const excluded: Awaited<ReturnType<typeof commitGroups>>['excluded'] = [];
    const live: typeof prepared = [];
    for (const entry of prepared) {
      const expect = entry.group.expectBase;
      if (expect) {
        let comparedPath = expect.paths[0] ?? entry.files[0]?.path ?? '';
        let headSha: string | null = null;
        for (const candidate of expect.paths) {
          const sha = await shaAt(candidate);
          if (sha) {
            comparedPath = candidate;
            headSha = sha;
            break;
          }
        }
        if (headSha !== expect.sha) {
          let alreadyOurs = true;
          for (const file of entry.files) {
            if ((await shaAt(file.path)) !== file.sha) alreadyOurs = false;
          }
          if (!alreadyOurs) {
            excluded.push({
              id: entry.group.id,
              reason: 'outside-edit',
              headCommit: 'HEAD',
              path: comparedPath,
              headSha,
            });
            continue;
          }
        }
      }
      live.push(entry);
    }

    const changed = await writeLocked(
      tx,
      classroomId,
      live.flatMap(g => g.files)
    );

    return {
      commit: nativeCommitId(),
      pushed: changed,
      included: live.map(g => g.group.id),
      excluded,
      blobShas,
    };
  });
}
