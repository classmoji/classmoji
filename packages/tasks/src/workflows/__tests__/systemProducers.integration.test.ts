/**
 * The tasks' own system rows against a REAL Postgres (the services' rows are
 * pinned in packages/services' systemProducers.integration.test.ts): a video
 * whose optimising finished, through the live job's writes and the reaper.
 *
 * One PENDING and one DONE video: the live job's DONE write twice and its
 * FAILED write once answer 1, 0, 0, leave the states they always left, and
 * write exactly one MEDIA / UPDATE system row, under the job's task id. The
 * reaper does the same for a stuck video, under its own id.
 *
 * SAFETY: fixtures are namespaced with a fresh uuid and torn down in afterAll
 * (deleting the classroom cascades its media and audit rows). The reaper is
 * told every other stuck video has a live run, so it touches only these.
 * Skipped unless DATABASE_URL names a LOCAL, non-shared database.
 */

import { afterAll, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';

const ownTags = vi.hoisted(() => new Set<string>());

vi.mock('@trigger.dev/sdk', () => ({
  AbortTaskRunError: class extends Error {},
  task: (config: object) => config,
  schedules: { task: (config: object) => config },
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  usage: { getCurrent: vi.fn() },
  tags: { add: vi.fn(async () => {}) },
  runs: {
    // This suite's videos had a run that ended (none live); every other
    // video's run is still going.
    list: vi.fn(async ({ tag, status }: { tag: string; status?: string[] }) => ({
      data: ownTags.has(tag) && status ? [] : [{ id: 'run-1' }],
    })),
  },
}));

const DATABASE_URL = process.env.DATABASE_URL ?? '';
const isLocal = /@(localhost|127\.0\.0\.1)[:/]/.test(DATABASE_URL);
const isSharedDevDb = /\/classmoji(\?|$)/.test(DATABASE_URL);
const RUN = Boolean(DATABASE_URL) && isLocal && !isSharedDevDb;

const { default: getPrisma } = await import('@classmoji/database');
const { liveDeps, mediaVideoReaper, videoRunTag } = await import('../mediaVideo.ts');

const HOUR = 3_600_000;

describe.skipIf(!RUN)('system rows of the video job (integration)', () => {
  const suite = randomUUID().slice(0, 8);
  const prisma = getPrisma();
  const orgIds: string[] = [];

  const makeClassroom = async () => {
    const tag = `${suite}-${orgIds.length + 1}`;
    const org = await prisma.gitOrganization.create({
      data: { provider: 'GITHUB', provider_id: `sysvideo-${tag}`, login: `sysvideo-${tag}` },
    });
    orgIds.push(org.id);
    return prisma.classroom.create({
      data: {
        slug: `sysvideo-${tag}`,
        git_org_id: org.id,
        name: `Video rows ${tag}`,
        content_namespace: `sysvideo-${tag}`,
        content_repo: `content-sysvideo-${tag}`,
      },
    });
  };

  const makeVideo = (classroomId: string, processing: 'PENDING' | 'DONE', readyAt = new Date()) =>
    prisma.mediaObject.create({
      data: {
        classroom_id: classroomId,
        kind: 'VIDEO',
        filename: 'lecture.mp4',
        ext: 'mp4',
        content_type: 'video/mp4',
        size_bytes: BigInt(1000),
        status: 'READY',
        uploaded_by: `sysvideo-${suite}`,
        optimise: true,
        processing,
        ready_at: readyAt,
      },
    });

  const rowsIn = (classroomId: string) =>
    prisma.auditLog.findMany({
      where: { classroom_id: classroomId },
      orderBy: { timestamp: 'asc' },
    });

  const done = {
    rendition_key: 'rendition.mp4',
    rendition_bytes: BigInt(500),
    poster_key: null,
    duration_ms: 1000,
    width: 640,
    height: 360,
  };

  afterAll(async () => {
    await prisma.classroom.deleteMany({ where: { git_org_id: { in: orgIds } } }).catch(() => {});
    await prisma.gitOrganization.deleteMany({ where: { id: { in: orgIds } } }).catch(() => {});
  });

  it('the live job records the one write that finished a PENDING video', async () => {
    const classroom = await makeClassroom();
    const other = await makeClassroom();
    const pending = await makeVideo(classroom.id, 'PENDING');
    const alreadyDone = await makeVideo(classroom.id, 'DONE');
    const deps = liveDeps();

    expect(await deps.commitDone(pending.id, done)).toBe(1);
    // A retry, and a late duplicate's failure, match no PENDING row.
    expect(await deps.commitDone(pending.id, done)).toBe(0);
    expect(await deps.recordFailure(pending.id, 'late duplicate')).toBe(0);
    // A video that was already done is left as it was.
    expect(await deps.commitDone(alreadyDone.id, done)).toBe(0);

    const saved = await prisma.mediaObject.findUniqueOrThrow({ where: { id: pending.id } });
    expect(saved).toMatchObject({
      processing: 'DONE',
      processing_error: null,
      rendition_key: 'rendition.mp4',
    });
    const untouched = await prisma.mediaObject.findUniqueOrThrow({
      where: { id: alreadyDone.id },
    });
    expect(untouched).toMatchObject({ processing: 'DONE', rendition_key: null });

    const rows = await rowsIn(classroom.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      user_id: null,
      role: null,
      action: 'UPDATE',
      resource_type: 'MEDIA',
      resource_id: pending.id,
    });
    expect(rows[0].data).toEqual({
      actor: 'system',
      tool: 'media-video-process',
      event: 'video_processed',
      processing: 'DONE',
    });
    expect(await rowsIn(other.id)).toEqual([]);
  });

  it('the reaper records the stuck video it fails, under its own task id', async () => {
    const classroom = await makeClassroom();
    const stuck = await makeVideo(classroom.id, 'PENDING', new Date(Date.now() - 2 * HOUR));
    const finished = await makeVideo(classroom.id, 'DONE', new Date(Date.now() - 2 * HOUR));
    ownTags.add(videoRunTag(stuck.id));
    ownTags.add(videoRunTag(finished.id));
    const runReaper = () =>
      (mediaVideoReaper as unknown as { run: () => Promise<{ reaped: number }> }).run();

    expect((await runReaper()).reaped).toBe(1);
    // Run again: nothing PENDING is left of this suite's videos.
    expect((await runReaper()).reaped).toBe(0);

    const saved = await prisma.mediaObject.findUniqueOrThrow({ where: { id: stuck.id } });
    expect(saved.processing).toBe('FAILED');
    const kept = await prisma.mediaObject.findUniqueOrThrow({ where: { id: finished.id } });
    expect(kept.processing).toBe('DONE');

    const rows = await rowsIn(classroom.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      action: 'UPDATE',
      resource_type: 'MEDIA',
      resource_id: stuck.id,
    });
    expect(rows[0].data).toEqual({
      actor: 'system',
      tool: 'media-video-reaper',
      event: 'video_processed',
      processing: 'FAILED',
    });
  });
});
