/**
 * An import that copies pages or decks brings the source's whole media
 * library, the files nothing references included, against a REAL Postgres
 * with only the S3 (R2) client replaced by a recorder:
 *
 *   - the create request seeds a `media` phase sized to the source's library
 *     (READY files only), and none when no pages or decks are selected;
 *   - after the content phase copied the file its content references, the
 *     media phase copies every other READY file ONCE and reuses that one;
 *     UPLOADING, STAGING and deleted rows (an agent upload committed to the
 *     repository among them) never arrive; an agent upload placed in media
 *     does, like any library file;
 *   - classroom X vs classroom Y: a file of another classroom (owner B's) never
 *     arrives, nothing is read from it, and nothing is written outside the
 *     target, in the database or in storage;
 *   - owner A vs owner B at the import's own gate: B cannot import from A's
 *     class, whatever it asks for;
 *   - a retry copies only what is missing: a run that stopped part way, and a
 *     run with no recorded pairs at all, find every copy already made;
 *   - a file the target's quota refuses is skipped with one warning, and the
 *     rest arrive;
 *   - no audit row is written for the copies.
 *
 * The phases run here as the task runs them, from the job row
 * (`copyMediaLibrary` in packages/tasks, unit-tested there).
 *
 * Every file is a DOCUMENT or an IMAGE, so `onMediaReady` (which queues the
 * video job only for an optimisable VIDEO) does nothing.
 *
 * SAFETY: fixtures are namespaced with a fresh uuid and torn down in afterAll
 * (deleting the git organization cascades the classrooms, their media rows
 * and jobs). Skipped unless DATABASE_URL names a LOCAL, non-shared database,
 * like the other integration tests here.
 */

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';

/** Every storage call, in order. */
const sent: { name: string; input: Record<string, unknown> }[] = [];
/** Runs inside a storage call, before it answers (to change the database mid-pass). */
let duringSend: ((name: string, input: Record<string, unknown>) => Promise<void>) | null = null;

function command(name: string) {
  return class {
    readonly __name = name;
    constructor(public input: Record<string, unknown>) {}
  };
}

vi.mock('@aws-sdk/client-s3', () => ({
  S3Client: class {
    async send(cmd: { __name: string; input: Record<string, unknown> }) {
      sent.push({ name: cmd.__name, input: cmd.input });
      await duringSend?.(cmd.__name, cmd.input);
      return {};
    }
  },
  CopyObjectCommand: command('CopyObject'),
  DeleteObjectCommand: command('DeleteObject'),
  DeleteObjectsCommand: command('DeleteObjects'),
  HeadObjectCommand: command('HeadObject'),
  ListObjectsV2Command: command('ListObjectsV2'),
}));

// The background hand-off: accepted, never run (the test runs the phases).
vi.mock('@trigger.dev/sdk', () => ({
  tasks: { trigger: vi.fn(async () => ({ id: 'run_integration' })) },
}));
// The create request's Github pre-flight: the fixture org's token mints.
vi.mock('../../git/index.ts', async importOriginal => ({
  ...(await importOriginal<typeof import('../../git/index.ts')>()),
  getGitProvider: () => ({ getAccessToken: async () => 'token' }),
}));

import getPrisma from '@classmoji/database';
import {
  isMediaLibraryWarning,
  withCounts,
  withIdMaps,
  withMediaLibraryWarnings,
  type ImportIdMaps,
  type ImportProgress,
} from '../importProgress.ts';

/** The task's cap on a job's warnings (`MAX_WARNINGS` in classroomImport.ts). */
const MAX_WARNINGS = 50;

const DATABASE_URL = process.env.DATABASE_URL ?? '';
const isLocal = /@(localhost|127\.0\.0\.1)[:/]/.test(DATABASE_URL);
const isSharedDevDb = /\/classmoji(\?|$)/.test(DATABASE_URL);
const RUN = Boolean(DATABASE_URL) && isLocal && !isSharedDevDb;

describe.skipIf(!RUN)('an import copies the media library, unused files included', () => {
  const suite = randomUUID().slice(0, 8);
  const prisma = getPrisma();
  const userIds: string[] = [];
  let orgId: string;
  let serial = 0;

  let classroomImport: typeof import('../classroomImport.service.ts');
  let contentImport: typeof import('../contentImport.service.ts');
  let quota: typeof import('../../media/mediaQuota.ts');

  let ownerA: string;
  let ownerB: string;
  /** A's source class S; A's targets X (with a content phase) and Z (quota). */
  let S: string;
  let X: string;
  let Z: string;
  /** B's own class Y (a file of its own), and B's target W. */
  let Y: string;
  let W: string;

  /** Source files, by name. */
  const file: Record<string, string> = {};

  const makeUser = async (label: string) => {
    const user = await prisma.user.create({
      data: { email: `medialib-${label}-${++serial}-${suite}@example.test` },
      select: { id: true },
    });
    userIds.push(user.id);
    return user.id;
  };

  const makeClassroom = async (label: string, owner: string, { delivers = true } = {}) => {
    const row = await prisma.classroom.create({
      data: {
        slug: `medialib-${label}-${suite}`,
        git_org_id: orgId,
        name: `Media library ${label} ${suite}`,
        content_namespace: `medialib-${label}-${suite}`,
        content_repo: `content-medialib-${label}-${suite}`,
        content_delivery_enabled: delivers,
      },
      select: { id: true },
    });
    await prisma.classroomMembership.create({
      data: { classroom_id: row.id, user_id: owner, role: 'OWNER', has_accepted_invite: true },
    });
    await prisma.classroomSettings.create({ data: { classroom_id: row.id } });
    return row.id;
  };

  const makeFile = async (
    classroomId: string,
    name: string,
    {
      status = 'READY',
      size = 100,
      kind = 'DOCUMENT',
      extra = {},
    }: {
      status?: 'READY' | 'UPLOADING' | 'STAGING' | 'DELETED';
      size?: number;
      kind?: 'DOCUMENT' | 'IMAGE';
      extra?: Record<string, unknown>;
    } = {}
  ) => {
    const ext = kind === 'IMAGE' ? 'png' : 'pdf';
    const { id } = await prisma.mediaObject.create({
      data: {
        classroom_id: classroomId,
        kind,
        filename: `${name}-${suite}.${ext}`,
        ext,
        content_type: kind === 'IMAGE' ? 'image/png' : 'application/pdf',
        size_bytes: BigInt(size),
        status,
        uploaded_by: ownerA,
        allow_download: true,
        ...(status === 'READY' ? { ready_at: new Date() } : {}),
        ...(status === 'DELETED' ? { deleted_at: new Date() } : {}),
        ...extra,
      },
      select: { id: true },
    });
    return id;
  };

  const importInto = async (
    classroomId: string,
    owner: string,
    sourceClassroomId: string,
    content: Record<string, boolean> = { pages: true, slides: true }
  ) => {
    const prepared = await classroomImport.prepare(owner, {
      sourceClassroomId,
      repositories: [],
      config: {},
      content,
    });
    if ('error' in prepared) return prepared;
    return classroomImport.run({
      state: prepared.state,
      classroom: { id: classroomId, slug: `c-${classroomId.slice(0, 6)}` },
      gitOrgLogin: `ml-${suite}`,
      target: { provider: 'GITHUB', organizationId: null },
      actor: { userId: owner, role: 'OWNER', tool: 'web:classroom.import' },
    });
  };

  const jobOf = async (classroomId: string) => {
    const job = await prisma.importJob.findUniqueOrThrow({ where: { classroom_id: classroomId } });
    return {
      ...job,
      progress: job.progress as unknown as ImportProgress,
      warnings: job.warnings as unknown as string[],
    };
  };
  /** As the task's writer saves: appended warnings capped, the media phase's replaced. */
  const saveProgress = async (
    classroomId: string,
    {
      maps,
      counts,
      warnings = [],
      library,
    }: { maps?: ImportIdMaps; counts?: object; warnings?: string[]; library?: string[] }
  ) => {
    const job = await jobOf(classroomId);
    let progress = job.progress;
    if (maps) progress = withIdMaps(progress, maps);
    if (counts) progress = withCounts(progress, counts);
    let list = [...job.warnings, ...warnings].slice(0, MAX_WARNINGS);
    if (library) list = withMediaLibraryWarnings(list, library, MAX_WARNINGS);
    await prisma.importJob.update({
      where: { id: job.id },
      data: { progress: progress as unknown as object, warnings: list as unknown as object },
    });
  };
  const libraryWarningsOf = async (classroomId: string) =>
    (await jobOf(classroomId)).warnings.filter(isMediaLibraryWarning);

  /** The session a phase opens, from the job row, exactly as the task opens it. */
  const sessionFor = async (
    classroomId: string,
    { knownCopies }: { knownCopies?: Record<string, string> } = {}
  ) => {
    const job = await jobOf(classroomId);
    const pairs: Record<string, string> = {};
    const warnings: string[] = [];
    const media = contentImport.openImportMediaCopy({
      sourceClassroomId: job.source_classroom_id,
      targetClassroomId: job.classroom_id,
      importedBy: job.requested_by,
      warn: detail => warnings.push(`media: ${detail}`),
      knownCopies: knownCopies ?? job.progress.id_maps?.media ?? {},
      onCopied: (sourceId, copyId) => (pairs[sourceId] = copyId),
      copyIdSeed: job.id,
    });
    return { media, pairs, warnings };
  };

  /** The content phase, as far as media cares: the text it copies references `REF`. */
  const runContentPhase = async (classroomId: string) => {
    const { media, pairs, warnings } = await sessionFor(classroomId);
    await media.prepare([`![diagram](media://${file.REF})`]);
    await saveProgress(classroomId, { maps: { media: pairs }, warnings });
    return { pairs, warnings };
  };

  /** What the `import-media` child does (`copyMediaLibrary`), from the job row. */
  const runMediaPhase = async (
    classroomId: string,
    options: { knownCopies?: Record<string, string>; stopAfter?: number } = {}
  ) => {
    const { media, pairs, warnings } = await sessionFor(classroomId, options);
    const copiesBefore = sent.filter(call => call.name === 'CopyObject').length;
    const ticks: { done: number; total: number }[] = [];
    const result = await media.copyLibrary({
      shouldStop: () =>
        options.stopAfter !== undefined &&
        sent.filter(call => call.name === 'CopyObject').length - copiesBefore >= options.stopAfter,
      onProgress: tick => ticks.push(tick),
    });
    await saveProgress(classroomId, {
      maps: { media: pairs },
      counts: { media_files: result.inPlace },
      warnings,
      library: result.warnings,
    });
    // The pass itself warns nothing file by file: only its summaries.
    expect(warnings).toEqual([]);
    return { result, pairs, ticks };
  };

  const copiesFrom = (sourceMediaId: string) =>
    sent.filter(
      call => call.name === 'CopyObject' && String(call.input.CopySource).includes(sourceMediaId)
    );
  const readyIn = (classroomId: string) =>
    prisma.mediaObject.findMany({
      where: { classroom_id: classroomId, status: 'READY' },
      select: { id: true, filename: true, uploaded_by: true, size_bytes: true },
    });
  const rowsIn = (classroomId: string) =>
    prisma.mediaObject.findMany({
      where: { classroom_id: classroomId },
      select: { id: true, status: true, filename: true },
      orderBy: { id: 'asc' },
    });

  let refusedForB: Awaited<ReturnType<typeof importInto>>;
  let sourceRowsBefore: Awaited<ReturnType<typeof rowsIn>>;
  let yRowsBefore: Awaited<ReturnType<typeof rowsIn>>;

  beforeAll(async () => {
    vi.stubEnv('TRIGGER_SECRET_KEY', 'tr_dev_integration');
    vi.stubEnv('TRIGGER_ACCESS_TOKEN', '');
    vi.stubEnv('MEDIA_R2_ACCOUNT_ID', 'acct');
    vi.stubEnv('MEDIA_R2_ACCESS_KEY_ID', 'key');
    vi.stubEnv('MEDIA_R2_SECRET_ACCESS_KEY', 'secret');
    vi.stubEnv('MEDIA_R2_BUCKET', 'classmoji-media-test');
    vi.stubEnv('CONTENT_SIGNING_SECRET', 'integration-signing-secret');
    vi.stubEnv('CONTENT_DELIVERY_ORIGIN', 'https://cdn.example-product.test');
    classroomImport = await import('../classroomImport.service.ts');
    contentImport = await import('../contentImport.service.ts');
    quota = await import('../../media/mediaQuota.ts');
    (await import('../../media/r2Client.ts')).resetR2Client();

    const org = await prisma.gitOrganization.create({
      data: {
        provider: 'GITHUB',
        provider_id: `medialib-${suite}`,
        login: `ml-${suite}`,
        github_installation_id: `inst-${suite}`,
      },
    });
    orgId = org.id;
    ownerA = await makeUser('a');
    ownerB = await makeUser('b');
    S = await makeClassroom('s', ownerA);
    X = await makeClassroom('x', ownerA);
    Z = await makeClassroom('z', ownerA);
    Y = await makeClassroom('y', ownerB);
    W = await makeClassroom('w', ownerB);

    // The source's library: one file its content references, two nothing
    // references, and an agent upload placed in media. Then the rows that are
    // not library files: an upload still arriving, an agent upload still
    // staged, a deleted file, and an agent upload committed to the repository
    // (tombstoned as it was committed).
    file.REF = await makeFile(S, 'referenced', { kind: 'IMAGE' });
    file.U1 = await makeFile(S, 'unused-big', { size: 5000 });
    file.U2 = await makeFile(S, 'unused-small');
    file.PLACED = await makeFile(S, 'agent-placed', {
      extra: { destination: 'media', stage_target_type: 'page', stage_target_id: 'p' },
    });
    await prisma.mediaObject.update({
      where: { id: file.PLACED },
      data: { placed_ref: `media://${file.PLACED}` },
    });
    file.UPLOADING = await makeFile(S, 'still-uploading', { status: 'UPLOADING' });
    file.STAGING = await makeFile(S, 'still-staged', {
      status: 'STAGING',
      extra: { destination: 'media', stage_target_type: 'page', stage_target_id: 'p' },
    });
    file.DELETED = await makeFile(S, 'deleted', { status: 'DELETED' });
    file.REPO = await makeFile(S, 'committed-to-repo', {
      status: 'DELETED',
      extra: { destination: 'repo', placed_ref: 'pages/x/assets/a.pdf' },
    });
    // B's own class's file: never A's to copy.
    file.OTHER = await makeFile(Y, 'other-class');

    sourceRowsBefore = await rowsIn(S);
    yRowsBefore = await rowsIn(Y);

    // B, who holds no role in S, at the import's own gate.
    refusedForB = await importInto(W, ownerB, S);
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    if (orgId) await prisma.gitOrganization.delete({ where: { id: orgId } }).catch(() => {});
    await prisma.user.deleteMany({ where: { id: { in: userIds } } }).catch(() => {});
  });

  it('owner B cannot import from owner A’s class: refused, no job', async () => {
    expect(refusedForB).toEqual({
      error: 'You must own or teach the source classroom to import from it',
    });
    expect(await prisma.importJob.count({ where: { classroom_id: W } })).toBe(0);
  });

  it('the create request seeds a media phase sized to the READY library', async () => {
    const result = await importInto(X, ownerA, S);
    expect(result).not.toHaveProperty('error');
    const job = await jobOf(X);
    // REF, U1, U2 and PLACED: nothing still arriving, nothing deleted.
    expect(job.progress.phases.media).toEqual({ status: 'pending', done: 0, total: 4 });
  });

  it('the content phase copies the referenced file; the media phase copies the rest once', async () => {
    const content = await runContentPhase(X);
    expect(Object.keys(content.pairs)).toEqual([file.REF]);
    expect(copiesFrom(file.REF)).toHaveLength(1);

    const { result, ticks } = await runMediaPhase(X);
    expect(result).toEqual({ total: 4, inPlace: 4, stopped: false, warnings: [] });
    // The chip counts the referenced file (already in place) from the start.
    expect(ticks[0]).toEqual({ done: 1, total: 4 });
    expect(ticks[ticks.length - 1]).toEqual({ done: 4, total: 4 });

    // REF was not copied a second time; each other library file once.
    expect(copiesFrom(file.REF)).toHaveLength(1);
    for (const name of ['U1', 'U2', 'PLACED']) expect(copiesFrom(file[name])).toHaveLength(1);
    // Nothing else of the source's ever reached storage.
    for (const name of ['UPLOADING', 'STAGING', 'DELETED', 'REPO', 'OTHER']) {
      expect(copiesFrom(file[name])).toHaveLength(0);
    }

    const ready = await readyIn(X);
    expect(ready.map(row => row.filename).sort()).toEqual(
      [
        `agent-placed-${suite}.pdf`,
        `referenced-${suite}.png`,
        `unused-big-${suite}.pdf`,
        `unused-small-${suite}.pdf`,
      ].sort()
    );
    // Recorded as the importer's, under new ids.
    for (const row of ready) {
      expect(row.uploaded_by).toBe(ownerA);
      expect(Object.values(file)).not.toContain(row.id);
    }
    // Every row in X is READY: no reservation left behind.
    expect((await rowsIn(X)).every(row => row.status === 'READY')).toBe(true);

    const job = await jobOf(X);
    expect(Object.keys(job.progress.id_maps?.media ?? {}).sort()).toEqual(
      [file.REF, file.U1, file.U2, file.PLACED].sort()
    );
    expect(job.progress.counts?.media_files).toBe(4);
  });

  it('classroom X vs Y: nothing is read from or written to any other classroom', async () => {
    // Every copy reads the source's keys and writes X's keys.
    const copies = sent.filter(call => call.name === 'CopyObject');
    expect(copies.length).toBeGreaterThan(0);
    for (const call of copies) {
      expect(String(call.input.CopySource)).toContain(`/${S}/`);
      expect(String(call.input.Key)).toContain(`/${X}/`);
    }
    // The source's and B's rows are exactly as they were.
    expect(await rowsIn(S)).toEqual(sourceRowsBefore);
    expect(await rowsIn(Y)).toEqual(yRowsBefore);
    expect((await readyIn(X)).map(row => row.filename)).not.toContain(`other-class-${suite}.pdf`);
    expect(await prisma.mediaObject.count({ where: { classroom_id: W } })).toBe(0);
  });

  it('a retry copies nothing already in place, even with no recorded pairs', async () => {
    const before = sent.filter(call => call.name === 'CopyObject').length;
    const { result } = await runMediaPhase(X, { knownCopies: {} });
    expect(result).toEqual({ total: 4, inPlace: 4, stopped: false, warnings: [] });
    expect(sent.filter(call => call.name === 'CopyObject').length).toBe(before);
    expect(await readyIn(X)).toHaveLength(4);
  });

  it('a retry copies again a file whose copy was READY and is now deleted', async () => {
    const job = await jobOf(X);
    const deletedCopy = job.progress.id_maps!.media![file.U2];
    // The copy (READY, under its derived id) is tombstoned in the new class.
    await prisma.mediaObject.update({
      where: { id: deletedCopy },
      data: { status: 'DELETED', deleted_at: new Date() },
    });
    const before = sent.filter(call => call.name === 'CopyObject').length;

    const { result } = await runMediaPhase(X);
    expect(result).toEqual({ total: 4, inPlace: 4, stopped: false, warnings: [] });
    const made = sent.filter(call => call.name === 'CopyObject').slice(before);
    expect(made).toHaveLength(1);
    expect(String(made[0].input.CopySource)).toContain(file.U2);
    expect(String(made[0].input.Key)).not.toContain(deletedCopy);
    const ready = await readyIn(X);
    expect(ready).toHaveLength(4);
    expect(ready.map(row => row.filename)).toContain(`unused-small-${suite}.pdf`);
  });

  it('a content commit that failed discards its copies; the library pass brings the file back', async () => {
    const D = await makeClassroom('d', ownerA);
    expect(await importInto(D, ownerA, S)).not.toHaveProperty('error');
    // The content phase copies the referenced file and records the pair as it
    // lands; then its commit fails and it discards the copies it made, as
    // `cloneContentRepo` does.
    const { media, pairs } = await sessionFor(D);
    await media.prepare([`![diagram](media://${file.REF})`]);
    expect(Object.keys(pairs)).toEqual([file.REF]);
    await saveProgress(D, { maps: { media: pairs } });
    await media.discard();
    const discarded = await prisma.mediaObject.findUniqueOrThrow({
      where: { id: pairs[file.REF] },
    });
    // What `deleteMedia` leaves: tombstoned, `ready_at` kept.
    expect(discarded.status).toBe('DELETED');
    expect(discarded.ready_at).not.toBeNull();

    const { result, ticks } = await runMediaPhase(D);
    expect(result).toEqual({ total: 4, inPlace: 4, stopped: false, warnings: [] });
    expect(ticks[ticks.length - 1]).toEqual({ done: 4, total: 4 });
    const ready = await readyIn(D);
    expect(ready.map(row => row.filename)).toContain(`referenced-${suite}.png`);
    expect(ready.map(row => row.id)).not.toContain(pairs[file.REF]);
    expect((await jobOf(D)).progress.counts?.media_files).toBe(4);
  });

  it('a retry copies again a file whose copy never got as far as READY', async () => {
    // An earlier attempt's reservation that was tombstoned on its way to READY.
    const P = await makeClassroom('p', ownerA);
    expect(await importInto(P, ownerA, S)).not.toHaveProperty('error');
    const job = await jobOf(P);
    const derived = (await import('../../media/mediaImportCopy.ts')).importCopyId(job.id, file.U2);
    await prisma.mediaObject.create({
      data: {
        id: derived,
        classroom_id: P,
        kind: 'DOCUMENT',
        filename: `unused-small-${suite}.pdf`,
        ext: 'pdf',
        content_type: 'application/pdf',
        size_bytes: BigInt(100),
        status: 'DELETED',
        deleted_at: new Date(),
        uploaded_by: ownerA,
      },
    });
    const { result } = await runMediaPhase(P);
    expect(result).toMatchObject({ total: 4, inPlace: 4 });
    const u2Copies = copiesFrom(file.U2).filter(call => String(call.input.Key).includes(P));
    expect(u2Copies).toHaveLength(1);
    expect(String(u2Copies[0].input.Key)).not.toContain(derived);
  });

  it('a stopped run counts every file in place, the ones the content copied included', async () => {
    const C = await makeClassroom('c', ownerA);
    expect(await importInto(C, ownerA, S)).not.toHaveProperty('error');
    await runContentPhase(C);
    const { result } = await runMediaPhase(C, { stopAfter: 1 });
    expect(result).toMatchObject({ stopped: true, inPlace: 2, total: 4 });
    // The next run finishes it.
    const { result: next } = await runMediaPhase(C);
    expect(next).toMatchObject({ stopped: false, inPlace: 4, total: 4 });
  });

  it('a run that stops part way is continued by the next one', async () => {
    // Z: pages selected, no content phase (its content references no media):
    // the media phase alone brings the whole library, the referenced file too.
    expect(await importInto(Z, ownerA, S)).not.toHaveProperty('error');
    const first = await runMediaPhase(Z, { stopAfter: 1 });
    expect(first.result.stopped).toBe(true);
    expect(first.result.inPlace).toBe(1);
    expect(await readyIn(Z)).toHaveLength(1);

    // The pair a stopped run recorded may be lost; the derived id still finds it.
    const before = sent.filter(call => call.name === 'CopyObject').length;
    const second = await runMediaPhase(Z, { knownCopies: {} });
    expect(second.result).toEqual({ total: 4, inPlace: 4, stopped: false, warnings: [] });
    expect(sent.filter(call => call.name === 'CopyObject').length - before).toBe(3);
    expect(await readyIn(Z)).toHaveLength(4);
  });

  it('a file the quota refuses is skipped with one warning; the rest arrive', async () => {
    // Q: a target A owns, almost full — room for the small files, not U1.
    const Q = await makeClassroom('q', ownerA);
    await makeFile(Q, 'already-here', {
      size: quota.PRO_QUOTA_BYTES - 1000,
    });
    expect(await importInto(Q, ownerA, S)).not.toHaveProperty('error');

    const { result, ticks } = await runMediaPhase(Q);
    expect(result).toMatchObject({ total: 4, inPlace: 3, stopped: false });
    expect(ticks[ticks.length - 1]).toEqual({ done: 3, total: 4 });
    expect(await libraryWarningsOf(Q)).toEqual([
      `media library: document "unused-big-${suite}.pdf" not copied: the destination ` +
        "class's media storage is full (contact hello@classmoji.io to upgrade)",
    ]);
    expect(copiesFrom(file.U1).filter(call => String(call.input.Key).includes(Q))).toHaveLength(0);
    // The refused file left no reservation behind.
    expect((await rowsIn(Q)).filter(row => row.status !== 'READY')).toEqual([]);
    expect((await readyIn(Q)).map(row => row.filename).sort()).toEqual(
      [
        `already-here-${suite}.pdf`,
        `agent-placed-${suite}.pdf`,
        `referenced-${suite}.png`,
        `unused-small-${suite}.pdf`,
      ].sort()
    );
    expect((await jobOf(Q)).progress.counts?.media_files).toBe(3);
  });

  it('a destination that cannot serve media: nothing is copied, one warning names the files', async () => {
    const R = await makeClassroom('r', ownerA, { delivers: false });
    expect(await importInto(R, ownerA, S)).not.toHaveProperty('error');
    const before = sent.length;

    const { result, ticks } = await runMediaPhase(R);
    expect(result).toMatchObject({ total: 4, inPlace: 0, stopped: false });
    // Nothing in place: the chip says so, whatever the pass dealt with.
    expect(ticks.every(tick => tick.done === 0)).toBe(true);
    expect(sent.length).toBe(before);
    const warnings = await libraryWarningsOf(R);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/^media library: 4 files \(/);
    expect(warnings[0]).toContain(
      'the destination class cannot serve media (content delivery is not available for it)'
    );
    expect(await prisma.mediaObject.count({ where: { classroom_id: R } })).toBe(0);
    expect((await jobOf(R)).progress.counts?.media_files).toBe(0);
  });

  it('a library longer than one read: every file in it arrives once; one that leaves it does not', async () => {
    const big = await makeClassroom('big', ownerA);
    const count = 205;
    await prisma.mediaObject.createMany({
      data: Array.from({ length: count }, (_, i) => ({
        classroom_id: big,
        kind: 'DOCUMENT' as const,
        filename: `bulk-${i}-${suite}.pdf`,
        ext: 'pdf',
        content_type: 'application/pdf',
        size_bytes: BigInt(10),
        status: 'READY' as const,
        uploaded_by: ownerA,
        allow_download: true,
        ready_at: new Date(),
      })),
    });
    const ids = (
      await prisma.mediaObject.findMany({
        where: { classroom_id: big },
        select: { id: true },
        orderBy: { id: 'asc' },
      })
    ).map(row => row.id);
    const T = await makeClassroom('bigt', ownerA);
    expect(await importInto(T, ownerA, big)).not.toHaveProperty('error');
    expect((await jobOf(T)).progress.phases.media?.total).toBe(count);

    // While the first file copies, two files leave the source's library: the
    // last of the first read (read, not yet reserved) and one of the second
    // read (not read yet). Neither is copied, and the second read still starts
    // after the first one's last row.
    const lastOfFirstPage = ids[199];
    const inSecondPage = ids[202];
    duringSend = async (name, input) => {
      if (name === 'CopyObject' && String(input.CopySource).includes(ids[0])) {
        await prisma.mediaObject.updateMany({
          where: { id: { in: [lastOfFirstPage, inSecondPage] } },
          data: { status: 'DELETED', deleted_at: new Date() },
        });
      }
    };
    try {
      const { result } = await runMediaPhase(T);
      expect(result).toEqual({
        total: count - 2,
        inPlace: count - 2,
        stopped: false,
        warnings: [],
      });
    } finally {
      duringSend = null;
    }
    for (const id of ids) {
      const expected = id === lastOfFirstPage || id === inSecondPage ? 0 : 1;
      expect(copiesFrom(id)).toHaveLength(expected);
    }
    expect(await prisma.mediaObject.count({ where: { classroom_id: T, status: 'READY' } })).toBe(
      count - 2
    );
    // Nothing left reserved in the target for the files that left.
    expect(
      await prisma.mediaObject.count({ where: { classroom_id: T, NOT: { status: 'READY' } } })
    ).toBe(0);
  });

  it('warnings: one per reason after the content already skipped files, and after every retry', async () => {
    // F: a target with room for nothing; one file fails to copy outright.
    const F = await makeClassroom('f', ownerA);
    await makeFile(F, 'already-full', { size: quota.PRO_QUOTA_BYTES });
    expect(await importInto(F, ownerA, S)).not.toHaveProperty('error');
    const content = await runContentPhase(F);
    // The content phase skipped the file its pages use, in its own words.
    expect(content.warnings).toEqual([
      `media: Skipped image "referenced-${suite}.png": the destination class's media storage ` +
        'is full (contact hello@classmoji.io to upgrade)',
    ]);
    // Room for one small file at a time: each small file then fails in
    // storage (its reservation released, so the room stays), and the big one
    // is refused by the quota. Two reasons, whatever order the files come in.
    await prisma.mediaObject.updateMany({
      where: { classroom_id: F, filename: `already-full-${suite}.pdf` },
      data: { size_bytes: BigInt(quota.PRO_QUOTA_BYTES - 100) },
    });
    const small = [file.REF, file.U2, file.PLACED];
    duringSend = async (name, input) => {
      if (name === 'CopyObject' && small.some(id => String(input.CopySource).includes(id))) {
        throw new Error('storage refused the copy');
      }
    };
    try {
      for (let attempt = 0; attempt < 3; attempt += 1) {
        const { result } = await runMediaPhase(F);
        expect(result).toMatchObject({ total: 4, inPlace: 0 });
        const library = await libraryWarningsOf(F);
        expect(library).toHaveLength(2);
        expect(library[0]).toMatch(
          /^media library: 3 files \(.*\) not copied: storage refused the copy$/
        );
        expect(library[1]).toBe(
          `media library: document "unused-big-${suite}.pdf" not copied: the destination ` +
            "class's media storage is full (contact hello@classmoji.io to upgrade)"
        );
      }
    } finally {
      duringSend = null;
    }
    // The content phase's own warning is still there, once.
    const all = (await jobOf(F)).warnings;
    expect(all.filter(line => line.startsWith('media: '))).toHaveLength(1);
    expect(all).toHaveLength(3);
  });

  it('60 files that fail to copy: one summary, and a later phase still has room to warn', async () => {
    const many = await makeClassroom('many', ownerA);
    await prisma.mediaObject.createMany({
      data: Array.from({ length: 60 }, (_, i) => ({
        classroom_id: many,
        kind: 'DOCUMENT' as const,
        filename: `broken-${i}-${suite}.pdf`,
        ext: 'pdf',
        content_type: 'application/pdf',
        size_bytes: BigInt(10),
        status: 'READY' as const,
        uploaded_by: ownerA,
        allow_download: true,
        ready_at: new Date(),
      })),
    });
    const G = await makeClassroom('g', ownerA);
    expect(await importInto(G, ownerA, many)).not.toHaveProperty('error');
    // Earlier phases already warned 40 times.
    await saveProgress(G, { warnings: Array.from({ length: 40 }, (_, i) => `content: w${i}`) });
    duringSend = async (name, input) => {
      if (name === 'CopyObject' && String(input.CopySource).includes(`/${many}/`)) {
        throw new Error('storage refused the copy');
      }
    };
    try {
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const { result } = await runMediaPhase(G);
        expect(result).toMatchObject({ total: 60, inPlace: 0 });
      }
    } finally {
      duringSend = null;
    }
    const library = await libraryWarningsOf(G);
    expect(library).toHaveLength(1);
    expect(library[0]).toMatch(/^media library: 60 files \(document "broken-/);
    expect(library[0]).toContain('and 55 more) not copied: storage refused the copy');
    // A later phase's warning lands.
    await saveProgress(G, { warnings: ['modules: a later phase warned'] });
    const all = (await jobOf(G)).warnings;
    expect(all).toHaveLength(42);
    expect(all[all.length - 1]).toBe('modules: a later phase warned');
  });

  it('the quota sum in SQL is the one `usedBytesFor` adds up, row for row', async () => {
    const { usedBytesInDatabase, usedBytesFor } = await import('../../media/mediaLookup.ts');
    const U = await makeClassroom('u', ownerA);
    await makeFile(U, 'plain', { size: 1000 });
    await makeFile(U, 'dropped-original', {
      size: 9000,
      extra: { original_deleted_at: new Date(), rendition_bytes: BigInt(300) },
    });
    await makeFile(U, 'reserved-now', { status: 'UPLOADING', size: 50 });
    await makeFile(U, 'staged-now', { status: 'STAGING', size: 70 });
    await makeFile(U, 'reserved-stale', {
      status: 'UPLOADING',
      size: 5000,
      extra: { created_at: new Date(Date.now() - 2 * 24 * 60 * 60 * 1000) },
    });
    await makeFile(U, 'deleted', { status: 'DELETED', size: 7000 });
    await makeFile(Y, 'elsewhere', { size: 123456 });
    const inSql = await prisma.$transaction(tx => usedBytesInDatabase(tx, U));
    expect(inSql).toBe(await usedBytesFor(U));
    expect(inSql).toBe(1000 + 300 + 50 + 70);
  });

  it('the quota sum reads the 24-hour cutoff in UTC, whatever the session time zone', async () => {
    const { usedBytesInDatabase, usedBytesFor } = await import('../../media/mediaLookup.ts');
    const { RESERVATION_WINDOW_MS } = await import('../../media/mediaQuota.ts');
    const V = await makeClassroom('v', ownerA);
    const halfHour = 30 * 60 * 1000;
    await makeFile(V, 'just-inside', {
      status: 'UPLOADING',
      size: 11,
      extra: { created_at: new Date(Date.now() - RESERVATION_WINDOW_MS + halfHour) },
    });
    await makeFile(V, 'just-outside', {
      status: 'UPLOADING',
      size: 2200,
      extra: { created_at: new Date(Date.now() - RESERVATION_WINDOW_MS - halfHour) },
    });
    // UTC+14: a cutoff read in the session's zone would move 14 hours and
    // leave the row just inside out (or, the other way, let the stale one in).
    const [zone, inSql] = await prisma.$transaction(async tx => {
      await tx.$executeRaw`SET LOCAL TIME ZONE 'Pacific/Kiritimati'`;
      const [{ TimeZone }] = (await tx.$queryRaw`SHOW TIME ZONE`) as { TimeZone: string }[];
      return [TimeZone, await usedBytesInDatabase(tx, V)] as const;
    });
    expect(zone).toBe('Pacific/Kiritimati');
    expect(inSql).toBe(11);
    expect(inSql).toBe(await usedBytesFor(V));
  });

  it('no pages or decks selected: no media phase, and the library stays where it is', async () => {
    const M = await makeClassroom('m', ownerA);
    expect(await importInto(M, ownerA, S, { modules: true })).not.toHaveProperty('error');
    const job = await jobOf(M);
    expect(job.progress.phases.media).toEqual({ status: 'skipped', done: 0, total: 0 });
    expect(await prisma.mediaObject.count({ where: { classroom_id: M } })).toBe(0);
  });

  it('a source with no library: the phase is skipped', async () => {
    const empty = await makeClassroom('empty', ownerA);
    const N = await makeClassroom('n', ownerA);
    expect(await importInto(N, ownerA, empty)).not.toHaveProperty('error');
    expect((await jobOf(N)).progress.phases.media?.status).toBe('skipped');
  });

  it('the copies write no audit row', async () => {
    const rows = await prisma.auditLog.count({
      where: { classroom_id: { in: [X, Z] }, resource_type: 'MEDIA' },
    });
    expect(rows).toBe(0);
  });
});
