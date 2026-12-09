/**
 * ContentService - Write operations via the git provider's API
 *
 * Github content repos go through the Github API here; Gitlab content projects
 * go through ./gitlabContent.ts, which answers in the same shapes.
 */

import getPrisma from '@classmoji/database';
import { getGitProvider } from '../git/index.ts';
import {
  FileRefusedError,
  validateFile,
  sanitizeFilename,
  type FileTypePolicy,
} from './utils/validateFile.ts';
import { RepoFileTooLargeError, asRepoTooLarge } from './repoLimits.ts';
import { mapWithConcurrency } from '../helpers/concurrency.ts';
import { resolveContentBranch } from './contentBranch.ts';
import * as gitlab from './gitlabContent.ts';
import * as native from './nativeContent.ts';
import { isNativeOrg, NativeClassroomError } from '@classmoji/utils';

interface GitOrganizationRecord {
  id?: string;
  provider: string;
  login: string;
  github_installation_id?: string | null;
  access_token?: string | null;
  base_url?: string | null;
  provider_id?: string | null;
  gitlab_connection_id?: string | null;
}

const { NATIVE_NO_BRANCHES } = native;

/** A Gitlab-backed org: its content project is read and written by gitlabContent. */
const isGitLab = (org: GitOrganizationRecord): boolean => org.provider === 'GITLAB';

/**
 * Where a written file can be fetched right away, for the callers that store a
 * URL. A Gitlab content project is private and has no public raw URL, so its
 * files go through the slides app's session-gated content proxy.
 */
function rawFileUrl(org: GitOrganizationRecord, repo: string, branch: string, path: string) {
  // A git-less classroom's files are in its own store: the same proxy serves them.
  if (isGitLab(org) || isNativeOrg(org)) {
    const slides = (process.env.SLIDES_URL || '').replace(/\/+$/, '');
    return `${slides}/content/${org.login}/${repo}/${path}`;
  }
  return `https://raw.githubusercontent.com/${org.login}/${repo}/${branch}/${path}`;
}

interface CacheEntry<T = unknown> {
  data: T;
  expiresAt: number;
}

interface RepositoryContentItem {
  name: string;
  path: string;
  type: string;
  sha: string;
  size?: number;
  content?: string;
}

interface ErrorWithStatus {
  status?: number;
  message?: string;
}

// ─────────────────────────────────────────────────────────────────────────────
// Response Cache for GitHub Content API
// Prevents redundant API calls during rapid operations (e.g., tests)
// TTL: 60 seconds - short enough to avoid stale data, long enough to help tests
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Largest file `upload` sends through the Contents API `PUT` (one request)
 * rather than blob → tree → commit → ref (four). A request-budget choice, not a
 * GitHub limit — see `upload`.
 */
const CONTENTS_PUT_MAX_BYTES = 1024 * 1024;

/** A name `upload` may store verbatim (`keepName`): one plain path segment. */
const KEPT_NAME = /^[A-Za-z0-9_-][A-Za-z0-9._-]{0,99}$/;

const responseCache = new Map<string, CacheEntry>();
const CACHE_TTL = 60 * 1000; // 60 seconds
/**
 * Largest file `getContent` keeps in `responseCache`: what the Contents API
 * serves inline. A larger one (read through the Blobs API) is never cached.
 */
const CACHE_MAX_BYTES = 1024 * 1024;

/**
 * Generate cache key from org, repo, and path
 * @param {string} org - Organization login
 * @param {string} repo - Repository name
 * @param {string} path - File/folder path
 * @returns {string}
 */
function getCacheKey(org: string, repo: string, path: string): string {
  return `${org}:${repo}:${path}`;
}

/**
 * Get cached response if not expired
 * @param {string} key - Cache key
 * @returns {any | null}
 */
function getCache<T>(key: string): T | null {
  const cached = responseCache.get(key);
  if (cached && Date.now() < cached.expiresAt) {
    return cached.data as T;
  }
  responseCache.delete(key);
  return null;
}

/**
 * Store response in cache
 * @param {string} key - Cache key
 * @param {any} data - Data to cache
 * @param {number} [ttlMs] - Lifetime override; defaults to CACHE_TTL
 */
function setCache<T>(key: string, data: T, ttlMs: number = CACHE_TTL): void {
  responseCache.set(key, { data, expiresAt: Date.now() + ttlMs });
}

/**
 * Invalidate cache for a path and its parent folder
 * Called after write operations to ensure fresh reads
 * @param {string} org - Organization login
 * @param {string} repo - Repository name
 * @param {string} path - File/folder path that was modified
 */
function invalidateCache(org: string, repo: string, path: string): void {
  // Invalidate all cache entries for this path
  // getContent uses ':content' and ':content:raw' suffixes
  // getMeta uses ':meta' suffix
  const key = getCacheKey(org, repo, path);
  responseCache.delete(key);
  responseCache.delete(key + ':meta');
  responseCache.delete(key + ':content');
  responseCache.delete(key + ':content:raw');

  // Invalidate parent folder (folder listings become stale after file changes)
  const parentPath = path.split('/').slice(0, -1).join('/');
  if (parentPath) {
    responseCache.delete(getCacheKey(org, repo, parentPath));
  }
}

/** Drop the cached `listFolder` answer for one folder. */
function invalidateListing(org: string, repo: string, dir: string): void {
  responseCache.delete(getCacheKey(org, repo, dir) + ':list');
}

/** `a/b/c` → `a/b`; a top-level name → `''`. */
function parentFolder(path: string): string {
  return path.split('/').slice(0, -1).join('/');
}

interface GitTreeEntry {
  path: string;
  mode: string;
  type: string;
  sha: string;
}

/** A file under a copied folder: its path below the folder, mode and blob sha. */
interface FolderTreeFile {
  relativePath: string;
  mode: string;
  sha: string;
}

/** Submodule entries — a commit in ANOTHER repository, which a copy cannot carry. */
const SUBMODULE_MODE = '160000';

/**
 * Every file under `folder` in the tree `rootTreeSha`, from that one tree.
 *
 * One recursive tree call when GitHub answers it whole. When it comes back
 * `truncated`, the partial list is thrown away and the SAME tree is walked a
 * level at a time — still one snapshot, which a fallback to the Contents API
 * (it reads whatever the branch is by then) would not be.
 */
async function readFolderTree(
  octokit: Awaited<ReturnType<typeof getOctokit>>,
  owner: string,
  repo: string,
  rootTreeSha: string,
  folder: string
): Promise<{ files: FolderTreeFile[]; skipped: string[] }> {
  const files: FolderTreeFile[] = [];
  const skipped: string[] = [];
  const prefix = folder ? `${folder}/` : '';

  const take = (entry: GitTreeEntry, relativePath: string): void => {
    if (entry.type === 'commit' || entry.mode === SUBMODULE_MODE) {
      skipped.push(`${prefix}${relativePath}`);
    } else if (entry.type === 'blob') {
      files.push({ relativePath, mode: entry.mode, sha: entry.sha });
    }
  };

  const readTree = async (
    treeSha: string,
    recursive: boolean
  ): Promise<{ tree: GitTreeEntry[]; truncated: boolean }> => {
    const { data } = await octokit.request('GET /repos/{owner}/{repo}/git/trees/{tree_sha}', {
      owner,
      repo,
      tree_sha: treeSha,
      ...(recursive ? { recursive: '1' } : {}),
    });
    return { tree: (data.tree ?? []) as GitTreeEntry[], truncated: Boolean(data.truncated) };
  };

  const whole = await readTree(rootTreeSha, true);
  if (!whole.truncated) {
    for (const entry of whole.tree) {
      if (entry.path.startsWith(prefix)) take(entry, entry.path.slice(prefix.length));
    }
    return { files, skipped };
  }

  // Truncated: find the folder's own tree, then walk it one level at a time.
  let folderSha = rootTreeSha;
  for (const segment of folder ? folder.split('/') : []) {
    const level = await readTree(folderSha, false);
    const next = level.tree.find(entry => entry.path === segment && entry.type === 'tree');
    if (!next) return { files, skipped };
    folderSha = next.sha;
  }

  const walk = async (treeSha: string, below: string): Promise<void> => {
    const level = await readTree(treeSha, false);
    if (level.truncated) {
      // One directory past GitHub's per-tree ceiling. Copying the part that came
      // back would be a silent partial copy.
      throw new Error(`The folder ${prefix}${below} is too large to copy.`);
    }
    for (const entry of level.tree) {
      const relativePath = below ? `${below}/${entry.path}` : entry.path;
      if (entry.type === 'tree') await walk(entry.sha, relativePath);
      else take(entry, relativePath);
    }
  };
  await walk(folderSha, '');

  return { files, skipped };
}

/**
 * Check if a path looks like an image (skip caching for large binary files)
 * @param {string} path - File path
 * @returns {boolean}
 */
function isImagePath(path: string): boolean {
  const ext = path.split('.').pop()?.toLowerCase();
  return ['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'ico', 'bmp'].includes(ext || '');
}

/**
 * Helper to resolve gitOrganization from either:
 * - Full gitOrganization object (has .provider, .login, etc.)
 * - orgLogin string (org login name, assumes GITHUB provider)
 *
 * @param {Object|undefined} gitOrganization - Full gitOrganization object
 * @param {string|undefined} orgLogin - Organization login string (fallback)
 * @returns {Promise<Object>} - GitOrganization record
 */
async function resolveGitOrganization(
  gitOrganization: GitOrganizationRecord | undefined,
  orgLogin: string | undefined,
  repo?: string
): Promise<GitOrganizationRecord> {
  // If gitOrganization is a valid object with provider, use it directly
  if (gitOrganization?.provider) {
    return gitOrganization;
  }

  // Fall back to looking up by orgLogin. A login can name a Github org AND a
  // Gitlab group; the content repo settles it, since a classroom's content
  // repo belongs to exactly one of them. Github wins a tie that the repo cannot
  // settle, as it always did.
  if (orgLogin) {
    const orgs = await getPrisma().gitOrganization.findMany({
      // NATIVE too: a git-less classroom's organization has the login
      // `-native-<classroom id>` (`nativeOrgLogin`), which no git host allows,
      // so it answers alone; older dev rows used the slug, hence the tie rule.
      where: { login: orgLogin, provider: { in: ['GITHUB', 'GITLAB', 'NATIVE'] } },
      include: repo
        ? { classrooms: { where: { content_repo: repo }, select: { id: true }, take: 1 } }
        : undefined,
    });
    const owning =
      orgs.length > 1 && repo
        ? orgs.filter(o => ((o as { classrooms?: unknown[] }).classrooms ?? []).length > 0)
        : orgs;
    // A git-less classroom's organization is taken only when it alone answers
    // (a row made before `nativeOrgLogin` has its slug as login, which another
    // host's org may also have). One
    // among several owners is refused rather than guessed; one that does not
    // own the repo never stands in for the git org that has the login.
    const nativeOwners = owning.filter(o => isNativeOrg(o));
    if (nativeOwners.length > 0 && owning.length > 1) {
      throw new Error(`Ambiguous content repository: ${orgLogin}/${repo ?? ''}`);
    }
    const gitOrgs = orgs.filter(o => !isNativeOrg(o));
    const gitOwning = owning.filter(o => !isNativeOrg(o));
    const org =
      nativeOwners[0] ??
      gitOwning.find(o => o.provider === 'GITHUB') ??
      gitOwning[0] ??
      gitOrgs.find(o => o.provider === 'GITHUB') ??
      gitOrgs[0];
    if (org) {
      return org;
    }
    throw new Error(`Git organization not found: ${orgLogin}`);
  }

  throw new Error('Either gitOrganization or orgLogin must be provided');
}

/**
 * Helper to get Octokit from git organization
 * ContentService methods need the raw Octokit for direct API calls
 */
async function getOctokit(gitOrganization: GitOrganizationRecord): Promise<any> {
  // Every method answers a native organization from its store before this.
  if (isNativeOrg(gitOrganization)) throw new NativeClassroomError();
  const provider = getGitProvider(gitOrganization);
  return provider.getOctokit();
}

const hasStatus = (error: unknown, status: number): boolean => {
  return (
    typeof error === 'object' &&
    error !== null &&
    'status' in error &&
    (error as ErrorWithStatus).status === status
  );
};

const isGitRaceCondition = (error: unknown): error is ErrorWithStatus => {
  return (
    typeof error === 'object' &&
    error !== null &&
    'status' in error &&
    'message' in error &&
    (error as ErrorWithStatus).status === 422 &&
    Boolean((error as ErrorWithStatus).message?.includes('not a fast forward'))
  );
};

/** The last segment of a repo path — the name a person uploaded the file as. */
const basenameOf = (path: string): string => path.slice(path.lastIndexOf('/') + 1);

const getErrorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

/** Blob creations `uploadBatch` keeps in flight at once. */
const BLOB_CONCURRENCY = 4;

// `Promise.all` with at most `limit` calls in flight; shared with other services.
export { mapWithConcurrency };

const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));

/** Rate-limit retries per request before the refusal is thrown. */
const RATE_LIMIT_MAX_RETRIES = 3;
/**
 * The longest one rate-limit wait may be. A batch runs inside a web request or
 * a task with its own deadline; when GitHub asks for longer than this, the
 * refusal is thrown at once rather than slept on past the caller's patience.
 */
const RATE_LIMIT_MAX_WAIT_MS = 120_000;
/** First wait for a rate limit that names no time (GitHub: "at least one minute"). */
const RATE_LIMIT_BACKOFF_MS = 60_000;
/** 5xx retries per request — what the Octokit retry plugin gave these calls. */
const SERVER_ERROR_MAX_RETRIES = 3;

/** A header value as Octokit hands it over (string, or number in some fetch shims). */
const headerNumber = (value: unknown): number | null => {
  if (value === undefined || value === null || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
};

/**
 * How long to wait before retrying `error`, if it is a GitHub rate limit.
 *
 * - `null`: not a rate limit — retrying would not help (a 403 for missing
 *   permissions looks the same apart from these headers and message).
 * - `'too-long'`: a rate limit whose stated wait exceeds `RATE_LIMIT_MAX_WAIT_MS`.
 * - a number: milliseconds to wait.
 *
 * GitHub answers both its primary and secondary limits with 403 or 429. The
 * wait follows its documented order: `retry-after` seconds when present; else,
 * when `x-ratelimit-remaining` is 0, until `x-ratelimit-reset` (epoch seconds,
 * plus a second so the retry lands after it); else at least a minute, doubling
 * per retry. A 429 is a rate limit by definition; a 403 only with one of those
 * headers or a message saying so.
 */
function rateLimitWait(error: unknown, retry: number, now: number): number | 'too-long' | null {
  if (typeof error !== 'object' || error === null) return null;
  const { status, message } = error as ErrorWithStatus;
  if (status !== 403 && status !== 429) return null;

  const headers =
    (error as { response?: { headers?: Record<string, unknown> } }).response?.headers ?? {};
  const retryAfter = headerNumber(headers['retry-after']);
  const remaining = headers['x-ratelimit-remaining'];
  const reset = headerNumber(headers['x-ratelimit-reset']);
  const exhausted = remaining !== undefined && String(remaining) === '0';

  const isRateLimit =
    status === 429 ||
    retryAfter !== null ||
    exhausted ||
    /rate limit/i.test(typeof message === 'string' ? message : '');
  if (!isRateLimit) return null;

  let stated: number | null = null;
  if (retryAfter !== null) stated = Math.max(0, retryAfter * 1000);
  else if (exhausted && reset !== null) stated = Math.max(0, reset * 1000 - now + 1000);
  if (stated !== null) return stated > RATE_LIMIT_MAX_WAIT_MS ? 'too-long' : stated;

  return Math.min(RATE_LIMIT_BACKOFF_MS * 2 ** retry, RATE_LIMIT_MAX_WAIT_MS);
}

/**
 * One content-creating request of an `uploadBatch`, retried on a rate limit or
 * a 5xx. Pacing is not done here: the Octokit throttling plugin already sends
 * the process's writes one a second, which is inside GitHub's 80 a minute.
 *
 * `retries: 0` switches off the Octokit retry plugin for this request so this
 * loop is the one 5xx policy, on the plugin's own 1/4/9 s schedule. (The retry
 * plugin never retries a 429 or 403 on these clients: see `CAPPED_DO_NOT_RETRY`
 * in GitHubProvider.) Other 4xx (409, 413, …) are not retried; they will not
 * change on a retry.
 *
 * On a 403 or 429 rate limit the throttling plugin may have waited and retried
 * once before this sees the error — only when GitHub asked for 60 s or less
 * (see `throttleHandlers` in GitHubProvider). A longer wait reaches this loop
 * at once, which waits it out up to `RATE_LIMIT_MAX_WAIT_MS` or throws.
 *
 * Kept apart from `#withGitRetry`: that one retries the whole ref-read → tree
 * → commit → ref sequence when the branch moved underneath it; this retries a
 * single request GitHub refused to serve yet.
 */
async function sendBatchWrite(
  octokit: Awaited<ReturnType<typeof getOctokit>>,
  route: string,
  params: Record<string, unknown>
): Promise<any> {
  let rateLimitRetries = 0;
  let serverRetries = 0;
  for (;;) {
    try {
      return await octokit.request(route, { ...params, request: { retries: 0 } });
    } catch (error: unknown) {
      const wait = rateLimitWait(error, rateLimitRetries, Date.now());
      if (wait !== null) {
        if (wait === 'too-long' || rateLimitRetries >= RATE_LIMIT_MAX_RETRIES) throw error;
        rateLimitRetries++;
        console.warn(
          `[ContentService] GitHub rate limit on ${route}, retry ${rateLimitRetries}/${RATE_LIMIT_MAX_RETRIES} in ${Math.ceil(wait / 1000)}s`
        );
        await sleep(wait);
        continue;
      }
      const status = (error as ErrorWithStatus | null)?.status;
      if (typeof status === 'number' && status >= 500 && serverRetries < SERVER_ERROR_MAX_RETRIES) {
        serverRetries++;
        await sleep(serverRetries ** 2 * 1000);
        continue;
      }
      throw error;
    }
  }
}

export class ContentService {
  /**
   * Execute Git Trees operation with retry on race condition
   * Uses exponential backoff with jitter to minimize collision probability
   * @private
   * @param {Function} operation - Async function that performs the Git Trees operation
   * @param {Object} [options] - Retry options
   * @param {number} [options.maxRetries=5] - Maximum retry attempts
   * @param {number} [options.baseDelay=200] - Base delay in ms (doubles each retry)
   * @returns {Promise<any>} - Result from the operation
   */
  static async #withGitRetry<T>(
    operation: () => Promise<T>,
    { maxRetries = 5, baseDelay = 200 }: { maxRetries?: number; baseDelay?: number } = {}
  ): Promise<T> {
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      try {
        return await operation();
      } catch (error: unknown) {
        if (!isGitRaceCondition(error) || attempt === maxRetries) {
          throw error;
        }

        console.warn(
          `[ContentService] Git race condition detected, retry ${attempt + 1}/${maxRetries}`
        );

        // Exponential backoff with jitter: 200-400ms, 400-800ms, 800-1600ms, etc.
        const delay = baseDelay * Math.pow(2, attempt);
        const jitter = Math.random() * delay; // 0-100% jitter
        await new Promise(r => setTimeout(r, delay + jitter));
      }
    }

    throw new Error('Git retry exhausted without returning a result');
  }

  /**
   * `put` on Gitlab. The lock is Gitlab's per-file `last_commit_id`: the
   * file's blob id is checked against `expectedSha`, and the write is pinned to
   * the commit that read came from, so Gitlab refuses it if the file moved in
   * between. Same 409s as the Github path.
   * @private
   */
  static async #gitlabPut(
    org: GitOrganizationRecord,
    {
      repo,
      path,
      bytes,
      expectedSha,
      branch,
      message,
      createOnly,
    }: {
      repo: string;
      path: string;
      bytes: Buffer;
      expectedSha?: string;
      branch?: string;
      message: string;
      createOnly?: boolean;
    }
  ): Promise<{ sha: string; commit: string }> {
    const target = branch || (await gitlab.gitlabDefaultBranch(org, repo));
    const current = createOnly ? null : await gitlab.headFileAt(org, repo, path, target);

    if (expectedSha) {
      if (!current) {
        const error = new Error('File was deleted since it was read') as Error & { status: number };
        error.status = 409;
        throw error;
      }
      if (current.sha !== expectedSha) {
        const error = new Error('File was modified by someone else') as Error & { status: number };
        error.status = 409;
        throw error;
      }
    }

    let commit: string;
    try {
      commit = await gitlab.commit(org, repo, target, message, [
        {
          action: current ? 'update' : 'create',
          file_path: path,
          content: bytes.toString('base64'),
          encoding: 'base64',
          ...(current && expectedSha ? { last_commit_id: current.lastCommit } : {}),
        },
      ]);
    } catch (error: unknown) {
      // Only Gitlab's "already exists" answer (gitlab.commit maps it to 422
      // `File already exists: …`) is the existence race; any other 422 keeps
      // its own message.
      if (
        createOnly &&
        hasStatus(error, 422) &&
        error instanceof Error &&
        error.message.startsWith('File already exists')
      ) {
        const conflict = new Error(
          `File already exists: ${path} (create-only write refused)`
        ) as Error & { status: number };
        conflict.status = 409;
        throw conflict;
      }
      if (expectedSha && hasStatus(error, 404)) {
        const conflict = new Error('File was deleted since it was read') as Error & {
          status: number;
        };
        conflict.status = 409;
        throw conflict;
      }
      throw error;
    }

    if (!branch) {
      invalidateCache(org.login, repo, path);
    }
    return { sha: gitlab.gitBlobSha(bytes), commit };
  }

  /**
   * `uploadBatch` on Gitlab: one Commits API call. Every file that already
   * exists is updated pinned to its last commit, so a concurrent change to any
   * of them refuses the whole commit, which is retried from a fresh read (and
   * a fresh `verifyBaseTree`) the way the Github path retries a ref race.
   * @private
   */
  static async #gitlabUploadBatch(
    org: GitOrganizationRecord,
    {
      repo,
      files,
      branch,
      message,
      onProgress,
      verifyBaseTree,
      primeCache,
    }: {
      repo: string;
      files: Array<{ path: string; content: string; encoding?: 'utf-8' | 'base64' }>;
      branch: string;
      message: string;
      onProgress?: (progress: {
        current: number;
        total: number;
        filename: string | undefined;
      }) => void;
      verifyBaseTree?: (ctx: {
        getFileSha: (path: string) => Promise<string | null>;
      }) => Promise<void>;
      primeCache: boolean;
    }
  ): Promise<{
    commit: string;
    filesUploaded: number;
    files: Array<{ path: string; sha: string }>;
  }> {
    const prepared = files.map(file => ({
      path: file.path,
      bytes:
        (file.encoding ?? 'utf-8') === 'base64'
          ? Buffer.from(file.content, 'base64')
          : Buffer.from(file.content),
    }));
    const written = prepared.map(file => ({ path: file.path, sha: gitlab.gitBlobSha(file.bytes) }));

    const attempt = async () => {
      const head = await gitlab.branchHead(org, repo, branch);
      if (head && verifyBaseTree) {
        await verifyBaseTree({
          getFileSha: async (path: string) =>
            (await gitlab.headFileAt(org, repo, path, head))?.sha ?? null,
        });
      }
      const actions = head
        ? await gitlab.upsertActions(org, repo, head, prepared)
        : prepared.map(file => ({
            action: 'create' as const,
            file_path: file.path,
            content: file.bytes.toString('base64'),
            encoding: 'base64' as const,
          }));
      prepared.forEach((file, i) =>
        onProgress?.({
          current: i + 1,
          total: prepared.length,
          filename: file.path.split('/').pop(),
        })
      );
      return gitlab.commit(org, repo, branch, message, actions);
    };

    // A refused pin is Gitlab's "not a fast forward": retry from a fresh read.
    let commit: string | undefined;
    for (let i = 0; i <= 5 && commit === undefined; i++) {
      try {
        commit = await attempt();
      } catch (error: unknown) {
        if (!hasStatus(error, 409) || i === 5) throw error;
        await new Promise(r => setTimeout(r, 200 * 2 ** i * (1 + Math.random())));
      }
    }

    for (const file of files) {
      invalidateCache(org.login, repo, file.path);
    }
    if (primeCache && branch === 'main') {
      files.forEach((file, i) => {
        if ((file.encoding ?? 'utf-8') !== 'utf-8' || isImagePath(file.path)) return;
        setCache(getCacheKey(org.login, repo, file.path) + ':content', {
          content: file.content,
          sha: written[i]!.sha,
        });
      });
    }

    return { commit: commit!, filesUploaded: files.length, files: written };
  }

  /**
   * Get file metadata (SHA) for optimistic locking
   * @param {Object} options
   * @param {Object} [options.gitOrganization] - GitOrganization record from database
   * @param {string} [options.orgLogin] - Organization login (fallback, assumes GITHUB)
   * @param {string} options.repo - Repository name
   * @param {string} options.path - File path
   * @param {string} [options.ref] - Git ref (branch/tag/sha) to read from; bypasses the cache
   * @param {boolean} [options.skipCache=false] - Skip cache (for write operations)
   * @returns {Promise<{ sha: string, size: number } | null>}
   */
  static async getMeta({
    gitOrganization,
    orgLogin,
    repo,
    path,
    ref,
    skipCache = false,
  }: {
    gitOrganization?: GitOrganizationRecord;
    orgLogin?: string;
    repo: string;
    path: string;
    ref?: string;
    skipCache?: boolean;
  }): Promise<{ sha: string; size: number } | null> {
    try {
      const resolvedOrg = await resolveGitOrganization(gitOrganization, orgLogin, repo);
      if (isNativeOrg(resolvedOrg)) {
        if (!native.isCurrentRef(ref)) return null;
        return native.getMeta(await native.nativeClassroomIdFor(resolvedOrg), path);
      }

      // Check cache first (unless explicitly skipped or is an image).
      // Ref-bearing reads bypass the cache entirely: the cache is keyed
      // org:repo:path (default branch only), so a branch read must never
      // serve — or be stored into — the default branch's entries.
      const cacheKey = getCacheKey(resolvedOrg.login, repo, path);
      if (!skipCache && !ref && !isImagePath(path)) {
        const cached = getCache<{ sha: string; size: number }>(cacheKey + ':meta');
        if (cached !== null) {
          return cached;
        }
      }

      let result: { sha: string; size: number };
      if (isGitLab(resolvedOrg)) {
        const meta = await gitlab.getMeta(resolvedOrg, repo, path, ref);
        if (!meta) return null;
        result = meta;
      } else {
        const octokit = await getOctokit(resolvedOrg);
        const { data } = await octokit.request('GET /repos/{owner}/{repo}/contents/{path}', {
          owner: resolvedOrg.login,
          repo,
          path,
          ...(ref ? { ref } : {}),
        });
        result = { sha: data.sha, size: data.size };
      }

      // Cache the result (unless it's an image or a ref-bearing read)
      if (!ref && !isImagePath(path)) {
        setCache(cacheKey + ':meta', result);
      }

      return result;
    } catch (error: unknown) {
      if (hasStatus(error, 404)) {
        return null;
      }
      throw error;
    }
  }

  /**
   * Get file content directly from GitHub API (bypasses CDN cache)
   * Use this when you need the latest version, e.g., for editing
   * @param {Object} options
   * @param {Object} [options.gitOrganization] - GitOrganization record from database
   * @param {string} [options.orgLogin] - Organization login (fallback, assumes GITHUB)
   * @param {string} options.repo - Repository name
   * @param {string} options.path - File path
   * @param {string} [options.ref] - Git ref (branch/tag/sha) to read from; bypasses the cache
   * @param {boolean} [options.raw=false] - If true, returns raw base64 string (for binary files)
   * @param {boolean} [options.skipCache=false] - Skip cache (for fetching latest content)
   * @param {number} [options.cacheTtl] - Lifetime for THIS entry, in ms; defaults to CACHE_TTL (60s).
   *   Only affects how long a value written by this call stays fresh — a longer
   *   TTL never extends an entry another caller already wrote, and a write
   *   through put()/uploadBatch() invalidates the key regardless. Public course
   *   sites pass 5 minutes: they are anonymous, cacheable, and read the same
   *   handful of paths on every request, where the editor wants the 60s default.
   * @returns {Promise<{ content: string, sha: string } | null>}
   */
  static async getContent({
    gitOrganization,
    orgLogin,
    repo,
    path,
    ref,
    raw = false,
    skipCache = false,
    cacheTtl,
  }: {
    gitOrganization?: GitOrganizationRecord;
    orgLogin?: string;
    repo: string;
    path: string;
    ref?: string;
    raw?: boolean;
    skipCache?: boolean;
    cacheTtl?: number;
  }): Promise<{ content: string; sha: string } | null> {
    try {
      const resolvedOrg = await resolveGitOrganization(gitOrganization, orgLogin, repo);
      if (isNativeOrg(resolvedOrg)) {
        // Read straight from the store: no cache (it is one indexed read, and
        // another process's write would otherwise read stale here).
        if (!native.isCurrentRef(ref)) return null;
        const file = await native.getFile(await native.nativeClassroomIdFor(resolvedOrg), path);
        if (!file) return null;
        return {
          content: raw ? file.bytes.toString('base64') : file.bytes.toString('utf-8'),
          sha: file.sha,
        };
      }

      // Check cache first (unless explicitly skipped or is an image)
      // Images are excluded because they're large and rarely refetched
      // Ref-bearing reads bypass the cache entirely (cache is keyed
      // org:repo:path for the default branch only)
      const cacheKey = getCacheKey(resolvedOrg.login, repo, path);
      const cacheKeyWithRaw = raw ? cacheKey + ':content:raw' : cacheKey + ':content';
      if (!skipCache && !ref && !isImagePath(path)) {
        const cached = getCache<{ content: string; sha: string }>(cacheKeyWithRaw);
        if (cached !== null) {
          return cached;
        }
      }

      let data: { content: string; sha: string };
      if (isGitLab(resolvedOrg)) {
        const file = await gitlab.getFile(resolvedOrg, repo, path, ref);
        if (!file) return null;
        data = file;
      } else {
        const octokit = await getOctokit(resolvedOrg);
        const { data: file } = (await octokit.request('GET /repos/{owner}/{repo}/contents/{path}', {
          owner: resolvedOrg.login,
          repo,
          path,
          ...(ref ? { ref } : {}),
        })) as { data: { content?: string; encoding?: string; size?: number; sha: string } };
        // Files of 1-100 MB come back from the Contents API without their
        // content (`encoding: 'none'`, `content: ''`): read them through the
        // Git Blobs API by their sha, which serves up to 100 MB. Without this
        // a large page reads as an empty file.
        if (file.encoding === 'none' || (!file.content && (file.size ?? 0) > 0)) {
          const { data: blob } = await octokit.request(
            'GET /repos/{owner}/{repo}/git/blobs/{file_sha}',
            { owner: resolvedOrg.login, repo, file_sha: file.sha }
          );
          data = { content: String(blob.content ?? ''), sha: file.sha };
        } else {
          data = { content: file.content ?? '', sha: file.sha };
        }
      }

      // GitHub returns base64-encoded content for files
      // For binary files (raw=true), return the base64 string as-is
      // For text files, decode to UTF-8 string
      const content = raw
        ? data.content.replace(/\n/g, '') // GitHub adds newlines in base64, strip them
        : Buffer.from(data.content, 'base64').toString('utf-8');

      const result = {
        content,
        sha: data.sha,
      };

      // Cache the result (unless it's an image, a ref-bearing read, or a large
      // file: the cache is in-process and unbounded, and a 1-100 MB file read
      // through the Blobs API (a deck's video or PDF, read raw) would stay
      // resident in full for the cache's lifetime).
      const bytes = Math.floor((data.content.replace(/\s/g, '').length * 3) / 4);
      if (!ref && !isImagePath(path) && bytes <= CACHE_MAX_BYTES) {
        setCache(cacheKeyWithRaw, result, cacheTtl);
      }

      return result;
    } catch (error: unknown) {
      if (hasStatus(error, 404)) {
        const e = error as ErrorWithStatus & { request?: { url?: string }; message?: string };
        console.warn(
          `[ContentService.getContent] 404 for ${repo}/${path} url=${e.request?.url ?? '?'} msg=${e.message ?? '?'}`
        );
        return null;
      }
      // Log status + message only — the full error object carries request
      // headers (auth tokens) and payloads that must not land in logs.
      const e = error as ErrorWithStatus;
      console.error(
        `[ContentService.getContent] error for ${repo}/${path}: status=${e.status ?? '?'} msg=${e.message ?? '?'}`
      );
      throw error;
    }
  }

  /**
   * Get large file content using Git Blobs API (up to 100MB)
   * Use this for files > 1MB that exceed the Contents API limit
   * @param {Object} options
   * @param {Object} [options.gitOrganization] - GitOrganization record from database
   * @param {string} [options.orgLogin] - Organization login (fallback, assumes GITHUB)
   * @param {string} options.repo - Repository name
   * @param {string} options.path - File path
   * @returns {Promise<{ content: string, sha: string } | null>} - content is base64-encoded
   */
  static async getLargeContent({
    gitOrganization,
    orgLogin,
    repo,
    path,
  }: {
    gitOrganization?: GitOrganizationRecord;
    orgLogin?: string;
    repo: string;
    path: string;
  }): Promise<{ content: string; sha: string } | null> {
    try {
      const resolvedOrg = await resolveGitOrganization(gitOrganization, orgLogin, repo);
      if (isNativeOrg(resolvedOrg)) {
        const file = await native.getFile(await native.nativeClassroomIdFor(resolvedOrg), path);
        return file ? { content: file.bytes.toString('base64'), sha: file.sha } : null;
      }
      if (isGitLab(resolvedOrg)) {
        const meta = await gitlab.getMeta(resolvedOrg, repo, path);
        const bytes = meta ? await gitlab.getBlob(resolvedOrg, repo, meta.sha) : null;
        return meta && bytes ? { content: bytes.toString('base64'), sha: meta.sha } : null;
      }
      const octokit = await getOctokit(resolvedOrg);

      // Step 1: Get the file SHA from Contents API (metadata only, works for any size)
      const { data: fileData } = await octokit.request(
        'GET /repos/{owner}/{repo}/contents/{path}',
        {
          owner: resolvedOrg.login,
          repo,
          path,
        }
      );

      // Step 2: Use Git Blobs API to fetch the actual content (supports up to 100MB)
      const { data: blobData } = await octokit.request(
        'GET /repos/{owner}/{repo}/git/blobs/{file_sha}',
        {
          owner: resolvedOrg.login,
          repo,
          file_sha: fileData.sha,
        }
      );

      // Blobs API returns base64-encoded content
      return {
        content: blobData.content.replace(/\n/g, ''), // Strip newlines from base64
        sha: fileData.sha,
      };
    } catch (error: unknown) {
      if (hasStatus(error, 404)) {
        return null;
      }
      throw error;
    }
  }

  /**
   * Fetch a blob's decoded utf-8 content by its blob sha (Git Blobs API).
   * Blob shas are content-addressed — no ref is needed and the content can
   * never change under the sha, so this is the canonical way to read "the
   * file as it was when a conflict token was handed out" (content-tools plan
   * §3b Phase 7.5: the editor's stale token IS the 3-way merge base).
   *
   * Never cached (immutable content, read once per stale save).
   *
   * @param {Object} options
   * @param {Object} [options.gitOrganization] - GitOrganization record from database
   * @param {string} [options.orgLogin] - Organization login (fallback, assumes GITHUB)
   * @param {string} options.repo - Repository name
   * @param {string} options.sha - The blob sha to fetch
   * @param {boolean} [options.raw] - Return the bytes as base64 (newlines
   *   stripped) instead of decoding them as utf-8 — for binary files. The Blobs
   *   API serves up to 100 MB, where the Contents API's JSON body stops at 1 MB.
   * @returns {Promise<{ content: string, sha: string } | null>} - null when the
   *   blob does not exist in the repo (404, or GitHub's 422 for a malformed sha)
   */
  static async getBlobContent({
    gitOrganization,
    orgLogin,
    repo,
    sha,
    raw = false,
  }: {
    gitOrganization?: GitOrganizationRecord;
    orgLogin?: string;
    repo: string;
    sha: string;
    raw?: boolean;
  }): Promise<{ content: string; sha: string } | null> {
    try {
      const resolvedOrg = await resolveGitOrganization(gitOrganization, orgLogin, repo);
      if (isNativeOrg(resolvedOrg)) {
        const bytes = await native.getBlob(await native.nativeClassroomIdFor(resolvedOrg), sha);
        if (!bytes) return null;
        return { content: raw ? bytes.toString('base64') : bytes.toString('utf-8'), sha };
      }
      if (isGitLab(resolvedOrg)) {
        const bytes = await gitlab.getBlob(resolvedOrg, repo, sha);
        return bytes ? { content: bytes.toString('utf-8'), sha } : null;
      }
      const octokit = await getOctokit(resolvedOrg);
      const { data } = await octokit.request('GET /repos/{owner}/{repo}/git/blobs/{file_sha}', {
        owner: resolvedOrg.login,
        repo,
        file_sha: sha,
      });
      // GitHub wraps the base64 at 60 columns; the newlines are transport.
      const base64 = String(data.content ?? '').replace(/\n/g, '');
      return {
        content: raw ? base64 : Buffer.from(base64, 'base64').toString('utf-8'),
        sha,
      };
    } catch (error: unknown) {
      if (hasStatus(error, 404) || hasStatus(error, 422)) {
        return null;
      }
      throw error;
    }
  }

  /**
   * Create or update a text file
   * @param {Object} options
   * @param {Object} [options.gitOrganization] - GitOrganization record from database
   * @param {string} [options.orgLogin] - Organization login (fallback, assumes GITHUB)
   * @param {string} options.repo - Repository name
   * @param {string} options.path - File path
   * @param {string} options.content - File content
   * @param {string} [options.expectedSha] - Expected SHA for optimistic
   *   locking. Sent as the PUT's `sha` so GitHub enforces it ATOMICALLY
   *   (compare-and-swap, not check-then-act); the uncached pre-check only
   *   exists for a clear early 409 and the deleted-file case. Without it, the
   *   write adopts whatever sha a fresh read returns (last-writer-wins).
   * @param {string} [options.branch] - Branch to commit to (default: repository default branch)
   * @param {string} [options.message] - Commit message
   * @param {boolean} [options.createOnly] - Create-only write: no sha is ever
   *   sent (never updates), and GitHub's 422 "file exists" rejection is mapped
   *   to a 409 so callers can treat it as an existence race. Mutually
   *   exclusive with expectedSha.
   * @returns {Promise<{ sha: string, commit: string, treeSha?: string }>} — `treeSha`
   *   is the new commit's root tree (GitHub only; undefined on GitLab)
   * @throws {Error} 409 Conflict if expectedSha doesn't match, if the file was
   *   deleted since it was read (expectedSha given but file missing), or if a
   *   createOnly write finds the file already exists
   */
  static async put({
    gitOrganization,
    orgLogin,
    repo,
    path,
    content,
    expectedSha,
    branch,
    message,
    createOnly = false,
  }: {
    gitOrganization?: GitOrganizationRecord;
    orgLogin?: string;
    repo: string;
    path: string;
    content: string;
    expectedSha?: string;
    branch?: string;
    message?: string;
    createOnly?: boolean;
  }): Promise<{ sha: string; commit: string; treeSha?: string }> {
    const resolvedOrg = await resolveGitOrganization(gitOrganization, orgLogin, repo);

    if (createOnly && expectedSha) {
      throw new Error('createOnly and expectedSha are mutually exclusive');
    }

    if (isNativeOrg(resolvedOrg)) {
      if (!native.isCurrentRef(branch)) throw new NativeClassroomError(NATIVE_NO_BRANCHES);
      const written = await native.putFile(
        await native.nativeClassroomIdFor(resolvedOrg),
        path,
        Buffer.from(content),
        { ...(expectedSha ? { expectedSha } : {}), createOnly }
      );
      return { sha: written.sha, commit: native.nativeCommitId() };
    }

    if (isGitLab(resolvedOrg)) {
      return this.#gitlabPut(resolvedOrg, {
        repo,
        path,
        bytes: Buffer.from(content),
        expectedSha,
        branch,
        message: message || `Update ${path}`,
        createOnly,
      });
    }
    const octokit = await getOctokit(resolvedOrg);

    // Pre-check when optimistic locking is requested (branch writes check the
    // sha on that branch). skipCache is REQUIRED here: a cached read could
    // vouch for a sha that main has already moved past, and the check exists
    // to produce a clear, early 409 — GitHub enforces the real precondition
    // below. The deleted-file case (404) can only be caught here: a sha-bearing
    // PUT against a missing file is not a conflict to GitHub.
    if (expectedSha) {
      const current = await this.getMeta({
        gitOrganization: resolvedOrg,
        repo,
        path,
        ref: branch,
        skipCache: true,
      });
      if (!current) {
        // A sha was expected but the file is gone: deleted = changed. Silently
        // recreating would resurrect content the deleter meant to remove.
        const error = new Error('File was deleted since it was read') as Error & { status: number };
        error.status = 409;
        throw error;
      }
      if (current.sha !== expectedSha) {
        const error = new Error('File was modified by someone else') as Error & { status: number };
        error.status = 409;
        throw error;
      }
    }

    // Get current SHA for update (required by GitHub API) — only when the
    // caller did NOT lock: expectedSha writes send the caller's sha directly
    // so GitHub enforces it atomically (a second read here would adopt a
    // concurrent write and defeat the lock — check-then-act, not CAS).
    // createOnly writes send no sha, so GitHub itself enforces non-existence
    // (422 when the file materialized concurrently).
    const existing =
      createOnly || expectedSha
        ? null
        : await this.getMeta({ gitOrganization: resolvedOrg, repo, path, ref: branch });

    let response;
    try {
      response = await octokit.request('PUT /repos/{owner}/{repo}/contents/{path}', {
        owner: resolvedOrg.login,
        repo,
        path,
        message: message || `Update ${path}`,
        content: Buffer.from(content).toString('base64'),
        // expectedSha is the atomic precondition; otherwise the fresh read's
        // sha (required for updates), undefined for creates.
        sha: expectedSha ?? existing?.sha,
        ...(branch ? { branch } : {}),
      });
    } catch (error: unknown) {
      // Sha-less create against an existing file → GitHub 422. For createOnly
      // callers that's the existence race, surfaced with conflict semantics.
      if (createOnly && hasStatus(error, 422)) {
        const conflict = new Error(
          `File already exists: ${path} (create-only write refused)`
        ) as Error & { status: number };
        conflict.status = 409;
        throw conflict;
      }
      // GitHub rejected the expectedSha precondition: the file moved between
      // the pre-check and the PUT. It answers 409 Conflict, and (observed in
      // practice) 422 "sha … does not match" for the SAME mismatch — map both
      // to the same conflict so the caller never gets a raw 422.
      if (
        expectedSha &&
        (hasStatus(error, 409) ||
          (hasStatus(error, 422) && /does not match|sha/i.test(getErrorMessage(error))))
      ) {
        const conflict = new Error('File was modified by someone else') as Error & {
          status: number;
        };
        conflict.status = 409;
        throw conflict;
      }
      throw error;
    }

    // Concurrent-delete race (live-probed): with an expectedSha the pre-check
    // saw the file present, but it was DELETED before this PUT landed. GitHub
    // has no "update-only" mode — a sha-bearing PUT on a now-missing path
    // CREATES the file (HTTP 201) instead of conflicting, silently resurrecting
    // content the deleter removed. The create cannot be cheaply prevented (no
    // compare-and-swap-on-delete API), so we surface the delete as the same
    // conflict AFTER the unwanted create; the caller reloads and the stray file
    // is reconciled (overwritten/removed) on the next write.
    if (expectedSha && response.status === 201) {
      const conflict = new Error('File was deleted since it was read') as Error & {
        status: number;
      };
      conflict.status = 409;
      throw conflict;
    }

    const { data } = response;

    // Invalidate cache for this path (and parent folder).
    // Branch writes don't touch the default branch's content, so they must
    // not disturb its (org:repo:path-keyed) cache entries.
    if (!branch) {
      invalidateCache(resolvedOrg.login, repo, path);
    }

    return {
      sha: data.content.sha,
      commit: data.commit.sha,
      // The new commit's ROOT tree — lets a caller resolve folder tree shas at
      // this commit by sha (`recordFolderTreesAfterCommit`). GitLab has none.
      treeSha: data.commit.tree?.sha,
    };
  }

  /**
   * Upload one binary file — THE entry point for a single-file upload into a
   * content repo: one size check, one type check, one too-large error.
   *
   * Two transports behind it, chosen by size, and deliberately not one:
   *
   *  - ≤ 1 MB: the Contents API `PUT` — ONE content-creating request. GitHub's
   *    secondary limit is 80 content-creating requests a minute per token, and
   *    every instructor in an org shares the installation's token, so the common
   *    case (a screenshot, a diagram) should spend one of them, not four.
   *  - > 1 MB: blob → tree → commit → ref (`uploadLarge`), which also retries a
   *    lost ref race instead of failing the upload.
   *
   * The 1 MB line is ours, a cost trade-off rather than a limit: the `PUT` has
   * no documented size, and both transports are bounded by the same thing —
   * GitHub refuses a request body of roughly 50 MB, which is why the cap is
   * `REPO_REST_MAX_BYTES`. Either transport's refusal becomes
   * `RepoFileTooLargeError`.
   *
   * Both write to `branch`. (The `PUT` used to omit it, so a small file went to
   * the repository's default branch and a large one to `branch` — two files
   * from one upload box could land on two branches.) Omitted, `branch` is the
   * repository's DEFAULT branch, asked through `resolveContentBranch` — not an
   * assumed `main`, which a course imported from an older org is not on.
   *
   * @param options.fileTypes - `'any'` only for a classroom `canDeliverContent`
   *   says yes to; defaults to the image/PDF allowlist. See `validateFile.ts`.
   * @param options.storedName - the exact name to store the file under
   *   (`stableFilename`), in place of the timestamped one — and the write
   *   becomes idempotent: when a file already exists at that path on `branch`,
   *   nothing is written and its `{ path, sha }` is returned. For a caller that
   *   may repeat the same upload (a retried placement job); `filename` is still
   *   what the type and size checks read.
   * @param options.keepName - store the file under `filename` exactly (one
   *   segment of letters, digits, `.`, `_`, `-`), replacing what is there —
   *   for files that reference each other by name (a game's scripts and
   *   sprites in a deck folder). A file already holding the same bytes is left
   *   as it is and returned, so a retried placement commits nothing twice.
   *   Exclusive with `storedName`.
   * @returns `{ path, sha, url }` — `url` is the raw.githubusercontent.com URL
   *   on `branch`.
   */
  static async upload({
    gitOrganization,
    orgLogin,
    repo,
    file,
    filename,
    folder,
    branch: requestedBranch,
    message,
    fileTypes = 'allowlist',
    storedName,
    keepName = false,
  }: {
    gitOrganization?: GitOrganizationRecord;
    orgLogin?: string;
    repo: string;
    file: Buffer;
    filename: string;
    folder: string;
    branch?: string;
    message?: string;
    fileTypes?: FileTypePolicy;
    storedName?: string;
    keepName?: boolean;
  }): Promise<{ path: string; sha: string; url: string }> {
    if (keepName && storedName !== undefined) {
      throw new Error('ContentService.upload: keepName and storedName are exclusive');
    }
    if (keepName && !KEPT_NAME.test(filename)) {
      throw new Error(`ContentService.upload: ${filename} cannot be kept as a file name`);
    }
    // Validate before anything touches the network: a file that is too large or
    // of the wrong type costs no round trip to find out.
    const validation = validateFile({ filename, size: file.length, fileTypes });
    if (!validation.valid) {
      if (validation.reason === 'too_large') throw new RepoFileTooLargeError();
      // Typed, so every boundary answers a 4xx the uploader can act on rather
      // than the 500 an untyped Error became (`uploadRefusalStatus`).
      throw new FileRefusedError(
        validation.error ?? 'That file cannot be uploaded.',
        validation.reason ?? 'type'
      );
    }

    const resolvedOrg = await resolveGitOrganization(gitOrganization, orgLogin, repo);
    const branch =
      requestedBranch ?? (await resolveContentBranch(resolvedOrg, resolvedOrg.login, repo));

    // Sanitize filename with timestamp — or the caller's stable name, which is
    // held to the same alphabet `sanitizeFilename` produces.
    if (storedName !== undefined && !/^[a-z0-9-]+(\.[a-z0-9]+)?$/.test(storedName)) {
      throw new Error(`ContentService.upload: storedName is not a sanitized name (${storedName})`);
    }
    const sanitizedFilename = keepName ? filename : (storedName ?? sanitizeFilename(filename));
    const filePath = folder
      ? `${folder.replace(/\/$/, '')}/${sanitizedFilename}`
      : sanitizedFilename;

    if (isNativeOrg(resolvedOrg)) {
      if (!native.isCurrentRef(branch)) throw new NativeClassroomError(NATIVE_NO_BRANCHES);
      const classroomId = await native.nativeClassroomIdFor(resolvedOrg);
      // `keepName` with the same bytes, or `storedName` already there: nothing
      // to write, as on Github.
      if (keepName || storedName !== undefined) {
        const existing = await native.getMeta(classroomId, filePath);
        if (existing && (storedName !== undefined || existing.sha === native.gitBlobSha(file))) {
          return {
            path: filePath,
            sha: existing.sha,
            url: rawFileUrl(resolvedOrg, repo, branch, filePath),
          };
        }
      }
      const [written] = await native.writeFiles(classroomId, [
        { path: filePath, bytes: file, name: filename },
      ]);
      return {
        path: filePath,
        sha: written!.sha,
        url: rawFileUrl(resolvedOrg, repo, branch, filePath),
      };
    }

    if (keepName) {
      const existing = await this.getMeta({
        gitOrganization: resolvedOrg,
        repo,
        path: filePath,
        ref: branch,
      });
      if (existing?.sha === gitlab.gitBlobSha(file)) {
        return {
          path: filePath,
          sha: existing.sha,
          url: rawFileUrl(resolvedOrg, repo, branch, filePath),
        };
      }
      // Blob → tree → commit writes whether or not the path exists (the
      // Contents PUT would need the old sha), on Github and Gitlab alike.
      return this.uploadLarge({
        gitOrganization: resolvedOrg,
        repo,
        file,
        filePath,
        branch,
        message: message || `Upload ${filePath}`,
      });
    }

    if (storedName !== undefined) {
      // Read at the branch itself (a ref-bearing read skips the cache), so a
      // file the previous attempt committed seconds ago is seen.
      const existing = await this.getMeta({
        gitOrganization: resolvedOrg,
        repo,
        path: filePath,
        ref: branch,
      });
      if (existing) {
        return {
          path: filePath,
          sha: existing.sha,
          url: rawFileUrl(resolvedOrg, repo, branch, filePath),
        };
      }
    }

    if (file.length > CONTENTS_PUT_MAX_BYTES) {
      return this.uploadLarge({
        gitOrganization: resolvedOrg,
        repo,
        file,
        filePath,
        branch,
        message: message || `Upload ${sanitizedFilename}`,
      });
    }

    if (isGitLab(resolvedOrg)) {
      const written = await this.#gitlabPut(resolvedOrg, {
        repo,
        path: filePath,
        bytes: file,
        branch,
        message: message || `Upload ${sanitizedFilename}`,
      });
      invalidateCache(resolvedOrg.login, repo, filePath);
      return {
        path: filePath,
        sha: written.sha,
        url: rawFileUrl(resolvedOrg, repo, branch, filePath),
      };
    }

    const octokit = await getOctokit(resolvedOrg);

    let data;
    try {
      ({ data } = await octokit.request('PUT /repos/{owner}/{repo}/contents/{path}', {
        owner: resolvedOrg.login,
        repo,
        path: filePath,
        message: message || `Upload ${sanitizedFilename}`,
        content: file.toString('base64'),
        branch,
      }));
    } catch (error: unknown) {
      throw asRepoTooLarge(error);
    }

    // Invalidate cache for this path (and parent folder)
    invalidateCache(resolvedOrg.login, repo, filePath);

    // Return raw.githubusercontent.com URL for immediate availability
    // GitHub Pages CDN can take 1-2 minutes to propagate new files
    return {
      path: filePath,
      sha: data.content.sha,
      url: `https://raw.githubusercontent.com/${resolvedOrg.login}/${repo}/${branch}/${filePath}`,
    };
  }

  /**
   * Commit one binary file as blob → tree → commit → ref, retrying a lost ref
   * race. `upload` sends files over 1 MB here; the size ceiling is the same
   * as the Contents path's (`REPO_REST_MAX_BYTES` — the blob is created from a
   * base64 JSON body too), and GitHub's refusal becomes `RepoFileTooLargeError`.
   * @param {Object} options
   * @param {Object} options.gitOrganization - GitOrganization record from database
   * @param {string} options.repo - Repository name
   * @param {Buffer} options.file - File buffer
   * @param {string} options.filePath - Full file path (already sanitized)
   * @param {string} [options.branch] - Branch name (default: 'main')
   * @param {string} [options.message] - Commit message
   * @returns {Promise<{ path: string, sha: string, url: string }>}
   */
  static async uploadLarge({
    gitOrganization,
    repo,
    file,
    filePath,
    branch = 'main',
    message,
  }: {
    gitOrganization: GitOrganizationRecord;
    repo: string;
    file: Buffer;
    filePath: string;
    branch?: string;
    message?: string;
  }): Promise<{ path: string; sha: string; url: string }> {
    if (isNativeOrg(gitOrganization)) {
      if (!native.isCurrentRef(branch)) throw new NativeClassroomError(NATIVE_NO_BRANCHES);
      const [written] = await native.writeFiles(
        await native.nativeClassroomIdFor(gitOrganization),
        [{ path: filePath, bytes: file }]
      );
      return {
        path: filePath,
        sha: written!.sha,
        url: rawFileUrl(gitOrganization, repo, branch, filePath),
      };
    }
    if (isGitLab(gitOrganization)) {
      const written = await this.#gitlabPut(gitOrganization, {
        repo,
        path: filePath,
        bytes: file,
        branch,
        message: message || `Upload ${filePath}`,
      });
      invalidateCache(gitOrganization.login, repo, filePath);
      return {
        path: filePath,
        sha: written.sha,
        url: rawFileUrl(gitOrganization, repo, branch, filePath),
      };
    }

    const octokit = await getOctokit(gitOrganization);

    // Step 1: Create the blob with file content (done once, content-addressed and idempotent)
    let blob;
    try {
      ({ data: blob } = await octokit.request('POST /repos/{owner}/{repo}/git/blobs', {
        owner: gitOrganization.login,
        repo,
        content: file.toString('base64'),
        encoding: 'base64',
      }));
    } catch (error: unknown) {
      throw asRepoTooLarge(error);
    }

    // Git Trees operation wrapped in retry logic for race condition handling
    const gitOperation = async () => {
      // Step 2: Get the current commit SHA for the branch (fresh on each attempt)
      const { data: refData } = await octokit.request('GET /repos/{owner}/{repo}/git/ref/{ref}', {
        owner: gitOrganization.login,
        repo,
        ref: `heads/${branch}`,
      });
      const currentCommitSha = refData.object.sha;

      // Step 3: Get the tree SHA from the current commit
      const { data: commitData } = await octokit.request(
        'GET /repos/{owner}/{repo}/git/commits/{commit_sha}',
        {
          owner: gitOrganization.login,
          repo,
          commit_sha: currentCommitSha,
        }
      );
      const baseTreeSha = commitData.tree.sha;

      // Step 4: Create a new tree with the blob
      const { data: treeData } = await octokit.request('POST /repos/{owner}/{repo}/git/trees', {
        owner: gitOrganization.login,
        repo,
        base_tree: baseTreeSha,
        tree: [
          {
            path: filePath,
            mode: '100644', // Regular file
            type: 'blob',
            sha: blob.sha,
          },
        ],
      });

      // Step 5: Create a new commit pointing to the new tree
      const { data: newCommit } = await octokit.request('POST /repos/{owner}/{repo}/git/commits', {
        owner: gitOrganization.login,
        repo,
        message: message || `Upload ${filePath}`,
        tree: treeData.sha,
        parents: [currentCommitSha],
      });

      // Step 6: Update the branch reference (this is where race condition can occur)
      await octokit.request('PATCH /repos/{owner}/{repo}/git/refs/{ref}', {
        owner: gitOrganization.login,
        repo,
        ref: `heads/${branch}`,
        sha: newCommit.sha,
      });

      return {
        path: filePath,
        sha: blob.sha,
        url: `https://raw.githubusercontent.com/${gitOrganization.login}/${repo}/${branch}/${filePath}`,
      };
    };

    const result = await this.#withGitRetry(gitOperation);

    // Invalidate cache for this path (and parent folder)
    invalidateCache(gitOrganization.login, repo, filePath);

    return result;
  }

  /**
   * Delete a file
   * @param {Object} options
   * @param {Object} [options.gitOrganization] - GitOrganization record from database
   * @param {string} [options.orgLogin] - Organization login (fallback, assumes GITHUB)
   * @param {string} options.repo - Repository name
   * @param {string} options.path - File path
   * @param {string} [options.message] - Commit message
   * @returns {Promise<{ commit: string }>}
   */
  static async delete({
    gitOrganization,
    orgLogin,
    repo,
    path,
    message,
  }: {
    gitOrganization?: GitOrganizationRecord;
    orgLogin?: string;
    repo: string;
    path: string;
    message?: string;
  }): Promise<{ commit: string }> {
    const resolvedOrg = await resolveGitOrganization(gitOrganization, orgLogin, repo);

    if (isNativeOrg(resolvedOrg)) {
      await native.deleteFile(await native.nativeClassroomIdFor(resolvedOrg), path);
      return { commit: native.nativeCommitId() };
    }

    if (isGitLab(resolvedOrg)) {
      const target = await gitlab.gitlabDefaultBranch(resolvedOrg, repo);
      const current = await gitlab.headFileAt(resolvedOrg, repo, path, target);
      if (!current) {
        throw new Error(`File not found: ${path}`);
      }
      const commit = await gitlab.commit(resolvedOrg, repo, target, message || `Delete ${path}`, [
        { action: 'delete', file_path: path, last_commit_id: current.lastCommit },
      ]);
      invalidateCache(resolvedOrg.login, repo, path);
      return { commit };
    }

    const octokit = await getOctokit(resolvedOrg);

    // Get current SHA (required for delete)
    const existing = await this.getMeta({ gitOrganization: resolvedOrg, repo, path });
    if (!existing) {
      throw new Error(`File not found: ${path}`);
    }

    const { data } = await octokit.request('DELETE /repos/{owner}/{repo}/contents/{path}', {
      owner: resolvedOrg.login,
      repo,
      path,
      message: message || `Delete ${path}`,
      sha: existing.sha,
    });

    // Invalidate cache for this path (and parent folder)
    invalidateCache(resolvedOrg.login, repo, path);

    return {
      commit: data.commit.sha,
    };
  }

  /**
   * Check if a file or folder exists
   * @param {Object} options
   * @param {Object} options.gitOrganization - GitOrganization record from database
   * @param {string} options.repo - Repository name
   * @param {string} options.path - Path to check
   * @returns {Promise<boolean>}
   */
  static async exists({
    gitOrganization,
    repo,
    path,
  }: {
    gitOrganization: GitOrganizationRecord;
    repo: string;
    path: string;
  }): Promise<boolean> {
    const meta = await this.getMeta({ gitOrganization, repo, path });
    return meta !== null;
  }

  /**
   * Get folder contents (list files)
   * @param {Object} options
   * @param {Object} [options.gitOrganization] - GitOrganization record from database
   * @param {string} [options.orgLogin] - Organization login (fallback, assumes GITHUB)
   * @param {string} options.repo - Repository name
   * @param {string} options.path - Folder path
   * @param {string} [options.ref] - Git ref (branch/tag/sha) to read from; bypasses the cache
   * @param {boolean} [options.skipCache=false] - Skip cache
   * @returns {Promise<Array<{ name: string, path: string, type: 'file' | 'dir', sha: string }>>}
   */
  static async listFolder({
    gitOrganization,
    orgLogin,
    repo,
    path,
    ref,
    skipCache = false,
  }: {
    gitOrganization?: GitOrganizationRecord;
    orgLogin?: string;
    repo: string;
    path: string;
    ref?: string;
    skipCache?: boolean;
  }): Promise<
    Array<{ name: string; path: string; type: 'file' | 'dir'; sha: string; size?: number }>
  > {
    try {
      const resolvedOrg = await resolveGitOrganization(gitOrganization, orgLogin, repo);
      if (isNativeOrg(resolvedOrg)) {
        if (!native.isCurrentRef(ref)) return [];
        return native.listFolder(await native.nativeClassroomIdFor(resolvedOrg), path);
      }

      // Check cache first (ref-bearing reads bypass the cache entirely —
      // it is keyed org:repo:path for the default branch only)
      const cacheKey = getCacheKey(resolvedOrg.login, repo, path) + ':list';
      if (!skipCache && !ref) {
        const cached =
          getCache<
            Array<{ name: string; path: string; type: 'file' | 'dir'; sha: string; size?: number }>
          >(cacheKey);
        if (cached !== null) {
          return cached;
        }
      }

      let result: Array<{
        name: string;
        path: string;
        type: 'file' | 'dir';
        sha: string;
        size?: number;
      }>;
      if (isGitLab(resolvedOrg)) {
        result = await gitlab.listFolder(resolvedOrg, repo, path, ref);
      } else {
        const octokit = await getOctokit(resolvedOrg);
        const { data } = await octokit.request('GET /repos/{owner}/{repo}/contents/{path}', {
          owner: resolvedOrg.login,
          repo,
          path,
          ...(ref ? { ref } : {}),
        });

        // GitHub returns array for directories, object for files
        if (!Array.isArray(data)) {
          return [];
        }

        result = (data as RepositoryContentItem[]).map(item => ({
          name: item.name,
          path: item.path,
          type: item.type === 'dir' ? 'dir' : 'file',
          sha: item.sha,
          // Bytes, as the directory listing reports them — lets a caller skip a
          // file it cannot carry before reading it.
          ...(typeof item.size === 'number' ? { size: item.size } : {}),
        }));
      }

      // Cache the result (not for ref-bearing reads)
      if (!ref) {
        setCache(cacheKey, result);
      }

      return result;
    } catch (error: unknown) {
      if (hasStatus(error, 404)) {
        return [];
      }
      throw error;
    }
  }

  /**
   * Every file under `folder` (recursively) on the repository's default
   * branch, from ONE snapshot of it: path and blob sha, no bytes.
   *
   * GitHub: the branch head's tree, read recursively in one call
   * (`readFolderTree`, which walks it a level at a time when GitHub truncates
   * the listing, and throws for a single folder too large to list whole).
   * Gitlab: the recursive repository tree at the default branch (every page
   * followed). Never cached. An absent repository or folder is an empty list.
   */
  static async listFolderFiles({
    gitOrganization,
    repo,
    folder,
  }: {
    gitOrganization: GitOrganizationRecord;
    repo: string;
    folder: string;
  }): Promise<Array<{ path: string; sha: string }>> {
    const root = folder.replace(/\/+$/, '');
    try {
      if (isNativeOrg(gitOrganization)) {
        const files = await native.listFiles(
          await native.nativeClassroomIdFor(gitOrganization),
          root
        );
        return files.map(file => ({ path: file.path, sha: file.sha }));
      }
      if (isGitLab(gitOrganization)) {
        const branch = await gitlab.gitlabDefaultBranch(gitOrganization, repo);
        const entries = await gitlab.listFolder(gitOrganization, repo, root, branch, true);
        return entries
          .filter(entry => entry.type === 'file')
          .map(entry => ({ path: entry.path, sha: entry.sha }));
      }
      const octokit = await getOctokit(gitOrganization);
      const owner = gitOrganization.login;
      const branch = await resolveContentBranch(gitOrganization, owner, repo);
      const { data: refData } = await octokit.request('GET /repos/{owner}/{repo}/git/ref/{ref}', {
        owner,
        repo,
        ref: `heads/${branch}`,
      });
      const { data: commitData } = await octokit.request(
        'GET /repos/{owner}/{repo}/git/commits/{commit_sha}',
        { owner, repo, commit_sha: refData.object.sha }
      );
      const { files } = await readFolderTree(octokit, owner, repo, commitData.tree.sha, root);
      const prefix = root ? `${root}/` : '';
      return files.map(file => ({ path: `${prefix}${file.relativePath}`, sha: file.sha }));
    } catch (error: unknown) {
      if (hasStatus(error, 404) || hasStatus(error, 409)) {
        // 404: no repository; 409: GitHub's answer for an empty repository.
        return [];
      }
      throw error;
    }
  }

  /**
   * Find orphaned images in a folder that aren't referenced in HTML content
   * @param {Object} options
   * @param {Object} [options.gitOrganization] - GitOrganization record from database
   * @param {string} [options.orgLogin] - Organization login (fallback, assumes GITHUB)
   * @param {string} options.repo - Repository name
   * @param {string} options.imagesFolder - Path to images folder
   * @param {string} options.htmlContent - HTML content to check for references
   * @param {string} [options.branch] - Branch name (default: 'main')
   * @returns {Promise<Array<{ name: string, path: string, url: string }>>}
   */
  static async findOrphanedImages({
    gitOrganization,
    orgLogin,
    repo,
    imagesFolder,
    htmlContent,
    branch = 'main',
  }: {
    gitOrganization?: GitOrganizationRecord;
    orgLogin?: string;
    repo: string;
    imagesFolder: string;
    htmlContent: string;
    branch?: string;
  }): Promise<Array<{ name: string; path: string; url: string }>> {
    const resolvedOrg = await resolveGitOrganization(gitOrganization, orgLogin, repo);
    // List all files in the images folder
    const files = await this.listFolder({ gitOrganization: resolvedOrg, repo, path: imagesFolder });

    // Filter to only image files
    const imageExtensions = ['.png', '.jpg', '.jpeg', '.gif', '.webp', '.svg'];
    const imageFiles = files.filter(
      f => f.type === 'file' && imageExtensions.some(ext => f.name.toLowerCase().endsWith(ext))
    );

    if (imageFiles.length === 0) {
      return [];
    }

    // Find which images are referenced in the HTML
    // Check for both raw.githubusercontent.com and github.io URLs
    const orphaned = imageFiles.filter(file => {
      // Check if filename appears in HTML (could be in various URL formats)
      const filenameInHtml = htmlContent.includes(file.name);
      const fullPathInHtml = htmlContent.includes(file.path);
      return !filenameInHtml && !fullPathInHtml;
    });

    // Return with URLs for display
    return orphaned.map(file => ({
      name: file.name,
      path: file.path,
      url: rawFileUrl(resolvedOrg, repo, branch, file.path),
    }));
  }

  /**
   * Delete multiple files in a single operation
   * @param {Object} options
   * @param {Object} [options.gitOrganization] - GitOrganization record from database
   * @param {string} [options.orgLogin] - Organization login (fallback, assumes GITHUB)
   * @param {string} options.repo - Repository name
   * @param {string[]} options.paths - Array of file paths to delete
   * @param {string} [options.message] - Commit message
   * @returns {Promise<{ deleted: number, errors: string[] }>}
   */
  static async deleteMultiple({
    gitOrganization,
    orgLogin,
    repo,
    paths,
    message,
  }: {
    gitOrganization?: GitOrganizationRecord;
    orgLogin?: string;
    repo: string;
    paths: string[];
    message?: string;
  }): Promise<{ deleted: number; errors: string[] }> {
    const resolvedOrg = await resolveGitOrganization(gitOrganization, orgLogin, repo);
    let deleted = 0;
    const errors: string[] = [];

    for (const path of paths) {
      try {
        await this.delete({
          gitOrganization: resolvedOrg,
          repo,
          path,
          message: message || `Delete ${path}`,
        });
        deleted++;
      } catch (error: unknown) {
        errors.push(`${path}: ${getErrorMessage(error)}`);
      }
    }

    return { deleted, errors };
  }

  /**
   * Upload multiple files in a single commit using Git Trees API.
   * This is much more efficient than individual uploads - 50 images = 1 commit instead of 50.
   * All files are uploaded atomically (all succeed or none).
   *
   * No size or type validation of its own — callers check their files first
   * (against `REPO_REST_MAX_BYTES`, and whatever type policy is theirs). A file
   * GitHub still refuses as too large surfaces as `RepoFileTooLargeError`
   * naming that file, and nothing is committed.
   * @param {Object} options
   * @param {Object} [options.gitOrganization] - GitOrganization record from database
   * @param {string} [options.orgLogin] - Organization login (fallback, assumes GITHUB)
   * @param {string} options.repo - Repository name
   * @param {Array<{path: string, content: string, encoding?: 'utf-8' | 'base64'}>} options.files - Files to upload
   * @param {string} [options.branch] - Branch name (default: 'main')
   * @param {string} [options.message] - Commit message
   * @returns {Promise<{ commit: string, filesUploaded: number, files: Array<{ path: string, sha: string }> }>}
   *   `files` carries each file's blob sha (identical to the Contents-API file
   *   sha), so callers can compare against future getMeta reads.
   */
  static async uploadBatch({
    gitOrganization,
    orgLogin,
    repo,
    files,
    branch = 'main',
    message,
    onProgress,
    verifyBaseTree,
    primeCache = false,
    allowRootCommit = false,
  }: {
    gitOrganization?: GitOrganizationRecord;
    orgLogin?: string;
    repo: string;
    files: Array<{ path: string; content: string; encoding?: 'utf-8' | 'base64' }>;
    branch?: string;
    message?: string;
    onProgress?: (progress: {
      current: number;
      total: number;
      filename: string | undefined;
    }) => void;
    /**
     * Opt-in read-after-write coherence: on success (default-branch writes
     * only), store each utf-8 file's { content, sha } into the response cache
     * getContent reads, so a same-process read immediately after the commit
     * sees the new content despite GitHub's Contents-API replication lag.
     */
    primeCache?: boolean;
    /**
     * Optimistic-concurrency hook, run on EVERY retry attempt against the
     * commit the new tree will be based on. `getFileSha(path)` returns the
     * blob sha of `path` at that base commit (null if absent). Throw to abort
     * the write — unlike put(), the Trees API has no per-file precondition and
     * #withGitRetry would otherwise retry PAST a concurrent commit, so this is
     * the only way to make batch writes a true compare-and-swap.
     */
    verifyBaseTree?: (ctx: {
      getFileSha: (path: string) => Promise<string | null>;
    }) => Promise<void>;
    /**
     * Allow writing into a repository that has NO commits yet. Until an initial
     * commit exists GitHub answers 409 "Git Repository is empty" to the whole
     * Git Data API — `POST /git/blobs` included — so a root commit cannot be
     * assembled at all. The only endpoint that works on an empty repo is the
     * Contents API, so this seeds `files[0]` through it (creating `branch`,
     * which becomes the repo's default) and then runs the normal batch path.
     * Off by default — every existing caller writes to a branch that exists,
     * where a missing ref is a real error worth surfacing.
     */
    allowRootCommit?: boolean;
  }): Promise<{
    commit: string;
    /** The new commit's root tree (GitHub only). */
    treeSha?: string;
    filesUploaded: number;
    files: Array<{ path: string; sha: string }>;
  }> {
    if (!files || files.length === 0) {
      throw new Error('No files to upload');
    }

    const resolvedOrg = await resolveGitOrganization(gitOrganization, orgLogin, repo);

    if (isNativeOrg(resolvedOrg)) {
      if (!native.isCurrentRef(branch)) throw new NativeClassroomError(NATIVE_NO_BRANCHES);
      const written = await native.writeFiles(
        await native.nativeClassroomIdFor(resolvedOrg),
        files.map(file => ({
          path: file.path,
          bytes: Buffer.from(
            file.content,
            (file.encoding ?? 'utf-8') === 'base64' ? 'base64' : 'utf-8'
          ),
        })),
        verifyBaseTree ? { check: getSha => verifyBaseTree({ getFileSha: getSha }) } : {}
      );
      onProgress?.({ current: files.length, total: files.length, filename: undefined });
      return {
        commit: native.nativeCommitId(),
        filesUploaded: written.length,
        files: written,
      };
    }

    if (isGitLab(resolvedOrg)) {
      return this.#gitlabUploadBatch(resolvedOrg, {
        repo,
        files,
        branch,
        message: message || `Upload ${files.length} files`,
        onProgress,
        verifyBaseTree,
        primeCache,
      });
    }

    const octokit = await getOctokit(resolvedOrg);

    // Step 0 (opt-in): give an EMPTY repository its initial commit, because
    // every Git Data API call below — starting with blob creation — answers
    // 409 "Git Repository is empty" until one exists. Passing `branch`
    // explicitly makes the seed create that branch, so the result does not
    // depend on the org's default-branch-name setting.
    if (allowRootCommit) {
      let repositoryIsEmpty = false;
      try {
        await octokit.request('GET /repos/{owner}/{repo}/git/ref/{ref}', {
          owner: resolvedOrg.login,
          repo,
          ref: `heads/${branch}`,
        });
      } catch (error: unknown) {
        // 409 is specifically "no commits yet". A 404 here means the REPO has
        // commits but this branch is missing — a real error, left to surface.
        if (!hasStatus(error, 409)) throw error;
        repositoryIsEmpty = true;
      }
      if (repositoryIsEmpty) {
        const seed = files[0]!;
        try {
          await sendBatchWrite(octokit, 'PUT /repos/{owner}/{repo}/contents/{path}', {
            owner: resolvedOrg.login,
            repo,
            path: seed.path,
            message: message || `Upload ${files.length} files`,
            content:
              (seed.encoding ?? 'utf-8') === 'base64'
                ? seed.content
                : Buffer.from(seed.content).toString('base64'),
            branch,
          });
        } catch (error: unknown) {
          throw asRepoTooLarge(error, basenameOf(seed.path));
        }
        // The seed file is re-written identically by the batch below, so the
        // final tree is exactly `files` either way.
      }
    }

    // Step 1: Create blobs for all files, BLOB_CONCURRENCY at a time (done once,
    // content-addressed and idempotent). Not all at once: every blob is a
    // content-creating request, and GitHub allows an installation 80 of those
    // a minute and 500 an hour — shared by every classroom in the org. A
    // 50-image import fired in parallel spends most of a minute's budget in one
    // burst and trips the secondary rate limit for everyone else. Concurrency
    // bounds the burst; the RATE is bounded by the Octokit throttling plugin,
    // whose write limiter (one write a second, shared by every client in the
    // process) spreads a 200-file import over minutes instead of letting it be
    // refused part-way through.
    // Track progress as each blob completes
    let completedCount = 0;
    const totalFiles = files.length;

    const blobResults = await mapWithConcurrency(
      files,
      BLOB_CONCURRENCY,
      async ({ path, content, encoding = 'utf-8' }) => {
        // Per file, so a refusal can name the file that caused it: GitHub's
        // too-large answer arrives here, on the blob, never on the commit.
        let data;
        try {
          ({ data } = await sendBatchWrite(octokit, 'POST /repos/{owner}/{repo}/git/blobs', {
            owner: resolvedOrg.login,
            repo,
            content: encoding === 'base64' ? content : Buffer.from(content).toString('base64'),
            encoding: 'base64',
          }));
        } catch (error: unknown) {
          throw asRepoTooLarge(error, basenameOf(path));
        }

        // Report progress after each blob is created
        completedCount++;
        if (onProgress) {
          onProgress({
            current: completedCount,
            total: totalFiles,
            filename: path.split('/').pop(), // Just the filename
          });
        }

        return { path, sha: data.sha };
      }
    );

    // Git Trees operation wrapped in retry logic for race condition handling
    const gitOperation = async () => {
      // Step 2: Get current commit SHA for the branch (fresh on each attempt)
      const { data: refData } = await octokit.request('GET /repos/{owner}/{repo}/git/ref/{ref}', {
        owner: resolvedOrg.login,
        repo,
        ref: `heads/${branch}`,
      });
      const currentCommitSha = refData.object.sha;

      // Optimistic-concurrency check against THIS attempt's base commit —
      // must re-run per retry or a retry would silently clobber the very
      // concurrent commit that caused the ref race.
      if (verifyBaseTree) {
        await verifyBaseTree({
          getFileSha: async (path: string) => {
            try {
              const { data } = await octokit.request('GET /repos/{owner}/{repo}/contents/{path}', {
                owner: resolvedOrg.login,
                repo,
                path,
                ref: currentCommitSha,
              });
              return Array.isArray(data) ? null : (data.sha ?? null);
            } catch (error) {
              if ((error as { status?: number }).status === 404) return null;
              throw error;
            }
          },
        });
      }

      // Step 3: Get the tree SHA from the current commit
      const { data: commitData } = await octokit.request(
        'GET /repos/{owner}/{repo}/git/commits/{commit_sha}',
        {
          owner: resolvedOrg.login,
          repo,
          commit_sha: currentCommitSha,
        }
      );
      const baseTreeSha = commitData.tree.sha;

      // Step 4: Create a new tree with all blobs
      const { data: treeData } = await sendBatchWrite(
        octokit,
        'POST /repos/{owner}/{repo}/git/trees',
        {
          owner: resolvedOrg.login,
          repo,
          base_tree: baseTreeSha,
          tree: blobResults.map(({ path, sha }) => ({
            path,
            mode: '100644', // Regular file
            type: 'blob',
            sha,
          })),
        }
      );

      // Step 5: Create a new commit pointing to the new tree
      const { data: newCommit } = await sendBatchWrite(
        octokit,
        'POST /repos/{owner}/{repo}/git/commits',
        {
          owner: resolvedOrg.login,
          repo,
          message: message || `Upload ${files.length} files`,
          tree: treeData.sha,
          parents: [currentCommitSha],
        }
      );

      // Step 6: Update the branch reference (this is where race condition can occur)
      await sendBatchWrite(octokit, 'PATCH /repos/{owner}/{repo}/git/refs/{ref}', {
        owner: resolvedOrg.login,
        repo,
        ref: `heads/${branch}`,
        sha: newCommit.sha,
      });

      return {
        commit: newCommit.sha,
        treeSha: treeData.sha,
        filesUploaded: files.length,
        files: blobResults.map(({ path, sha }) => ({ path, sha })),
      };
    };

    const result = await this.#withGitRetry(gitOperation);

    // Invalidate cache for all uploaded files and their parent folders
    for (const file of files) {
      invalidateCache(resolvedOrg.login, repo, file.path);
    }

    // Prime the response cache with the just-written content (default branch
    // only — the cache is keyed org:repo:path for the default branch). Runs
    // AFTER invalidation so the fresh entries survive.
    if (primeCache && branch === 'main') {
      const shaByPath = new Map(result.files.map(f => [f.path, f.sha]));
      for (const file of files) {
        if ((file.encoding ?? 'utf-8') !== 'utf-8' || isImagePath(file.path)) continue;
        const sha = shaByPath.get(file.path);
        if (!sha) continue;
        setCache(getCacheKey(resolvedOrg.login, repo, file.path) + ':content', {
          content: file.content,
          sha,
        });
      }
    }

    return result;
  }

  /**
   * Delete an entire folder and its contents in a single commit
   * Uses Git Trees API for atomic deletion
   * @param {Object} options
   * @param {Object} [options.gitOrganization] - GitOrganization record from database
   * @param {string} [options.orgLogin] - Organization login (fallback, assumes GITHUB)
   * @param {string} options.repo - Repository name
   * @param {string} options.path - Folder path to delete
   * @param {string} [options.branch] - Branch name (default: 'main')
   * @param {string} [options.message] - Commit message
   * @returns {Promise<{ commit: string, filesDeleted: number }>}
   */
  static async deleteFolder({
    gitOrganization,
    orgLogin,
    repo,
    path,
    branch = 'main',
    message,
  }: {
    gitOrganization?: GitOrganizationRecord;
    orgLogin?: string;
    repo: string;
    path: string;
    branch?: string;
    message?: string;
  }): Promise<{ commit: string | null; filesDeleted: number }> {
    const resolvedOrg = await resolveGitOrganization(gitOrganization, orgLogin, repo);

    if (isNativeOrg(resolvedOrg)) {
      if (!native.isCurrentRef(branch)) throw new NativeClassroomError(NATIVE_NO_BRANCHES);
      const filesDeleted = await native.deleteFolder(
        await native.nativeClassroomIdFor(resolvedOrg),
        path
      );
      return { commit: filesDeleted ? native.nativeCommitId() : null, filesDeleted };
    }

    if (isGitLab(resolvedOrg)) {
      const entries = await gitlab.listFolder(resolvedOrg, repo, path, branch, true);
      const doomed = entries.filter(entry => entry.type === 'file').map(entry => entry.path);
      if (doomed.length === 0) return { commit: null, filesDeleted: 0 };
      const commit = await gitlab.commit(
        resolvedOrg,
        repo,
        branch,
        message || `Delete folder ${path}`,
        doomed.map(filePath => ({ action: 'delete', file_path: filePath }))
      );
      for (const filePath of doomed) invalidateCache(resolvedOrg.login, repo, filePath);
      invalidateCache(resolvedOrg.login, repo, path);
      return { commit, filesDeleted: doomed.length };
    }

    const octokit = await getOctokit(resolvedOrg);

    // Get all files in the folder recursively (done once, outside retry loop)
    const filesToDelete: string[] = [];

    async function collectFiles(folderPath: string) {
      try {
        const { data } = await octokit.request('GET /repos/{owner}/{repo}/contents/{path}', {
          owner: resolvedOrg.login,
          repo,
          path: folderPath,
        });

        const items = Array.isArray(data) ? data : [data];
        for (const item of items) {
          if (item.type === 'dir') {
            await collectFiles(item.path);
          } else {
            filesToDelete.push(item.path);
          }
        }
      } catch (error: unknown) {
        if (!hasStatus(error, 404)) throw error;
      }
    }

    await collectFiles(path);

    if (filesToDelete.length === 0) {
      return { commit: null, filesDeleted: 0 };
    }

    // Git Trees operation wrapped in retry logic for race condition handling
    const gitOperation = async () => {
      // Step 1: Get current commit SHA for the branch (fresh on each attempt)
      const { data: refData } = await octokit.request('GET /repos/{owner}/{repo}/git/ref/{ref}', {
        owner: resolvedOrg.login,
        repo,
        ref: `heads/${branch}`,
      });
      const currentCommitSha = refData.object.sha;

      // Step 2: Get the tree SHA from the current commit
      const { data: commitData } = await octokit.request(
        'GET /repos/{owner}/{repo}/git/commits/{commit_sha}',
        {
          owner: resolvedOrg.login,
          repo,
          commit_sha: currentCommitSha,
        }
      );
      const baseTreeSha = commitData.tree.sha;

      // Step 3: Create a new tree with files removed (sha: null deletes the file)
      const { data: treeData } = await octokit.request('POST /repos/{owner}/{repo}/git/trees', {
        owner: resolvedOrg.login,
        repo,
        base_tree: baseTreeSha,
        tree: filesToDelete.map(filePath => ({
          path: filePath,
          mode: '100644',
          type: 'blob',
          sha: null, // null SHA means delete
        })),
      });

      // Step 4: Create a new commit pointing to the new tree
      const { data: newCommit } = await octokit.request('POST /repos/{owner}/{repo}/git/commits', {
        owner: resolvedOrg.login,
        repo,
        message: message || `Delete folder ${path}`,
        tree: treeData.sha,
        parents: [currentCommitSha],
      });

      // Step 5: Update the branch reference (this is where race condition can occur)
      await octokit.request('PATCH /repos/{owner}/{repo}/git/refs/{ref}', {
        owner: resolvedOrg.login,
        repo,
        ref: `heads/${branch}`,
        sha: newCommit.sha,
      });

      return {
        commit: newCommit.sha,
        filesDeleted: filesToDelete.length,
      };
    };

    const result = await this.#withGitRetry(gitOperation);

    // Invalidate cache for all deleted files and the folder itself
    for (const filePath of filesToDelete) {
      invalidateCache(resolvedOrg.login, repo, filePath);
    }
    // Also invalidate the folder path itself
    invalidateCache(resolvedOrg.login, repo, path);

    return result;
  }

  /**
   * Copy a folder, recursively, to another path in the SAME repo — one commit.
   *
   * No file bytes move. Git is content-addressed and both paths live in one
   * repo, so the copy is a new tree whose entries point at the blob shas the
   * source already has: one tree read → one tree → one commit → one ref. That
   * is what lets a folder holding a 60 MB video duplicate at all — reading it
   * back through the Contents API stops at 1 MB, and writing it again through
   * any REST call stops near 35 MB — and it costs the org's shared token four
   * content-creating requests instead of one per file.
   *
   * The source is read from ONE commit's tree — the default branch's head —
   * with a single recursive tree call, so every entry comes from the same
   * snapshot and no directory stops at the Contents API's 1,000-entry listing.
   * Should GitHub truncate that response, the same commit's tree is walked one
   * level at a time instead. Modes are carried as they are (`100644`, an
   * executable `100755`, a symlink `120000`); a submodule (`160000`) points at
   * a commit in another repository and is not copied — it is reported in
   * `skipped` rather than failing the copy.
   *
   * Committed to the repository's DEFAULT branch, the one the tree is read at.
   *
   * @returns `{ copied, paths, entries, skipped }`:
   *   - `paths` — the DESTINATION paths written, recursively. The caller needs
   *     them to decide what the copy actually carries: a duplicated deck's HTML
   *     can reference a file by way of another repo, and repointing such a
   *     reference at this copy is only correct when the file is in it.
   *   - `entries` — the same files as `{ path, sha }` (destination path, blob
   *     sha), for recording the copy in the classroom's asset map.
   *   - `skipped` — SOURCE paths not copied (submodules).
   */
  static async copyFolder({
    gitOrganization,
    repo,
    sourcePath,
    destPath,
    message,
  }: {
    gitOrganization: GitOrganizationRecord;
    repo: string;
    sourcePath: string;
    destPath: string;
    message?: string;
  }): Promise<{
    copied: number;
    paths: string[];
    entries: Array<{ path: string; sha: string }>;
    skipped: string[];
  }> {
    if (isNativeOrg(gitOrganization)) {
      const entries = await native.copyFolder(
        await native.nativeClassroomIdFor(gitOrganization),
        sourcePath,
        destPath
      );
      return { copied: entries.length, paths: entries.map(e => e.path), entries, skipped: [] };
    }
    if (isGitLab(gitOrganization)) {
      const target = await gitlab.gitlabDefaultBranch(gitOrganization, repo);
      const sourceEntries = (
        await gitlab.listFolder(gitOrganization, repo, sourcePath, target, true)
      ).filter(entry => entry.type === 'file');
      if (sourceEntries.length === 0) return { copied: 0, paths: [], entries: [], skipped: [] };
      const files = await gitlab.mapLimit(sourceEntries, 6, async entry => {
        const bytes = await gitlab.getBlob(gitOrganization, repo, entry.sha);
        const relativePath = entry.path.slice(sourcePath.length).replace(/^\//, '');
        return {
          path: `${destPath}/${relativePath}`,
          bytes: bytes ?? Buffer.alloc(0),
          // Same bytes, same blob: the copy's sha is the source's.
          sha: entry.sha,
        };
      });
      const actions = await gitlab.upsertActions(gitOrganization, repo, target, files);
      await gitlab.commit(
        gitOrganization,
        repo,
        target,
        message || `Copy ${sourcePath} to ${destPath}`,
        actions
      );
      for (const file of files) invalidateCache(gitOrganization.login, repo, file.path);
      return {
        copied: files.length,
        paths: files.map(file => file.path),
        entries: files.map(file => ({ path: file.path, sha: file.sha })),
        skipped: [],
      };
    }

    const octokit = await getOctokit(gitOrganization);
    const owner = gitOrganization.login;
    const sourceRoot = sourcePath.replace(/\/+$/, '');
    const destRoot = destPath.replace(/\/+$/, '');

    const branch = await resolveContentBranch(gitOrganization, owner, repo);
    const readHeadTree = async (): Promise<{ commit: string; tree: string }> => {
      const { data: refData } = await octokit.request('GET /repos/{owner}/{repo}/git/ref/{ref}', {
        owner,
        repo,
        ref: `heads/${branch}`,
      });
      const commit: string = refData.object.sha;
      const { data: commitData } = await octokit.request(
        'GET /repos/{owner}/{repo}/git/commits/{commit_sha}',
        { owner, repo, commit_sha: commit }
      );
      return { commit, tree: commitData.tree.sha };
    };

    const snapshot = await readHeadTree();
    const { files, skipped } = await readFolderTree(
      octokit,
      owner,
      repo,
      snapshot.tree,
      sourceRoot
    );
    for (const path of skipped) {
      console.warn(`[ContentService.copyFolder] ${owner}/${repo}: not copying submodule ${path}`);
    }

    if (files.length === 0) return { copied: 0, paths: [], entries: [], skipped };

    const writes = files.map(file => ({
      path: `${destRoot}/${file.relativePath}`,
      mode: file.mode,
      type: 'blob' as const,
      sha: file.sha,
    }));
    const paths = writes.map(write => write.path);

    let first = true;
    await this.#withGitRetry(async () => {
      // The snapshot's head on the first attempt; a fresh one after a lost race.
      const head = first ? snapshot : await readHeadTree();
      first = false;

      const { data: treeData } = await octokit.request('POST /repos/{owner}/{repo}/git/trees', {
        owner,
        repo,
        base_tree: head.tree,
        tree: writes,
      });

      const { data: newCommit } = await octokit.request('POST /repos/{owner}/{repo}/git/commits', {
        owner,
        repo,
        message: message || `Copy ${sourceRoot} to ${destRoot}`,
        tree: treeData.sha,
        parents: [head.commit],
      });

      await octokit.request('PATCH /repos/{owner}/{repo}/git/refs/{ref}', {
        owner,
        repo,
        ref: `heads/${branch}`,
        sha: newCommit.sha,
      });
    });

    // Every file, and every folder listing the copy changed: the new folder's
    // own (it may have been listed empty, or missing, a moment ago), each
    // folder inside it, and the folder it was created IN — `invalidateCache`
    // clears only the parent's plain key, never a `:list`.
    for (const path of paths) invalidateCache(owner, repo, path);
    const listings = new Set<string>([parentFolder(destRoot), destRoot]);
    for (const path of paths) {
      for (let dir = parentFolder(path); dir.length > destRoot.length; dir = parentFolder(dir)) {
        listings.add(dir);
      }
    }
    for (const dir of listings) invalidateListing(owner, repo, dir);

    return {
      copied: paths.length,
      paths,
      entries: writes.map(({ path, sha }) => ({ path, sha })),
      skipped,
    };
  }

  /**
   * Create a branch (Git ref) pointing at an existing commit
   * Thin wrapper over POST /repos/{owner}/{repo}/git/refs
   * @param {Object} options
   * @param {Object} [options.gitOrganization] - GitOrganization record from database
   * @param {string} [options.orgLogin] - Organization login (fallback, assumes GITHUB)
   * @param {string} options.repo - Repository name
   * @param {string} options.branch - Branch name to create (without refs/heads/ prefix)
   * @param {string} options.fromSha - Commit sha the new branch points at
   * @returns {Promise<{ ref: string, sha: string }>}
   */
  static async createBranch({
    gitOrganization,
    orgLogin,
    repo,
    branch,
    fromSha,
  }: {
    gitOrganization?: GitOrganizationRecord;
    orgLogin?: string;
    repo: string;
    branch: string;
    fromSha: string;
  }): Promise<{ ref: string; sha: string }> {
    const resolvedOrg = await resolveGitOrganization(gitOrganization, orgLogin, repo);
    if (isNativeOrg(resolvedOrg)) throw new NativeClassroomError(NATIVE_NO_BRANCHES);
    if (isGitLab(resolvedOrg)) {
      return gitlab.createBranch(resolvedOrg, repo, branch, fromSha);
    }
    const octokit = await getOctokit(resolvedOrg);

    const { data } = await octokit.request('POST /repos/{owner}/{repo}/git/refs', {
      owner: resolvedOrg.login,
      repo,
      ref: `refs/heads/${branch}`,
      sha: fromSha,
    });

    return {
      ref: data.ref,
      sha: data.object.sha,
    };
  }

  /**
   * Delete a branch (Git ref)
   * Thin wrapper over DELETE /repos/{owner}/{repo}/git/refs/{ref}
   * @param {Object} options
   * @param {Object} [options.gitOrganization] - GitOrganization record from database
   * @param {string} [options.orgLogin] - Organization login (fallback, assumes GITHUB)
   * @param {string} options.repo - Repository name
   * @param {string} options.branch - Branch name to delete (without refs/heads/ prefix)
   * @returns {Promise<{ deleted: boolean }>}
   */
  static async deleteBranch({
    gitOrganization,
    orgLogin,
    repo,
    branch,
  }: {
    gitOrganization?: GitOrganizationRecord;
    orgLogin?: string;
    repo: string;
    branch: string;
  }): Promise<{ deleted: boolean }> {
    const resolvedOrg = await resolveGitOrganization(gitOrganization, orgLogin, repo);
    // No branch can exist: absent, the answer a best-effort delete expects.
    if (isNativeOrg(resolvedOrg)) throw native.noSuchRef(branch);
    if (isGitLab(resolvedOrg)) {
      await gitlab.deleteBranch(resolvedOrg, repo, branch);
      return { deleted: true };
    }
    const octokit = await getOctokit(resolvedOrg);

    await octokit.request('DELETE /repos/{owner}/{repo}/git/refs/{ref}', {
      owner: resolvedOrg.login,
      repo,
      ref: `heads/${branch}`,
    });

    return { deleted: true };
  }

  /**
   * Merge one branch into another via the GitHub merge API
   * Thin wrapper over POST /repos/{owner}/{repo}/merges
   *
   * Note: after a successful merge into the default branch, cached reads for
   * the merged paths may be stale for up to the cache TTL — sha-bearing reads
   * after a merge should pass skipCache.
   *
   * @param {Object} options
   * @param {Object} [options.gitOrganization] - GitOrganization record from database
   * @param {string} [options.orgLogin] - Organization login (fallback, assumes GITHUB)
   * @param {string} options.repo - Repository name
   * @param {string} options.base - Branch to merge into (e.g. 'main')
   * @param {string} options.head - Branch to merge from
   * @param {string} [options.message] - Commit message for the merge commit
   * @returns {Promise<{ merged: boolean, sha?: string, conflict?: boolean, noop?: true }>}
   *   - `{ merged: true, sha }` — merge commit created
   *   - `{ merged: true }` — merged without a merge commit (a Gitlab project
   *     that merges by fast forward): base moved, but there is no sha
   *   - `{ merged: true, noop: true }` — base already contains head (nothing to
   *     merge; Github's HTTP 204). Only `noop` says the merge changed nothing;
   *     a missing `sha` does not.
   *   - `{ merged: false, conflict: true }` — merge conflict (HTTP 409)
   *   Other errors (missing base/head, permissions, …) are thrown.
   */
  static async mergeBranch({
    gitOrganization,
    orgLogin,
    repo,
    base,
    head,
    message,
  }: {
    gitOrganization?: GitOrganizationRecord;
    orgLogin?: string;
    repo: string;
    base: string;
    head: string;
    message?: string;
  }): Promise<{ merged: boolean; sha?: string; conflict?: boolean; noop?: true }> {
    const resolvedOrg = await resolveGitOrganization(gitOrganization, orgLogin, repo);
    if (isNativeOrg(resolvedOrg)) throw new NativeClassroomError(NATIVE_NO_BRANCHES);
    if (isGitLab(resolvedOrg)) {
      const result = await gitlab.mergeBranch(resolvedOrg, repo, base, head, message);
      return result;
    }
    const octokit = await getOctokit(resolvedOrg);

    try {
      const response = await octokit.request('POST /repos/{owner}/{repo}/merges', {
        owner: resolvedOrg.login,
        repo,
        base,
        head,
        ...(message ? { commit_message: message } : {}),
      });

      // 204: base already contains head — nothing to merge
      if (response.status === 204) {
        return { merged: true, noop: true };
      }
      if (!response.data) {
        return { merged: true };
      }

      return { merged: true, sha: response.data.sha };
    } catch (error: unknown) {
      // 409: merge conflict — surfaced distinctly so callers can branch on it
      if (hasStatus(error, 409)) {
        return { merged: false, conflict: true };
      }
      throw error;
    }
  }

  /**
   * Compare two branches (or any two refs)
   * Thin wrapper over GET /repos/{owner}/{repo}/compare/{base}...{head}
   *
   * Returns `null` when the comparison 404s (head — or base — branch does not
   * exist), matching the getMeta/getContent idiom. Callers probing for a
   * preview branch treat `null` as "branch absent".
   *
   * Comparing a branch against itself (base === head) is a cheap way to get
   * that branch's HEAD commit sha (`base_sha`) without a separate refs call.
   *
   * @param {Object} options
   * @param {Object} [options.gitOrganization] - GitOrganization record from database
   * @param {string} [options.orgLogin] - Organization login (fallback, assumes GITHUB)
   * @param {string} options.repo - Repository name
   * @param {string} options.base - Base ref (e.g. 'main')
   * @param {string} options.head - Head ref (e.g. 'preview/pages/syllabus')
   * @returns {Promise<{ ahead_by, behind_by, base_sha, head_sha, merge_base_sha, commits } | null>}
   *   - `ahead_by` / `behind_by` — commit counts head is ahead of / behind base
   *   - `base_sha` / `head_sha` — HEAD commit shas of the two refs
   *   - `merge_base_sha` — the merge-base commit sha (for 3-way content reads)
   *   - `commits` — the commits head has that base lacks, oldest first,
   *     as `{ sha, date }` (committer date, ISO string)
   */
  static async compareBranches({
    gitOrganization,
    orgLogin,
    repo,
    base,
    head,
  }: {
    gitOrganization?: GitOrganizationRecord;
    orgLogin?: string;
    repo: string;
    base: string;
    head: string;
  }): Promise<{
    ahead_by: number;
    behind_by: number;
    base_sha: string;
    head_sha: string;
    merge_base_sha: string | null;
    commits: Array<{ sha: string; date: string | null }>;
  } | null> {
    const resolvedOrg = await resolveGitOrganization(gitOrganization, orgLogin, repo);
    // No branch exists to compare: the answer for a missing ref.
    if (isNativeOrg(resolvedOrg)) return null;
    if (isGitLab(resolvedOrg)) {
      return gitlab.compareBranches(resolvedOrg, repo, base, head);
    }
    const octokit = await getOctokit(resolvedOrg);

    try {
      const { data } = await octokit.request('GET /repos/{owner}/{repo}/compare/{basehead}', {
        owner: resolvedOrg.login,
        repo,
        basehead: `${base}...${head}`,
      });

      interface CompareCommit {
        sha: string;
        commit?: { committer?: { date?: string }; author?: { date?: string } };
      }

      return {
        ahead_by: data.ahead_by,
        behind_by: data.behind_by,
        base_sha: data.base_commit.sha,
        // The compare payload has no head_commit field: when head is ahead its
        // HEAD is the last listed commit; otherwise (identical or strictly
        // behind) head's HEAD IS the merge base.
        head_sha: data.commits?.length
          ? data.commits[data.commits.length - 1].sha
          : (data.merge_base_commit?.sha ?? data.base_commit.sha),
        merge_base_sha: data.merge_base_commit?.sha ?? null,
        commits: ((data.commits ?? []) as CompareCommit[]).map(item => ({
          sha: item.sha,
          date: item.commit?.committer?.date ?? item.commit?.author?.date ?? null,
        })),
      };
    } catch (error: unknown) {
      if (hasStatus(error, 404)) {
        return null;
      }
      throw error;
    }
  }
}
