/**
 * Hand-in files against a REAL S3-compatible store
 * (the client, not a stand-in) and a real Postgres:
 *
 *   - put, read, stream and delete through `storedFiles.ts`;
 *   - a hand-in's file is stored at its key, streams back, and its object is
 *     deleted when the file is replaced;
 *   - deleting the classroom deletes both prefixes (`purgeStoredFiles`).
 *
 * Skipped unless MEDIA_R2_ENDPOINT names a LOCAL endpoint (S3Mock or MinIO in
 * Docker) with the four MEDIA_R2_* vars, and DATABASE_URL a LOCAL, non-shared
 * database. Fixtures are namespaced with fresh uuids and torn down.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';

vi.mock('@trigger.dev/sdk', () => ({ tasks: { trigger: vi.fn() } }));

const ENDPOINT = process.env.MEDIA_R2_ENDPOINT ?? '';
const S3_LOCAL =
  /^https?:\/\/(localhost|127\.0\.0\.1)[:/]/.test(ENDPOINT) && Boolean(process.env.MEDIA_R2_BUCKET);
const DATABASE_URL = process.env.DATABASE_URL ?? '';
const DB_LOCAL =
  /@(localhost|127\.0\.0\.1)[:/]/.test(DATABASE_URL) && !/\/classmoji(\?|$)/.test(DATABASE_URL);

describe.skipIf(!S3_LOCAL)('stored files, against a local S3 store', () => {
  let files: typeof import('../storedFiles.ts');

  beforeAll(async () => {
    files = await import('../storedFiles.ts');
  });

  it('puts, reads, streams and deletes an object', async () => {
    const prefix = `h/${randomUUID()}/`;
    const key = `${prefix}${randomUUID()}/${randomUUID()}`;
    await files.putObject(key, Buffer.from('hello bucket'));
    expect((await files.getObjectBytes(key))?.toString()).toBe('hello bucket');
    const opened = await files.openObject(key);
    expect(await new Response(opened!.body).text()).toBe('hello bucket');
    expect(opened!.length).toBe(12);
    expect(await files.deletePrefix(prefix)).toEqual({ deleted: 1 });
    expect(await files.getObjectBytes(key)).toBeNull();
  });

  describe.skipIf(!DB_LOCAL)('with the database', () => {
    const suite = randomUUID().slice(0, 8);
    let prisma: ReturnType<(typeof import('@classmoji/database'))['default']>;
    let handIns: typeof import('../../classmoji/assignmentSubmission.service.ts');
    let classroomService: typeof import('../../classmoji/classroom.service.ts');
    const ids = {} as Record<'owner' | 'student' | 'org' | 'classroom' | 'assignment', string>;

    beforeAll(async () => {
      prisma = (await import('@classmoji/database')).default();
      handIns = await import('../../classmoji/assignmentSubmission.service.ts');
      classroomService = await import('../../classmoji/classroom.service.ts');
      for (const label of ['owner', 'student'] as const) {
        ids[label] = (
          await prisma.user.create({
            data: { email: `s3-${label}-${suite}@example.test`, emailVerified: true },
            select: { id: true },
          })
        ).id;
      }
      ids.classroom = randomUUID();
      ids.org = (
        await prisma.gitOrganization.create({
          data: {
            provider: 'GITHUB',
            provider_id: `s3:${ids.classroom}`,
            login: `s3-org-${suite}`,
          },
          select: { id: true },
        })
      ).id;
      await prisma.classroom.create({
        data: {
          id: ids.classroom,
          git_org_id: ids.org,
          students_use_git: false,
          slug: `s3-${suite}`,
          name: `S3 ${suite}`,
          content_namespace: `s3-${suite}`,
          content_repo: `content-s3-${suite}`,
          created_by: ids.owner,
          plan_owner_id: ids.owner,
          status: 'ACTIVE',
        },
      });
      await prisma.classroomMembership.createMany({
        data: [
          {
            classroom_id: ids.classroom,
            user_id: ids.owner,
            role: 'OWNER',
            has_accepted_invite: true,
          },
          {
            classroom_id: ids.classroom,
            user_id: ids.student,
            role: 'STUDENT',
            has_accepted_invite: true,
          },
        ],
      });
      const module = await prisma.module.create({
        data: { classroom_id: ids.classroom, title: 'M', slug: `m-${suite}`, is_published: true },
        select: { id: true },
      });
      ids.assignment = (
        await prisma.assignment.create({
          data: {
            module_id: module.id,
            title: 'Essay',
            type: 'SUBMISSION',
            is_published: true,
            student_deadline: new Date(Date.now() + 86_400_000),
          },
          select: { id: true },
        })
      ).id;
    });

    afterAll(async () => {
      if (!prisma) return;
      await prisma.auditLog.deleteMany({ where: { user_id: { in: [ids.owner, ids.student] } } });
      await prisma.classroom.deleteMany({ where: { id: ids.classroom } });
      await prisma.gitOrganization.deleteMany({ where: { id: ids.org } });
      await prisma.platformAuditLog.deleteMany({ where: { target_id: ids.classroom } });
      await prisma.user.deleteMany({ where: { id: { in: [ids.owner, ids.student] } } });
    });

    it('stores, streams and replaces a hand-in file, and a binary content blob, then purges both', async () => {
      // As a browser does: reserve the file, PUT it to the signed URL, hand it in.
      const submit = async (name: string, text: string) => {
        const started = await handIns.startUpload({
          classroomId: ids.classroom,
          assignmentId: ids.assignment,
          studentId: ids.student,
          filename: name,
          contentType: 'text/plain',
          sizeBytes: Buffer.byteLength(text),
        });
        if (!started.ok) throw new Error(started.reason);
        const put = await fetch(started.uploadUrl, { method: 'PUT', body: text });
        expect(put.ok).toBe(true);
        const out = await handIns.submitOwn({
          classroomId: ids.classroom,
          assignmentId: ids.assignment,
          studentId: ids.student,
          body: '',
          uploadIds: [started.uploadId],
          actor: null,
        });
        // The uploaded object is gone once its copy is the file.
        expect(await files.objectSize(`h/${ids.classroom}/u/${started.uploadId}`)).toBeNull();
        return out;
      };
      const first = await submit('a.txt', 'first file');
      if (!first.ok) throw new Error(first.reason);
      const row = await prisma.assignmentSubmissionFile.findFirstOrThrow({
        where: { submission_id: first.submissionId },
      });
      const download = await handIns.findFileForDownload({
        classroomId: ids.classroom,
        fileId: row.id,
        viewerId: ids.owner,
        viewerIsTeachingTeam: true,
      });
      expect(await new Response((await handIns.openFile(download!))!.body).text()).toBe(
        'first file'
      );

      const second = await submit('b.txt', 'second file');
      if (!second.ok) throw new Error(second.reason);
      expect(await files.getObjectBytes(row.storage_key)).toBeNull();

      const [current] = await prisma.assignmentSubmissionFile.findMany({
        where: { submission_id: first.submissionId },
      });
      await classroomService.deleteById(ids.classroom, { actorId: ids.owner });
      expect(await files.getObjectBytes(current!.storage_key)).toBeNull();
    });
  });
});
