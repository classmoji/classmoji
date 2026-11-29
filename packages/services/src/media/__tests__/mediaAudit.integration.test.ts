/**
 * The media service's audit rows against a REAL Postgres, with only the S3
 * (R2) client replaced by a recorder:
 *
 *   - two `completeUpload` calls for one UPLOADING row at the same moment,
 *     both past their first read and both assembling the object: the row ends
 *     READY and exactly one MEDIA / CREATE row is written, for the call whose
 *     READY write landed;
 *   - two `deleteMedia` calls at once: exactly one MEDIA / DELETE row;
 *   - an `abortUpload` of a staged agent upload: one MEDIA / DELETE row with
 *     `aborted: true`; of a browser upload: none;
 *   - `actor: null`: the change is made, no row.
 *
 * The rows go in the classroom of the file, never another one.
 *
 * Every file here is a DOCUMENT, so `onMediaReady` (which queues the video
 * job only for an optimisable VIDEO) does nothing and Trigger is not needed.
 *
 * SAFETY: fixtures are namespaced with a fresh uuid and torn down in afterAll
 * (deleting the git organization cascades the classrooms, their media rows
 * and audit rows). Skipped unless DATABASE_URL names a LOCAL, non-shared
 * database, like the other integration tests here.
 */

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';

const sent: string[] = [];
/** Resolves once two CompleteMultipartUpload calls are in flight. */
let completeGate: { arrived: number; release: () => void; open: Promise<void> } | null = null;

function command(name: string) {
  return class {
    readonly __name = name;
    constructor(public input: Record<string, unknown>) {}
  };
}

vi.mock('@aws-sdk/client-s3', () => ({
  S3Client: class {
    async send(cmd: { __name: string; input: Record<string, unknown> }) {
      sent.push(cmd.__name);
      if (cmd.__name === 'CompleteMultipartUpload' && completeGate) {
        // Hold each complete until both have reached R2, so neither call can
        // answer from the other's READY row before assembling.
        completeGate.arrived += 1;
        if (completeGate.arrived >= 2) completeGate.release();
        await completeGate.open;
      }
      if (cmd.__name === 'HeadObject') return { ContentLength: SIZE };
      if (cmd.__name === 'ListObjectsV2') return { Contents: [] };
      return {};
    }
  },
  AbortMultipartUploadCommand: command('AbortMultipartUpload'),
  CompleteMultipartUploadCommand: command('CompleteMultipartUpload'),
  CreateMultipartUploadCommand: command('CreateMultipartUpload'),
  DeleteObjectCommand: command('DeleteObject'),
  DeleteObjectsCommand: command('DeleteObjects'),
  HeadObjectCommand: command('HeadObject'),
  ListObjectsV2Command: command('ListObjectsV2'),
  PutObjectCommand: command('PutObject'),
  UploadPartCommand: command('UploadPart'),
}));

const SIZE = 2048;

const { default: getPrisma } = await import('@classmoji/database');
const media = await import('../media.service.ts');
type AuditActor = import('../../classmoji/audit.service.ts').AuditActor;

const DATABASE_URL = process.env.DATABASE_URL ?? '';
const isLocal = /@(localhost|127\.0\.0\.1)[:/]/.test(DATABASE_URL);
const isSharedDevDb = /\/classmoji(\?|$)/.test(DATABASE_URL);
const RUN = Boolean(DATABASE_URL) && isLocal && !isSharedDevDb;

describe.skipIf(!RUN)('media service audit rows (integration)', () => {
  const suite = randomUUID().slice(0, 8);
  const prisma = getPrisma();
  const userIds: string[] = [];
  const envKeys = [
    'MEDIA_R2_ACCOUNT_ID',
    'MEDIA_R2_ACCESS_KEY_ID',
    'MEDIA_R2_SECRET_ACCESS_KEY',
    'MEDIA_R2_BUCKET',
  ] as const;
  const savedEnv: Record<string, string | undefined> = {};
  let orgId: string;
  let X: { id: string };
  let Y: { id: string };
  let teacherId: string;

  const makeClassroom = async (label: string) =>
    prisma.classroom.create({
      data: {
        slug: `mediaaudit-${label}-${suite}`,
        git_org_id: orgId,
        name: `Media audit ${label} ${suite}`,
        content_namespace: `mediaaudit-${label}-${suite}`,
        content_repo: `content-mediaaudit-${label}-${suite}`,
      },
      select: { id: true },
    });

  const makeRow = (
    classroomId: string,
    status: 'UPLOADING' | 'READY' | 'STAGING',
    extra: Record<string, unknown> = {}
  ) =>
    prisma.mediaObject.create({
      data: {
        classroom_id: classroomId,
        kind: 'DOCUMENT',
        filename: `notes-${suite}.pdf`,
        ext: 'pdf',
        content_type: 'application/pdf',
        size_bytes: BigInt(SIZE),
        status,
        upload_id: status === 'READY' ? null : `up-${randomUUID()}`,
        uploaded_by: teacherId,
        allow_download: true,
        ...(status === 'READY' ? { ready_at: new Date() } : {}),
        ...extra,
      },
      select: { id: true },
    });

  const actor = (tool: string): AuditActor => ({
    userId: teacherId,
    role: 'TEACHER',
    tool,
    impersonatedBy: null,
  });

  const mediaRows = (classroomId: string, mediaId: string) =>
    prisma.auditLog.findMany({
      where: { classroom_id: classroomId, resource_type: 'MEDIA', resource_id: mediaId },
      select: { user_id: true, role: true, action: true, data: true },
    });

  beforeAll(async () => {
    for (const key of envKeys) savedEnv[key] = process.env[key];
    process.env.MEDIA_R2_ACCOUNT_ID = 'acct';
    process.env.MEDIA_R2_ACCESS_KEY_ID = 'key';
    process.env.MEDIA_R2_SECRET_ACCESS_KEY = 'secret';
    process.env.MEDIA_R2_BUCKET = 'classmoji-media-test';

    const org = await prisma.gitOrganization.create({
      data: {
        provider: 'GITHUB',
        provider_id: `mediaaudit-${suite}`,
        login: `ma-${suite}`,
        github_installation_id: `inst-${suite}`,
      },
    });
    orgId = org.id;
    X = await makeClassroom('x');
    Y = await makeClassroom('y');
    const teacher = await prisma.user.create({
      data: { email: `mediaaudit-teacher-${suite}@example.test` },
      select: { id: true },
    });
    teacherId = teacher.id;
    userIds.push(teacherId);
    await prisma.classroomMembership.create({
      data: { classroom_id: X.id, user_id: teacherId, role: 'TEACHER', has_accepted_invite: true },
    });
  });

  afterAll(async () => {
    for (const key of envKeys) {
      if (savedEnv[key] === undefined) delete process.env[key];
      else process.env[key] = savedEnv[key];
    }
    if (orgId) await prisma.gitOrganization.delete({ where: { id: orgId } }).catch(() => {});
    await prisma.user.deleteMany({ where: { id: { in: userIds } } }).catch(() => {});
  });

  it('two completes of one upload at once: READY, and exactly one MEDIA / CREATE', async () => {
    const { id } = await makeRow(X.id, 'UPLOADING');
    let release!: () => void;
    const open = new Promise<void>(resolve => (release = resolve));
    completeGate = { arrived: 0, release, open };
    sent.length = 0;

    const call = () =>
      media.completeUpload({
        classroom: X,
        mediaId: id,
        parts: [{ partNumber: 1, etag: '"a"' }],
        actor: actor('web:media.upload'),
      });
    const results = await Promise.all([call(), call()]);
    completeGate = null;

    // Both reached R2 (neither answered early from a READY row) and both
    // answered with the finished file.
    expect(sent.filter(name => name === 'CompleteMultipartUpload')).toHaveLength(2);
    for (const result of results) {
      expect(result).toMatchObject({ mediaId: id, ref: `media://${id}`, sizeBytes: SIZE });
    }
    expect(results.map(r => r.audit.written).sort()).toEqual([0, 1]);

    const row = await prisma.mediaObject.findUnique({ where: { id }, select: { status: true } });
    expect(row?.status).toBe('READY');
    expect(await mediaRows(X.id, id)).toEqual([
      {
        user_id: teacherId,
        role: 'TEACHER',
        action: 'CREATE',
        data: {
          filename: `notes-${suite}.pdf`,
          size: SIZE,
          ref: `media://${id}`,
          tool: 'web:media.upload',
        },
      },
    ]);
  });

  it('two deletes of one file at once: exactly one MEDIA / DELETE', async () => {
    const { id } = await makeRow(X.id, 'READY');
    const call = () =>
      media.deleteMedia({
        classroom: X,
        mediaId: id,
        userId: teacherId,
        actor: actor('pages:media.delete'),
      });
    const results = await Promise.all([call(), call()]);

    expect(results.map(r => r.audit.written).sort()).toEqual([0, 1]);
    const row = await prisma.mediaObject.findUnique({ where: { id }, select: { status: true } });
    expect(row?.status).toBe('DELETED');
    expect(await mediaRows(X.id, id)).toEqual([
      {
        user_id: teacherId,
        role: 'TEACHER',
        action: 'DELETE',
        data: { filename: `notes-${suite}.pdf`, size: SIZE, tool: 'pages:media.delete' },
      },
    ]);

    // A later repeat finds the file deleted and writes none.
    const again = await call();
    expect(again.audit).toEqual({ written: 0, missed: 0 });
    expect(await mediaRows(X.id, id)).toHaveLength(1);
  });

  it('an abort records the cancel of a staged agent upload, never of a browser upload', async () => {
    const staged = await makeRow(X.id, 'STAGING', { destination: 'media', upload_id: null });
    const staging = await media.abortUpload({
      classroom: X,
      mediaId: staged.id,
      userId: teacherId,
      actor: actor('slides:media.abort'),
    });
    expect(staging).toMatchObject({ aborted: true, audit: { written: 1, missed: 0 } });
    expect(await mediaRows(X.id, staged.id)).toEqual([
      {
        user_id: teacherId,
        role: 'TEACHER',
        action: 'DELETE',
        data: {
          filename: `notes-${suite}.pdf`,
          size: SIZE,
          aborted: true,
          tool: 'slides:media.abort',
        },
      },
    ]);

    const browser = await makeRow(X.id, 'UPLOADING');
    const uploading = await media.abortUpload({
      classroom: X,
      mediaId: browser.id,
      userId: teacherId,
      actor: actor('web:media.abort'),
    });
    expect(uploading).toMatchObject({ aborted: true, audit: { written: 0, missed: 0 } });
    expect(await mediaRows(X.id, browser.id)).toEqual([]);
  });

  it('actor null: the change is made and no row is written', async () => {
    const upload = await makeRow(X.id, 'UPLOADING');
    const done = await media.completeUpload({
      classroom: X,
      mediaId: upload.id,
      parts: [{ partNumber: 1, etag: '"a"' }],
      actor: null,
    });
    expect(done.audit).toEqual({ written: 0, missed: 0 });
    const ready = await prisma.mediaObject.findUnique({
      where: { id: upload.id },
      select: { status: true },
    });
    expect(ready?.status).toBe('READY');

    const deleted = await media.deleteMedia({ classroom: X, mediaId: upload.id, actor: null });
    expect(deleted.audit).toEqual({ written: 0, missed: 0 });
    expect(await mediaRows(X.id, upload.id)).toEqual([]);
  });

  it("classroom Y cannot complete or delete classroom X's file, and gets no row", async () => {
    const { id } = await makeRow(X.id, 'READY');
    await expect(
      media.deleteMedia({ classroom: Y, mediaId: id, actor: actor('web:media.delete') })
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    const row = await prisma.mediaObject.findUnique({ where: { id }, select: { status: true } });
    expect(row?.status).toBe('READY');
    expect(
      await prisma.auditLog.count({ where: { classroom_id: Y.id, resource_type: 'MEDIA' } })
    ).toBe(0);
    expect(await mediaRows(X.id, id)).toEqual([]);
  });
});
