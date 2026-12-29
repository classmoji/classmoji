/**
 * Hand-ins (`assignmentSubmission`, SUBMISSION assignments) against a REAL
 * Postgres:
 *
 *   - a student hands in text and files, hands in again (files kept and
 *     removed), late work is taken and its hours counted, and each hand-in
 *     writes one ASSIGNMENT_SUBMISSION row with lengths and counts only;
 *   - refused: a draft or unreleased assignment, another classroom's
 *     assignment, a pending or non-student member, an empty hand-in, a graded
 *     one (frozen);
 *   - staff grade on the classroom's scale (an emoji off it is refused),
 *     nobody grades their own hand-in, feedback is bounded and recorded by
 *     length; another classroom's hand-in is not found;
 *   - the student sees grade and feedback only once grades are released;
 *   - a file downloads for its student and the teaching team only, never for
 *     another student or from another classroom;
 *   - the grade item: the graded emoji less the late penalty, a counted zero
 *     past the deadline, and only released ones with `releasedOnly`;
 *   - a staff member also enrolled never reads their own unreleased hand-in
 *     grade through the gradebook's reads (`viewerId`);
 *   - a staff write names the page's assignment; a file of a student no longer
 *     on the roster does not download for staff; the classroom's hand-in
 *     files are capped; stored file names are made safe;
 *   - the bytes go to the media bucket (an in-memory stand-in for the S3 half,
 *     `storedFiles.ts`) at `h/{classroom}/{submission}/{file}`, the row keeping
 *     the key; a replaced file's object is deleted, a failed hand-in deletes
 *     the objects it put (only those no committed row names), deleting the
 *     assignment deletes its objects;
 *     with no bucket a file is refused (`storage_not_configured`) and text is
 *     still taken. `storedFiles.s3.integration.test.ts` runs the real client.
 *
 * SAFETY: fixtures are namespaced with a fresh uuid and torn down in afterAll.
 * Skipped unless DATABASE_URL names a LOCAL, non-shared database.
 */

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import {
  HANDIN_FILE_MAX_BYTES,
  HANDIN_PENDING_UPLOADS_MAX,
  HANDIN_SUBMISSION_MAX_BYTES,
} from '@classmoji/utils';

vi.mock('@trigger.dev/sdk', () => ({ tasks: { trigger: vi.fn() } }));

// The bucket: an in-memory stand-in for the S3 half. A signed URL is
// `mock://{key}` (the test puts the bytes there, as a browser would). A file
// whose text is `boom` fails its copy, to exercise a failed hand-in.
const bucket = vi.hoisted(() => new Map<string, Buffer>());
vi.mock('../../media/storedFiles.ts', () => ({
  signPutUrl: async (key: string) => `mock://${key}`,
  objectSize: async (key: string) => bucket.get(key)?.length ?? null,
  copyObject: async (from: string, to: string) => {
    const bytes = bucket.get(from);
    if (!bytes) throw new Error('no such object');
    if (bytes.toString() === 'boom') throw new Error('upload failed');
    bucket.set(to, Buffer.from(bytes));
  },
  getObjectBytes: async (key: string) => bucket.get(key) ?? null,
  openObject: async (key: string) => {
    const bytes = bucket.get(key);
    return bytes
      ? { body: new Blob([new Uint8Array(bytes)]).stream(), length: bytes.length }
      : null;
  },
  deleteObjectsQuietly: async (keys: string[]) => {
    for (const key of keys) bucket.delete(key);
    return 0;
  },
}));
vi.mock('../../git/index.ts', async importOriginal => ({
  ...(await importOriginal<typeof import('../../git/index.ts')>()),
  getGitProvider: () => {
    throw new Error('hand-ins must not ask for a git provider');
  },
}));

const DATABASE_URL = process.env.DATABASE_URL ?? '';
const isLocal = /@(localhost|127\.0\.0\.1)[:/]/.test(DATABASE_URL);
const isSharedDevDb = /\/classmoji(\?|$)/.test(DATABASE_URL);
const RUN = Boolean(DATABASE_URL) && isLocal && !isSharedDevDb;

const HOUR = 3_600_000;

describe.skipIf(!RUN)('hand-ins, against the database', () => {
  const suite = randomUUID().slice(0, 8);
  const userIds: string[] = [];
  const orgIds: string[] = [];
  let prisma: ReturnType<(typeof import('@classmoji/database'))['default']>;
  let svc: typeof import('../assignmentSubmission.service.ts');

  // Classroom X: owner, teacher (also enrolled as a student), students A and B,
  // a pending student. Classroom Y: its own owner and student C.
  const ids = {} as Record<
    | 'owner'
    | 'teacher'
    | 'a'
    | 'b'
    | 'pending'
    | 'ownerY'
    | 'c'
    | 'x'
    | 'y'
    | 'handin'
    | 'past'
    | 'draft'
    | 'later'
    | 'handinY',
    string
  >;

  const actor = (userId: string, role: 'OWNER' | 'TEACHER' | 'ASSISTANT' | 'STUDENT') => ({
    userId,
    role,
    tool: 'test:handins',
  });

  const makeUser = async (label: string) => {
    const { id } = await prisma.user.create({
      data: {
        email: `handin-${label}-${suite}@example.test`,
        name: `Handin ${label}`,
      },
      select: { id: true },
    });
    userIds.push(id);
    return id;
  };

  const makeClassroom = async (label: string, ownerId: string) => {
    const org = await prisma.gitOrganization.create({
      data: {
        provider: 'GITHUB',
        provider_id: `handins:${label}-${suite}`,
        login: `${label}-${suite}`,
      },
      select: { id: true },
    });
    orgIds.push(org.id);
    const classroom = await prisma.classroom.create({
      data: {
        name: `Handins ${label} ${suite}`,
        slug: `handins-${label}-${suite}`,
        git_org_id: org.id,
        students_use_git: false,
        created_by: ownerId,
        status: 'ACTIVE',
        content_namespace: `handins-${label}-${suite}`,
        content_repo: `content-${label}-${suite}`,
      },
      select: { id: true },
    });
    await prisma.emojiMapping.createMany({
      data: [
        { classroom_id: classroom.id, emoji: 'star', grade: 100 },
        { classroom_id: classroom.id, emoji: 'thumbsup', grade: 80 },
      ],
    });
    await prisma.classroomSettings.create({
      data: { classroom_id: classroom.id, late_penalty_points_per_hour: 2 },
    });
    return classroom.id;
  };

  const member = (classroomId: string, userId: string, role: string, accepted = true) =>
    prisma.classroomMembership.create({
      data: {
        classroom_id: classroomId,
        user_id: userId,
        role: role as 'STUDENT',
        has_accepted_invite: accepted,
      },
    });

  const makeAssignment = async (
    classroomId: string,
    title: string,
    data: {
      is_published?: boolean;
      release_at?: Date | null;
      student_deadline?: Date | null;
    }
  ) => {
    const mod = await prisma.module.create({
      data: {
        classroom_id: classroomId,
        title: `M ${title}`,
        is_published: true,
      },
      select: { id: true },
    });
    const a = await prisma.assignment.create({
      data: {
        module_id: mod.id,
        type: 'SUBMISSION',
        title,
        weight: 10,
        is_published: data.is_published ?? true,
        release_at: data.release_at ?? null,
        student_deadline: data.student_deadline ?? null,
      },
      select: { id: true },
    });
    return a.id;
  };

  /** Start an upload as the student and put its bytes in the bucket, as a browser does. */
  const upload = async (
    classroomId: string,
    assignmentId: string,
    studentId: string,
    name: string,
    text = 'hello'
  ) => {
    const started = await svc.startUpload({
      classroomId,
      assignmentId,
      studentId,
      filename: name,
      contentType: 'text/plain',
      sizeBytes: Buffer.byteLength(text),
    });
    if (!started.ok) throw new Error(started.reason);
    bucket.set(started.uploadUrl.replace('mock://', ''), Buffer.from(text));
    return started.uploadId;
  };

  const stubBucketEnv = () => {
    vi.stubEnv('MEDIA_R2_ACCOUNT_ID', 'test');
    vi.stubEnv('MEDIA_R2_ACCESS_KEY_ID', 'test');
    vi.stubEnv('MEDIA_R2_SECRET_ACCESS_KEY', 'test');
    vi.stubEnv('MEDIA_R2_BUCKET', 'test-bucket');
  };

  beforeAll(async () => {
    stubBucketEnv();
    prisma = (await import('@classmoji/database')).default();
    svc = await import('../assignmentSubmission.service.ts');

    ids.owner = await makeUser('owner');
    ids.teacher = await makeUser('teacher');
    ids.a = await makeUser('a');
    ids.b = await makeUser('b');
    ids.pending = await makeUser('pending');
    ids.ownerY = await makeUser('ownerY');
    ids.c = await makeUser('c');

    ids.x = await makeClassroom('x', ids.owner);
    ids.y = await makeClassroom('y', ids.ownerY);
    await member(ids.x, ids.owner, 'OWNER');
    await member(ids.x, ids.teacher, 'TEACHER');
    await member(ids.x, ids.teacher, 'STUDENT');
    await member(ids.x, ids.a, 'STUDENT');
    await member(ids.x, ids.b, 'STUDENT');
    await member(ids.x, ids.pending, 'STUDENT', false);
    await member(ids.y, ids.ownerY, 'OWNER');
    await member(ids.y, ids.c, 'STUDENT');

    const now = Date.now();
    ids.handin = await makeAssignment(ids.x, 'Essay', {
      student_deadline: new Date(now + 7 * 24 * HOUR),
    });
    ids.past = await makeAssignment(ids.x, 'Lab report', {
      student_deadline: new Date(now - 5 * HOUR),
    });
    ids.draft = await makeAssignment(ids.x, 'Draft', { is_published: false });
    ids.later = await makeAssignment(ids.x, 'Later', {
      release_at: new Date(now + 24 * HOUR),
    });
    ids.handinY = await makeAssignment(ids.y, 'Essay Y', {});
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    if (!userIds.length) return;
    await prisma.auditLog.deleteMany({
      where: {
        OR: [{ user_id: { in: userIds } }, { classroom_id: { in: [ids.x, ids.y] } }],
      },
    });
    await prisma.classroom.deleteMany({
      where: { id: { in: [ids.x, ids.y].filter(Boolean) } },
    });
    await prisma.gitOrganization.deleteMany({ where: { id: { in: orgIds } } });
    await prisma.user.deleteMany({ where: { id: { in: userIds } } });
  });

  it('hands in text and files, and records lengths and counts only', async () => {
    const out = await svc.submitOwn({
      classroomId: ids.x,
      assignmentId: ids.handin,
      studentId: ids.a,
      body: 'My essay\r\n',
      uploadIds: [
        await upload(ids.x, ids.handin, ids.a, '../../etc/notes.txt'),
        await upload(ids.x, ids.handin, ids.a, 'draft "v2".md'),
      ],
      actor: actor(ids.a, 'STUDENT'),
    });
    expect(out).toMatchObject({ ok: true, created: true, lateHours: 0 });
    if (!out.ok) return;

    const row = await prisma.assignmentSubmission.findUniqueOrThrow({
      where: { id: out.submissionId },
      include: { files: { orderBy: { created_at: 'asc' } } },
    });
    expect(row).toMatchObject({
      body: 'My essay',
      submit_count: 1,
      student_id: ids.a,
    });
    // The base name, as the download rule keeps it (quotes are escaped in the header).
    expect(row.files.map(f => f.filename).sort()).toEqual(['draft "v2".md', 'notes.txt']);

    const audit = await prisma.auditLog.findFirst({
      where: { resource_id: out.submissionId, action: 'CREATE' },
    });
    expect(audit?.data).toMatchObject({
      tool: 'test:handins',
      event: 'handed_in',
      assignment_id: ids.handin,
      body_length: 8,
      file_count: 2,
      files_added: 2,
    });
    expect(JSON.stringify(audit?.data)).not.toContain('essay');
    expect(JSON.stringify(audit?.data)).not.toContain('notes');
  });

  it('hands in again, keeping only the files named (another hand-in’s ids are ignored)', async () => {
    const first = await svc.findOwn({
      classroomId: ids.x,
      assignmentId: ids.handin,
      studentId: ids.a,
    });
    const keepId = first!.submission!.files.find(f => f.filename === 'notes.txt')!.id;

    // B's file id, smuggled into A's keep list, is not B's to lose or A's to gain.
    const b = await svc.submitOwn({
      classroomId: ids.x,
      assignmentId: ids.handin,
      studentId: ids.b,
      body: '',
      uploadIds: [await upload(ids.x, ids.handin, ids.b, 'b.txt')],
      actor: actor(ids.b, 'STUDENT'),
    });
    if (!b.ok) throw new Error(b.reason);
    const bFile = await prisma.assignmentSubmissionFile.findFirstOrThrow({
      where: { submission_id: b.submissionId },
    });

    const again = await svc.submitOwn({
      classroomId: ids.x,
      assignmentId: ids.handin,
      studentId: ids.a,
      body: 'Second take',
      keepFileIds: [keepId, bFile.id],
      uploadIds: [await upload(ids.x, ids.handin, ids.a, 'extra.txt')],
      actor: actor(ids.a, 'STUDENT'),
    });
    expect(again).toMatchObject({ ok: true, created: false });
    const own = await svc.findOwn({
      classroomId: ids.x,
      assignmentId: ids.handin,
      studentId: ids.a,
    });
    expect(own!.submission!.body).toBe('Second take');
    expect(own!.submission!.files.map(f => f.filename).sort()).toEqual(['extra.txt', 'notes.txt']);
    expect(own!.submission!.submitCount).toBe(2);
    expect(await prisma.assignmentSubmissionFile.count({ where: { id: bFile.id } })).toBe(1);
  });

  it('keeps two files of one name, each with its time, the newest first for the grader', async () => {
    const essay = await makeAssignment(ids.x, 'Same name', {});
    const submit = async (text: string, keepFileIds: string[]) => {
      const out = await svc.submitOwn({
        classroomId: ids.x,
        assignmentId: essay,
        studentId: ids.a,
        body: '',
        keepFileIds,
        uploadIds: [await upload(ids.x, essay, ids.a, 'essay.txt', text)],
        actor: actor(ids.a, 'STUDENT'),
      });
      if (!out.ok) throw new Error(out.reason);
      return out.submissionId;
    };
    const own = async () =>
      (await svc.findOwn({ classroomId: ids.x, assignmentId: essay, studentId: ids.a }))!
        .submission!.files;

    const submissionId = await submit('one', []);
    const [older] = await own();
    // Clearly older than the next one, whatever the clock's resolution.
    await prisma.assignmentSubmissionFile.update({
      where: { id: older!.id },
      data: { created_at: new Date(Date.now() - HOUR) },
    });
    await submit('second', [older!.id]);

    const files = await own();
    expect(files.map(f => f.filename)).toEqual(['essay.txt', 'essay.txt']);
    const newer = files.find(f => f.id !== older!.id)!;
    expect(newer.createdAt.getTime()).toBeGreaterThan(
      files.find(f => f.id === older!.id)!.createdAt.getTime()
    );
    const graded = await svc.findForStaff({
      classroomId: ids.x,
      submissionId,
      viewerId: ids.owner,
    });
    expect(graded!.files.map(f => f.id)).toEqual([newer.id, older!.id]);
    expect(graded!.files[0]!.sizeBytes).toBe('second'.length);
  });

  it('refuses what is not open, another classroom’s assignment, and who may not hand in', async () => {
    const base = { body: 'x', actor: actor(ids.a, 'STUDENT' as const) };
    const tryFor = (classroomId: string, assignmentId: string, studentId: string) =>
      svc.submitOwn({ ...base, classroomId, assignmentId, studentId });

    expect(await tryFor(ids.x, ids.draft, ids.a)).toMatchObject({
      ok: false,
      reason: 'not_found',
    });
    expect(await tryFor(ids.x, ids.later, ids.a)).toMatchObject({
      ok: false,
      reason: 'not_found',
    });
    // Classroom X naming Y's assignment, and Y's student naming X's.
    expect(await tryFor(ids.x, ids.handinY, ids.a)).toMatchObject({
      ok: false,
      reason: 'not_found',
    });
    expect(await tryFor(ids.x, ids.handin, ids.c)).toMatchObject({
      ok: false,
      reason: 'not_student',
    });
    expect(await tryFor(ids.x, ids.handin, ids.pending)).toMatchObject({
      ok: false,
      reason: 'not_student',
    });
    expect(await tryFor(ids.x, ids.handin, ids.owner)).toMatchObject({
      ok: false,
      reason: 'not_student',
    });
    expect(
      await svc.submitOwn({
        ...base,
        body: '   ',
        classroomId: ids.x,
        assignmentId: ids.handin,
        studentId: ids.b,
        keepFileIds: [],
      })
    ).toMatchObject({ ok: false, reason: 'empty' });
    // No refusal wrote a row or a hand-in.
    expect(
      await prisma.assignmentSubmission.count({
        where: { assignment_id: { in: [ids.draft, ids.later, ids.handinY] } },
      })
    ).toBe(0);
  });

  it('takes late work and counts its hours', async () => {
    const out = await svc.submitOwn({
      classroomId: ids.x,
      assignmentId: ids.past,
      studentId: ids.a,
      body: 'late',
      actor: actor(ids.a, 'STUDENT'),
    });
    expect(out).toMatchObject({ ok: true, lateHours: 5 });
  });

  it('grades on the scale only, never one’s own, and never across classrooms', async () => {
    const list = await svc.listForStaff({
      classroomId: ids.x,
      assignmentId: ids.handin,
      viewerId: ids.owner,
    });
    const aRow = list!.rows.find(r => r.student.id === ids.a)!;
    const sid = aRow.submission!.id;
    // The roster lists accepted students only, never Y's.
    expect(list!.rows.map(r => r.student.id)).not.toContain(ids.c);
    expect(list!.rows.map(r => r.student.id)).not.toContain(ids.owner);

    expect(
      await svc.setGrade({
        classroomId: ids.x,
        submissionId: sid,
        graderId: ids.owner,
        emoji: 'rocket',
        actor: actor(ids.owner, 'OWNER'),
      })
    ).toMatchObject({ ok: false, reason: 'not_on_scale' });
    expect(
      await svc.setGrade({
        classroomId: ids.y,
        submissionId: sid,
        graderId: ids.ownerY,
        emoji: 'star',
        actor: actor(ids.ownerY, 'OWNER'),
      })
    ).toMatchObject({ ok: false, reason: 'not_found' });
    expect(
      await svc.setGrade({
        classroomId: ids.x,
        submissionId: sid,
        graderId: ids.owner,
        emoji: 'thumbsup',
        actor: actor(ids.owner, 'OWNER'),
      })
    ).toMatchObject({ ok: true, changed: true });

    // The teacher's own hand-in, as a student of the class.
    const own = await svc.submitOwn({
      classroomId: ids.x,
      assignmentId: ids.handin,
      studentId: ids.teacher,
      body: 'mine',
      actor: actor(ids.teacher, 'STUDENT'),
    });
    if (!own.ok) throw new Error(own.reason);
    expect(
      await svc.setGrade({
        classroomId: ids.x,
        submissionId: own.submissionId,
        graderId: ids.teacher,
        emoji: 'star',
        actor: actor(ids.teacher, 'TEACHER'),
      })
    ).toMatchObject({ ok: false, reason: 'self' });
    expect(
      await svc.setFeedback({
        classroomId: ids.x,
        submissionId: own.submissionId,
        authorId: ids.teacher,
        text: 'great',
        actor: actor(ids.teacher, 'TEACHER'),
      })
    ).toMatchObject({ ok: false, reason: 'self' });
    // Their own row is withheld from them on the staff list while unreleased.
    const teacherView = await svc.listForStaff({
      classroomId: ids.x,
      assignmentId: ids.handin,
      viewerId: ids.teacher,
    });
    expect(teacherView!.rows.find(r => r.student.id === ids.teacher)!.isOwn).toBe(true);

    const audit = await prisma.auditLog.findFirst({
      where: { resource_id: sid, action: 'UPDATE', user_id: ids.owner },
    });
    expect(audit?.data).toMatchObject({
      field: 'grade',
      emoji: 'thumbsup',
      student_id: ids.a,
    });
  });

  it('freezes a graded hand-in against handing in again', async () => {
    expect(
      await svc.submitOwn({
        classroomId: ids.x,
        assignmentId: ids.handin,
        studentId: ids.a,
        body: 'third',
        actor: actor(ids.a, 'STUDENT'),
      })
    ).toMatchObject({ ok: false, reason: 'graded' });
  });

  it('records feedback by length and shows grade and feedback only once released', async () => {
    const before = await svc.findOwn({
      classroomId: ids.x,
      assignmentId: ids.handin,
      studentId: ids.a,
    });
    const sid = before!.submission!.id;
    const fb = await svc.setFeedback({
      classroomId: ids.x,
      submissionId: sid,
      authorId: ids.owner,
      text: 'Nice structure',
      actor: actor(ids.owner, 'OWNER'),
    });
    expect(fb).toMatchObject({ ok: true });
    const row = await prisma.auditLog.findFirst({
      where: {
        resource_id: sid,
        user_id: ids.owner,
        data: { path: ['field'], equals: 'feedback' },
      },
    });
    expect(row?.data).toMatchObject({ length: 14 });
    expect(JSON.stringify(row?.data)).not.toContain('Nice');

    const hidden = await svc.findOwn({
      classroomId: ids.x,
      assignmentId: ids.handin,
      studentId: ids.a,
    });
    expect(hidden!.submission!.gradeEmoji).toBeNull();
    expect(hidden!.submission!.feedback).toBeNull();
    // Frozen (no more hand-ins), without saying it is graded before release.
    expect(hidden!.submission!.frozen).toBe(true);
    expect(hidden!.submission).not.toHaveProperty('graded');
    // Nor do their coursework rows: neither the grade nor when it was given.
    const state = async (grades_released: boolean, grades_released_at: Date | null = null) =>
      (
        await svc.ownStatesForStudent({
          classroomId: ids.x,
          studentId: ids.a,
          assignments: [
            { id: ids.handin, student_deadline: null, grades_released, grades_released_at },
          ],
        })
      ).get(ids.handin);
    expect(await state(false)).toMatchObject({ gradeEmoji: null, gradeShownAt: null });
    expect(await state(true)).toMatchObject({
      gradeEmoji: 'thumbsup',
      gradeShownAt: expect.any(Date),
    });
    // The date it shows from: its release when that came after the grading,
    // the grading when that came later or no release date is stored.
    const { graded_at } = await prisma.assignmentSubmission.findUniqueOrThrow({
      where: { id: sid },
    });
    const later = new Date(graded_at!.getTime() + 30 * 86_400_000);
    const earlier = new Date(graded_at!.getTime() - 30 * 86_400_000);
    expect((await state(true, later))!.gradeShownAt).toEqual(later);
    expect((await state(true, earlier))!.gradeShownAt).toEqual(graded_at);
    expect((await state(true))!.gradeShownAt).toEqual(graded_at);
    expect((await state(false, later))!.gradeShownAt).toBeNull();

    // Graded a month before the release: the coursework read dates it by the release.
    await prisma.assignmentSubmission.update({ where: { id: sid }, data: { graded_at: earlier } });
    const { setGradesReleased } = await import('../assignment.service.ts');
    const { listPublishedAssignments } = await import('../studentCoursework.service.ts');
    await setGradesReleased({
      assignmentId: ids.handin,
      classroomId: ids.x,
      released: true,
      actor: null,
    });
    const own = await svc.ownStatesForStudent({
      classroomId: ids.x,
      studentId: ids.a,
      assignments: await listPublishedAssignments(ids.x),
    });
    const released = await prisma.assignment.findUniqueOrThrow({ where: { id: ids.handin } });
    expect(released.grades_released_at!.getTime()).toBeGreaterThan(earlier.getTime());
    expect(own.get(ids.handin)!.gradeShownAt).toEqual(released.grades_released_at);
    const shown = await svc.findOwn({
      classroomId: ids.x,
      assignmentId: ids.handin,
      studentId: ids.a,
    });
    expect(shown!.submission!.gradeEmoji).toBe('thumbsup');
    expect(shown!.submission!.feedback?.text).toBe('Nice structure');
    // B never reads A's hand-in through their own.
    const bOwn = await svc.findOwn({
      classroomId: ids.x,
      assignmentId: ids.handin,
      studentId: ids.b,
    });
    expect(bOwn!.submission!.body).toBe('');
    expect(bOwn!.submission!.feedback).toBeNull();
  });

  it('downloads a file for its student and the teaching team only', async () => {
    const own = await svc.findOwn({
      classroomId: ids.x,
      assignmentId: ids.handin,
      studentId: ids.a,
    });
    const fileId = own!.submission!.files[0].id;
    const get = (classroomId: string, viewerId: string, viewerIsTeachingTeam: boolean) =>
      svc.findFileForDownload({
        classroomId,
        fileId,
        viewerId,
        viewerIsTeachingTeam,
      });

    expect(await get(ids.x, ids.a, false)).toMatchObject({
      isOwn: true,
      studentId: ids.a,
    });
    expect(await get(ids.x, ids.owner, true)).toMatchObject({ isOwn: false });
    expect(await get(ids.x, ids.b, false)).toBeNull();
    // Classroom Y's staff, naming X's file under Y.
    expect(await get(ids.y, ids.ownerY, true)).toBeNull();
  });

  it('downloads nothing for staff once the student has left the roster', async () => {
    const out = await svc.submitOwn({
      classroomId: ids.y,
      assignmentId: ids.handinY,
      studentId: ids.c,
      body: '',
      uploadIds: [await upload(ids.y, ids.handinY, ids.c, 'c.txt')],
      actor: actor(ids.c, 'STUDENT'),
    });
    if (!out.ok) throw new Error(out.reason);
    const { id: fileId } = await prisma.assignmentSubmissionFile.findFirstOrThrow({
      where: { submission_id: out.submissionId },
    });
    const staffGet = () =>
      svc.findFileForDownload({
        classroomId: ids.y,
        fileId,
        viewerId: ids.ownerY,
        viewerIsTeachingTeam: true,
      });
    expect(await staffGet()).toMatchObject({ studentId: ids.c, isOwn: false });

    await prisma.classroomMembership.deleteMany({
      where: { classroom_id: ids.y, user_id: ids.c, role: 'STUDENT' },
    });
    try {
      expect(await staffGet()).toBeNull();
    } finally {
      await member(ids.y, ids.c, 'STUDENT');
    }
  });

  it('stores a file name the download rule accepts, its extension kept', async () => {
    expect(svc.handInFilename('C:\\Users\\me\\essay.pdf')).toBe('essay.pdf');
    expect(svc.handInFilename('  notes.txt ')).toBe('notes.txt');
    // A right-to-left override that would show `x.fdp‮exe` as `x.exe`.
    expect(svc.handInFilename('invoice\u202Efdp.exe')).toBe('file.exe');
    expect(svc.handInFilename('report\u202E.pdf')).toBe('file.pdf');
    expect(svc.handInFilename('zero\u200Bwidth.txt')).toBe('file.txt');
    expect(svc.handInFilename('a\u0007\nb')).toBe('file');
    expect(svc.handInFilename('')).toBe('file');
    expect(svc.handInFilename(null)).toBe('file');
    // NFC: the same visible name is the same bytes (macOS sends NFD).
    expect(svc.handInFilename('Cafe\u0301.txt')).toBe('Caf\u00e9.txt');
    // Too long: the base is cut, never the extension.
    const long = svc.handInFilename('x'.repeat(500) + '.pdf');
    expect(long.endsWith('.pdf')).toBe(true);
    expect(new TextEncoder().encode(long).byteLength).toBeLessThanOrEqual(200);
  });

  it('counts the grade less the late penalty, a zero past the deadline, and released ones only', async () => {
    const lab = await svc.listForStaff({
      classroomId: ids.x,
      assignmentId: ids.past,
      viewerId: ids.owner,
    });
    const labSid = lab!.rows.find(r => r.student.id === ids.a)!.submission!.id;
    await svc.setGrade({
      classroomId: ids.x,
      submissionId: labSid,
      graderId: ids.owner,
      emoji: 'star',
      actor: actor(ids.owner, 'OWNER'),
    });

    const all = await svc.loadHandInGradeItems({ classroomId: ids.x });
    const aItems = all.get(ids.a) ?? [];
    expect(aItems.find(i => i.assignment_id === ids.handin)).toMatchObject({
      grade: 80,
      late_hours: 0,
    });
    // 5 hours late at 2 points an hour.
    expect(aItems.find(i => i.assignment_id === ids.past)).toMatchObject({
      grade: 90,
      raw_grade: 100,
      late_hours: 5,
    });
    // B handed nothing in on the lab, past its deadline: a counted zero.
    expect((all.get(ids.b) ?? []).find(i => i.assignment_id === ids.past)).toMatchObject({
      grade: 0,
      counts_as_zero: true,
    });
    // Y's student is never in X's items.
    expect(all.has(ids.c)).toBe(false);

    const released = await svc.loadHandInGradeItems({
      classroomId: ids.x,
      releasedOnly: true,
    });
    expect((released.get(ids.a) ?? []).map(i => i.assignment_id)).toEqual([ids.handin]);

    // A waived late penalty counts the full grade.
    await svc.setLateOverride({
      classroomId: ids.x,
      submissionId: labSid,
      callerId: ids.owner,
      value: true,
      actor: actor(ids.owner, 'OWNER'),
    });
    const waived = await svc.loadHandInGradeItems({
      classroomId: ids.x,
      userIds: [ids.a],
    });
    expect((waived.get(ids.a) ?? []).find(i => i.assignment_id === ids.past)).toMatchObject({
      grade: 100,
      late_waived: true,
    });
  });

  it("withholds a staff member's own unreleased hand-in grade from their gradebook reads", async () => {
    const own = await makeAssignment(ids.x, 'Own grade', {
      student_deadline: new Date(Date.now() + 24 * HOUR),
    });
    const out = await svc.submitOwn({
      classroomId: ids.x,
      assignmentId: own,
      studentId: ids.teacher,
      body: 'mine',
      actor: actor(ids.teacher, 'STUDENT'),
    });
    if (!out.ok) throw new Error(out.reason);
    expect(
      await svc.setGrade({
        classroomId: ids.x,
        submissionId: out.submissionId,
        graderId: ids.owner,
        emoji: 'star',
        actor: actor(ids.owner, 'OWNER'),
      })
    ).toMatchObject({ ok: true });

    const itemOf = async (viewerId: string) =>
      (
        (await svc.loadGradeItems({ classroomId: ids.x, quizzesVisible: false, viewerId })).get(
          ids.teacher
        ) ?? []
      ).find(i => i.assignment_id === own);
    // The teacher reading the gradebook: no grade of their own (cell, totals, CSV).
    expect(await itemOf(ids.teacher)).toBeUndefined();
    expect((await svc.submittedForGradebook(ids.x, { viewerId: ids.teacher }))[own]).toEqual({
      [ids.teacher]: { submitted: true, graded: false },
    });
    // The owner reads it; another student's rows are unchanged for the teacher.
    expect(await itemOf(ids.owner)).toMatchObject({ grade: 100 });
    expect((await svc.submittedForGradebook(ids.x, { viewerId: ids.owner }))[own]).toEqual({
      [ids.teacher]: { submitted: true, graded: true },
    });

    await prisma.assignment.update({ where: { id: own }, data: { grades_released: true } });
    expect(await itemOf(ids.teacher)).toMatchObject({ grade: 100 });
  });

  it("lets a class creator grade their own test student's hand-in and see its grade", async () => {
    const creator = await makeUser('creator');
    await prisma.classroomMembership.createMany({
      data: [
        { classroom_id: ids.x, user_id: creator, role: 'OWNER', has_accepted_invite: true },
        {
          classroom_id: ids.x,
          user_id: creator,
          role: 'STUDENT',
          has_accepted_invite: true,
          is_test_student: true,
        },
      ],
    });
    const own = await makeAssignment(ids.x, 'Test student', {
      student_deadline: new Date(Date.now() + 24 * HOUR),
    });
    const out = await svc.submitOwn({
      classroomId: ids.x,
      assignmentId: own,
      studentId: creator,
      body: 'trying it',
      actor: actor(creator, 'STUDENT'),
    });
    if (!out.ok) throw new Error(out.reason);
    expect(
      await svc.setGrade({
        classroomId: ids.x,
        submissionId: out.submissionId,
        graderId: creator,
        emoji: 'star',
        actor: actor(creator, 'OWNER'),
      })
    ).toMatchObject({ ok: true, changed: true });
    expect(
      await svc.setFeedback({
        classroomId: ids.x,
        submissionId: out.submissionId,
        authorId: creator,
        text: 'fine',
        actor: actor(creator, 'OWNER'),
      })
    ).toMatchObject({ ok: true });

    // Unreleased, and still shown to the creator: the test student is not their own work.
    const view = await svc.listForStaff({
      classroomId: ids.x,
      assignmentId: own,
      viewerId: creator,
    });
    expect(view!.rows.find(r => r.student.id === creator)).toMatchObject({
      isOwn: false,
      isTestStudent: true,
    });
    // The only one marked: a real student, or staff enrolled as one, is not.
    expect(view!.rows.filter(r => r.isTestStudent)).toHaveLength(1);
    // Listed, and in no count of the class.
    const progress = await svc.gradingProgressForStaff(ids.x, ids.owner);
    expect(progress.some(row => row.id === own)).toBe(false);
    const item = (
      (
        await svc.loadGradeItems({ classroomId: ids.x, quizzesVisible: false, viewerId: creator })
      ).get(creator) ?? []
    ).find(i => i.assignment_id === own);
    expect(item).toMatchObject({ grade: 100 });
    expect((await svc.submittedForGradebook(ids.x, { viewerId: creator }))[own]).toEqual({
      [creator]: { submitted: true, graded: true },
    });
  });

  it("grades only a hand-in of the page's assignment", async () => {
    const lab = await svc.listForStaff({
      classroomId: ids.x,
      assignmentId: ids.past,
      viewerId: ids.owner,
    });
    const labSid = lab!.rows.find(r => r.student.id === ids.a)!.submission!.id;
    const base = {
      classroomId: ids.x,
      submissionId: labSid,
      actor: actor(ids.owner, 'OWNER'),
    };
    // Named under another assignment's page: as missing, nothing written.
    expect(
      await svc.setGrade({ ...base, assignmentId: ids.handin, graderId: ids.owner, emoji: null })
    ).toMatchObject({ ok: false, reason: 'not_found' });
    expect(
      await svc.setFeedback({ ...base, assignmentId: ids.handin, authorId: ids.owner, text: 'x' })
    ).toMatchObject({ ok: false, reason: 'not_found' });
    expect(
      await svc.setLateOverride({
        ...base,
        assignmentId: ids.handin,
        callerId: ids.owner,
        value: false,
      })
    ).toMatchObject({ ok: false, reason: 'not_found' });
    expect(
      (await prisma.assignmentSubmission.findUniqueOrThrow({ where: { id: labSid } })).grade_emoji
    ).toBe('star');
    // Under its own page it goes through.
    expect(
      await svc.setFeedback({ ...base, assignmentId: ids.past, authorId: ids.owner, text: 'ok' })
    ).toMatchObject({ ok: true, changed: true });
  });

  it('gives each roster row its own due date, the hours it bought included', async () => {
    const deadline = new Date(Date.now() - 2 * HOUR);
    const due = await makeAssignment(ids.x, 'Bought hours', {
      student_deadline: deadline,
    });
    await prisma.tokenTransaction.create({
      data: {
        classroom_id: ids.x,
        student_id: ids.b,
        assignment_id: due,
        amount: -4,
        type: 'PURCHASE',
        hours_purchased: 4,
        balance_after: 0,
      },
    });

    const list = await svc.listForStaff({
      classroomId: ids.x,
      assignmentId: due,
      viewerId: ids.owner,
    });
    const rowOf = (id: string) => list!.rows.find(r => r.student.id === id)!;

    // A bought nothing: due at the deadline, so Missing now.
    expect(rowOf(ids.a).dueAt?.getTime()).toBe(deadline.getTime());
    // B bought 4 hours: due 2 hours from now, so not Missing yet.
    expect(rowOf(ids.b).dueAt?.getTime()).toBe(deadline.getTime() + 4 * HOUR);
    expect(rowOf(ids.b).dueAt!.getTime()).toBeGreaterThan(Date.now());
  });

  it("refuses a file that would take the classroom's hand-in files past their cap", async () => {
    const { HANDIN_CLASSROOM_MAX_BYTES } = await import('@classmoji/utils');
    const out = await svc.submitOwn({
      classroomId: ids.y,
      assignmentId: ids.handinY,
      studentId: ids.c,
      body: 'text only',
      actor: actor(ids.c, 'STUDENT'),
    });
    if (!out.ok) throw new Error(out.reason);
    // Stored files standing for nearly the whole cap (their size columns; one
    // row holds at most a 32-bit size). `last` is the one resized below.
    const CHUNK = 2_000_000_000;
    const fill = async (size_bytes: number) =>
      prisma.assignmentSubmissionFile.create({
        data: {
          submission_id: out.submissionId,
          filename: 'filler.bin',
          content_type: 'application/octet-stream',
          size_bytes,
          storage_key: `h/${ids.y}/${out.submissionId}/${randomUUID()}`,
        },
        select: { id: true },
      });
    const target = HANDIN_CLASSROOM_MAX_BYTES - 100;
    const fillers: string[] = [];
    for (let left = target - 1000; left > 0; left -= CHUNK) {
      fillers.push((await fill(Math.min(CHUNK, left))).id);
    }
    const filler = await fill(1000);
    fillers.push(filler.id);
    const start = () =>
      svc.startUpload({
        classroomId: ids.y,
        assignmentId: ids.handinY,
        studentId: ids.c,
        filename: 'more.txt',
        contentType: 'text/plain',
        sizeBytes: 200,
      });
    try {
      expect(await start()).toMatchObject({ ok: false, reason: 'classroom_full' });
      // An upload under way counts too: with room for one, the second is refused.
      await prisma.assignmentSubmissionFile.update({
        where: { id: filler.id },
        data: { size_bytes: 800 },
      });
      expect(await start()).toMatchObject({ ok: true });
      expect(await start()).toMatchObject({ ok: false, reason: 'classroom_full' });
    } finally {
      await prisma.assignmentSubmissionFile.deleteMany({ where: { id: { in: fillers } } });
      await prisma.assignmentSubmissionUpload.deleteMany({ where: { classroom_id: ids.y } });
    }
    // With the room back, it starts.
    expect(await start()).toMatchObject({ ok: true });
    await prisma.assignmentSubmissionUpload.deleteMany({ where: { classroom_id: ids.y } });
  });

  it('lists for the staff dashboard the assignments with work handed in, by share graded', async () => {
    const progress = await svc.gradingProgressForStaff(ids.x, ids.owner);
    for (const row of progress) {
      const [all, graded] = await Promise.all([
        prisma.assignmentSubmission.count({ where: { assignment_id: row.id } }),
        prisma.assignmentSubmission.count({
          where: { assignment_id: row.id, grade_emoji: { not: null } },
        }),
      ]);
      expect(all).toBeGreaterThan(0);
      expect(row.progress).toBeCloseTo((graded / all) * 100);
      expect(row.progress).toBeGreaterThanOrEqual(0);
    }
    expect(progress.length).toBeGreaterThan(0);
    // Another classroom's hand-ins are not in it, and a bad id reads nothing.
    const other = await svc.gradingProgressForStaff(ids.y, ids.owner);
    expect(other.some(row => progress.some(mine => mine.id === row.id))).toBe(false);
    expect(await svc.gradingProgressForStaff('nope', ids.owner)).toEqual([]);
  });

  it('leaves the viewer’s own hand-in out of the share graded', async () => {
    const theirs = await makeAssignment(ids.x, 'Of the teacher too', {});
    const idOf = async (studentId: string) => {
      const out = await svc.submitOwn({
        classroomId: ids.x,
        assignmentId: theirs,
        studentId,
        body: 'work',
        actor: actor(studentId, 'STUDENT'),
      });
      if (!out.ok) throw new Error(out.reason);
      return out.submissionId;
    };
    await idOf(ids.a);
    const own = await idOf(ids.teacher);
    const seenBy = async (viewerId: string) =>
      (await svc.gradingProgressForStaff(ids.x, viewerId)).find(row => row.id === theirs)?.progress;
    expect(await seenBy(ids.teacher)).toBe(0);
    await prisma.assignmentSubmission.update({
      where: { id: own },
      data: { grade_emoji: 'star', graded_at: new Date() },
    });
    // Graded and unreleased: nothing moves for them, while others see it.
    expect(await seenBy(ids.teacher)).toBe(0);
    expect(await seenBy(ids.owner)).toBe(50);
  });

  it('counts what waits for a grade: real, ungraded, published, and never the viewer’s own', async () => {
    const waiting = await makeAssignment(ids.x, 'Waiting', {});
    const draft = await makeAssignment(ids.x, 'Now a draft', {});
    const submit = async (studentId: string, assignmentId = waiting) => {
      const out = await svc.submitOwn({
        classroomId: ids.x,
        assignmentId,
        studentId,
        body: 'work',
        actor: actor(studentId, 'STUDENT'),
      });
      if (!out.ok) throw new Error(out.reason);
      return out.submissionId;
    };
    const tester = await makeUser('tester');
    await prisma.classroomMembership.create({
      data: {
        classroom_id: ids.x,
        user_id: tester,
        role: 'STUDENT',
        has_accepted_invite: true,
        is_test_student: true,
      },
    });
    const ofA = await submit(ids.a);
    await submit(ids.b);
    await submit(ids.teacher);
    await submit(tester);
    await submit(ids.a, draft);
    await prisma.assignment.update({ where: { id: draft }, data: { is_published: false } });
    await prisma.assignmentSubmission.update({
      where: { id: ofA },
      data: { submitted_at: new Date('2026-01-01T00:00:00Z') },
    });
    const seenBy = async (viewerId: string) =>
      (await svc.waitingForStaff(ids.x, viewerId)).find(row => row.id === waiting);

    // A, B and the teacher's: not the test student's.
    expect(await seenBy(ids.owner)).toEqual({
      id: waiting,
      title: 'Waiting',
      waiting: 3,
      oldestSubmittedAt: new Date('2026-01-01T00:00:00Z'),
    });
    // The teacher, also enrolled, never has their own to grade.
    expect((await seenBy(ids.teacher))?.waiting).toBe(2);
    const all = await svc.waitingForStaff(ids.x, ids.owner);
    expect(all[0]!.id).toBe(waiting);
    expect(all.some(row => row.id === draft)).toBe(false);
    // Nothing of X in Y.
    expect((await svc.waitingForStaff(ids.y, ids.ownerY)).some(r => r.id === waiting)).toBe(false);

    await svc.setGrade({
      classroomId: ids.x,
      submissionId: ofA,
      graderId: ids.owner,
      emoji: 'star',
      actor: actor(ids.owner, 'OWNER'),
    });
    expect((await seenBy(ids.owner))?.waiting).toBe(2);
    // Someone who left the class: their work waits for nobody.
    await prisma.classroomMembership.deleteMany({
      where: { classroom_id: ids.x, user_id: ids.b, role: 'STUDENT' },
    });
    expect((await seenBy(ids.owner))?.waiting).toBe(1);
    await member(ids.x, ids.b, 'STUDENT');
  });

  describe('uploads', () => {
    const start = (
      over: Partial<Parameters<typeof svc.startUpload>[0]> = {}
    ): ReturnType<typeof svc.startUpload> =>
      svc.startUpload({
        classroomId: ids.x,
        assignmentId: ids.handin,
        studentId: ids.b,
        filename: 'x.txt',
        contentType: 'text/plain',
        sizeBytes: 5,
        ...over,
      });

    it('starts only for an accepted student, on an open assignment of the classroom', async () => {
      expect(await start({ studentId: ids.pending })).toMatchObject({ reason: 'not_student' });
      expect(await start({ studentId: ids.owner })).toMatchObject({ reason: 'not_student' });
      expect(await start({ assignmentId: ids.draft })).toMatchObject({ reason: 'not_found' });
      expect(await start({ assignmentId: ids.later })).toMatchObject({ reason: 'not_found' });
      // Classroom Y's assignment, asked for through classroom X.
      expect(await start({ assignmentId: ids.handinY })).toMatchObject({ reason: 'not_found' });
      for (const sizeBytes of [0, -1, 1.5, Number.NaN, HANDIN_FILE_MAX_BYTES + 1]) {
        expect(await start({ sizeBytes })).toMatchObject({ reason: 'file_too_large' });
      }
      // None of them reserved anything (an upload already handed in keeps its row).
      expect(
        await prisma.assignmentSubmissionUpload.count({
          where: { student_id: ids.b, used_at: null },
        })
      ).toBe(0);
    });

    it('stores the name made safe, at a key of the classroom', async () => {
      const started = await start({
        filename: '../../etc/passwd.txt',
        contentType: 'TEXT/HTML; x',
      });
      if (!started.ok) throw new Error(started.reason);
      const row = await prisma.assignmentSubmissionUpload.findUniqueOrThrow({
        where: { id: started.uploadId },
      });
      expect(row).toMatchObject({
        filename: 'passwd.txt',
        content_type: 'text/html',
        size_bytes: 5,
        storage_key: `h/${ids.x}/u/${started.uploadId}`,
        student_id: ids.b,
        assignment_id: ids.handin,
      });
      expect(started.uploadUrl).toBe(`mock://${row.storage_key}`);
      await prisma.assignmentSubmissionUpload.delete({ where: { id: row.id } });
    });

    it('stops at the most uploads a student may have under way, and sweeps old ones', async () => {
      const assignmentId = await makeAssignment(ids.x, 'Many uploads', {
        student_deadline: new Date(Date.now() + 24 * HOUR),
      });
      for (let i = 0; i < HANDIN_PENDING_UPLOADS_MAX; i += 1) {
        expect(await start({ assignmentId })).toMatchObject({ ok: true });
      }
      expect(await start({ assignmentId })).toMatchObject({ reason: 'too_many_uploads' });
      // The count is the student's across the classroom, not per assignment.
      expect(await start({})).toMatchObject({ reason: 'too_many_uploads' });
      // Another student is not held back by them.
      expect(await start({ assignmentId, studentId: ids.a })).toMatchObject({ ok: true });

      // An hour on, the next start sweeps them (rows and objects) and goes through.
      const [stale] = await prisma.assignmentSubmissionUpload.findMany({
        where: { assignment_id: assignmentId, student_id: ids.b },
        take: 1,
      });
      bucket.set(stale!.storage_key, Buffer.from('stale'));
      const later = new Date(Date.now() + 61 * 60 * 1000);
      expect(await start({ assignmentId, now: later })).toMatchObject({ ok: true });
      expect(bucket.has(stale!.storage_key)).toBe(false);
      expect(
        await prisma.assignmentSubmissionUpload.count({
          where: { assignment_id: assignmentId, student_id: ids.b },
        })
      ).toBe(1);
      await prisma.assignmentSubmissionUpload.deleteMany({
        where: { assignment_id: assignmentId },
      });
    });

    it('hands in only the student’s own uploads on that assignment, with all their bytes', async () => {
      const assignmentId = await makeAssignment(ids.x, 'Whose upload', {
        student_deadline: new Date(Date.now() + 24 * HOUR),
      });
      const submit = (studentId: string, uploadIds: string[], onAssignment = assignmentId) =>
        svc.submitOwn({
          classroomId: ids.x,
          assignmentId: onAssignment,
          studentId,
          body: 'notes',
          uploadIds,
          actor: actor(studentId, 'STUDENT'),
        });
      const mine = await upload(ids.x, assignmentId, ids.b, 'mine.txt', 'mine');
      // A's upload, and B's own upload on another assignment, are not B's to hand in here.
      const theirs = await upload(ids.x, assignmentId, ids.a, 'theirs.txt');
      const elsewhere = await upload(ids.x, ids.handin, ids.b, 'elsewhere.txt');
      for (const id of [theirs, elsewhere, randomUUID()]) {
        expect(await submit(ids.b, [mine, id])).toMatchObject({ reason: 'upload_missing' });
      }
      // Started, but the bytes never arrived, or not all of them.
      const empty = await start({ assignmentId });
      if (!empty.ok) throw new Error(empty.reason);
      expect(await submit(ids.b, [empty.uploadId])).toMatchObject({ reason: 'upload_missing' });
      bucket.set(`h/${ids.x}/u/${empty.uploadId}`, Buffer.from('abc'));
      expect(await submit(ids.b, [empty.uploadId])).toMatchObject({ reason: 'upload_missing' });
      // None of that handed anything in, or left a copy behind.
      expect(
        await prisma.assignmentSubmission.count({ where: { assignment_id: assignmentId } })
      ).toBe(0);
      expect(
        [...bucket.keys()].filter(key => key.startsWith(`h/${ids.x}/`) && !key.includes('/u/'))
      ).toEqual(expect.not.arrayContaining([expect.stringContaining(mine)]));

      const out = await submit(ids.b, [mine]);
      if (!out.ok) throw new Error(out.reason);
      const [row] = await prisma.assignmentSubmissionFile.findMany({
        where: { submission_id: out.submissionId },
      });
      expect(row).toMatchObject({ filename: 'mine.txt', size_bytes: 4 });
      // The reservation is used and its object gone (its row stays until the
      // sweep, counted nowhere); the same upload hands in nothing twice.
      expect(
        await prisma.assignmentSubmissionUpload.count({ where: { id: mine, used_at: null } })
      ).toBe(0);
      expect(
        await prisma.assignmentSubmissionUpload.count({
          where: { id: mine, used_at: { not: null } },
        })
      ).toBe(1);
      expect(bucket.has(`h/${ids.x}/u/${mine}`)).toBe(false);
      expect(await submit(ids.b, [mine])).toMatchObject({ reason: 'upload_missing' });
      // What was handed in is the copy: writing the upload's key again changes nothing.
      bucket.set(`h/${ids.x}/u/${mine}`, Buffer.from('late'));
      expect(bucket.get(row!.storage_key)?.toString()).toBe('mine');
      await prisma.assignmentSubmissionUpload.deleteMany({
        where: { id: { in: [theirs, elsewhere, empty.uploadId] } },
      });
    });

    it('bounds the files of one hand-in, kept and new together', async () => {
      const assignmentId = await makeAssignment(ids.x, 'Too much', {
        student_deadline: new Date(Date.now() + 24 * HOUR),
      });
      // Two uploads standing for more than a hand-in may carry (their size columns).
      const big = await Promise.all(
        [0, 1].map(async () => {
          const id = randomUUID();
          await prisma.assignmentSubmissionUpload.create({
            data: {
              id,
              classroom_id: ids.x,
              assignment_id: assignmentId,
              student_id: ids.b,
              filename: 'big.zip',
              content_type: 'application/zip',
              size_bytes: HANDIN_SUBMISSION_MAX_BYTES / 2 + 1,
              storage_key: `h/${ids.x}/u/${id}`,
            },
          });
          return id;
        })
      );
      const submit = (uploadIds: string[]) =>
        svc.submitOwn({
          classroomId: ids.x,
          assignmentId,
          studentId: ids.b,
          body: '',
          uploadIds,
          actor: actor(ids.b, 'STUDENT'),
        });
      expect(await submit(big)).toMatchObject({ reason: 'submission_too_large' });
      const six = await Promise.all(
        [0, 1, 2, 3, 4, 5].map(i => upload(ids.x, assignmentId, ids.b, `f${i}.txt`))
      );
      expect(await submit(six)).toMatchObject({ reason: 'too_many_files' });
      expect(await submit(six.slice(0, 5))).toMatchObject({ ok: true });
      // Five kept and one more is one too many.
      const kept = await prisma.assignmentSubmissionFile.findMany({
        where: { submission: { assignment_id: assignmentId } },
        select: { id: true },
      });
      expect(
        await svc.submitOwn({
          classroomId: ids.x,
          assignmentId,
          studentId: ids.b,
          body: '',
          keepFileIds: kept.map(f => f.id),
          uploadIds: [six[5]!],
          actor: actor(ids.b, 'STUDENT'),
        })
      ).toMatchObject({ reason: 'too_many_files' });
      await prisma.assignmentSubmissionUpload.deleteMany({
        where: { assignment_id: assignmentId },
      });
    });

    it('starts no upload once the hand-in is graded', async () => {
      const assignmentId = await makeAssignment(ids.x, 'Graded upload', {
        student_deadline: new Date(Date.now() + 24 * HOUR),
      });
      const out = await svc.submitOwn({
        classroomId: ids.x,
        assignmentId,
        studentId: ids.b,
        body: 'done',
        actor: actor(ids.b, 'STUDENT'),
      });
      if (!out.ok) throw new Error(out.reason);
      await prisma.assignmentSubmission.update({
        where: { id: out.submissionId },
        data: { grade_emoji: 'x' },
      });
      expect(await start({ assignmentId })).toMatchObject({ reason: 'graded' });
    });
  });

  describe('bytes in the media bucket', () => {
    const text = async (stream: ReadableStream<Uint8Array>) => new Response(stream).text();

    it('stores each file at its key, and streams it back', async () => {
      const assignmentId = await makeAssignment(ids.x, 'Bucket', {
        student_deadline: new Date(Date.now() + 24 * HOUR),
      });
      const out = await svc.submitOwn({
        classroomId: ids.x,
        assignmentId,
        studentId: ids.a,
        body: '',
        uploadIds: [await upload(ids.x, assignmentId, ids.a, 'a.txt', 'alpha')],
        actor: actor(ids.a, 'STUDENT'),
      });
      if (!out.ok) throw new Error(out.reason);
      const row = await prisma.assignmentSubmissionFile.findFirstOrThrow({
        where: { submission_id: out.submissionId },
      });
      expect(row.storage_key).toBe(`h/${ids.x}/${out.submissionId}/${row.id}`);
      expect(bucket.get(row.storage_key)?.toString()).toBe('alpha');

      const download = await svc.findFileForDownload({
        classroomId: ids.x,
        fileId: row.id,
        viewerId: ids.a,
        viewerIsTeachingTeam: false,
      });
      const opened = await svc.openFile(download!);
      expect(await text(opened!.body)).toBe('alpha');
      // B, and classroom Y's staff, are not given A's file to open.
      for (const [classroomId, viewerId, staff] of [
        [ids.x, ids.b, false],
        [ids.y, ids.ownerY, true],
      ] as const) {
        expect(
          await svc.findFileForDownload({
            classroomId,
            fileId: row.id,
            viewerId,
            viewerIsTeachingTeam: staff,
          })
        ).toBeNull();
      }

      // Handing in again without it deletes its object; the new one is stored.
      const again = await svc.submitOwn({
        classroomId: ids.x,
        assignmentId,
        studentId: ids.a,
        body: '',
        uploadIds: [await upload(ids.x, assignmentId, ids.a, 'b.txt', 'beta')],
        actor: actor(ids.a, 'STUDENT'),
      });
      if (!again.ok) throw new Error(again.reason);
      expect(bucket.has(row.storage_key)).toBe(false);
      const [replacement] = await prisma.assignmentSubmissionFile.findMany({
        where: { submission_id: out.submissionId },
      });
      expect(bucket.get(replacement!.storage_key)?.toString()).toBe('beta');

      // Deleting the assignment deletes its files' objects, and those of an
      // upload still under way.
      const underWay = await upload(ids.x, assignmentId, ids.b, 'never.txt');
      expect(bucket.has(`h/${ids.x}/u/${underWay}`)).toBe(true);
      const assignments = await import('../assignment.service.ts');
      await assignments.deleteInClassroom(assignmentId, ids.x);
      expect(bucket.has(replacement!.storage_key)).toBe(false);
      expect(bucket.has(`h/${ids.x}/u/${underWay}`)).toBe(false);
    });

    it('deletes the objects a failed hand-in put, and writes no row', async () => {
      const assignmentId = await makeAssignment(ids.x, 'Failing upload', {
        student_deadline: new Date(Date.now() + 24 * HOUR),
      });
      const uploadIds = [
        await upload(ids.x, assignmentId, ids.b, 'ok.txt', 'fine'),
        await upload(ids.x, assignmentId, ids.b, 'bad.txt', 'boom'),
      ];
      const before = new Set(bucket.keys());
      await expect(
        svc.submitOwn({
          classroomId: ids.x,
          assignmentId,
          studentId: ids.b,
          body: 'two files',
          uploadIds,
          actor: actor(ids.b, 'STUDENT'),
        })
      ).rejects.toThrow('upload failed');
      // The copy of the first file is gone again; the uploads wait to be tried again.
      expect([...bucket.keys()].filter(key => !before.has(key))).toEqual([]);
      expect(
        await prisma.assignmentSubmissionUpload.count({ where: { id: { in: uploadIds } } })
      ).toBe(2);
      await prisma.assignmentSubmissionUpload.deleteMany({ where: { id: { in: uploadIds } } });
      expect(
        await prisma.assignmentSubmission.count({ where: { assignment_id: assignmentId } })
      ).toBe(0);
    });

    it('keeps the objects of a hand-in that committed though the call saw an error', async () => {
      const assignmentId = await makeAssignment(ids.x, 'Lost response', {
        student_deadline: new Date(Date.now() + 24 * HOUR),
      });
      const uploadId = await upload(ids.x, assignmentId, ids.b, 'kept.txt', 'kept');
      // The transaction commits, then the caller is told it failed.
      const original = prisma.$transaction.bind(prisma);
      const spy = vi.spyOn(prisma, '$transaction').mockImplementationOnce((async (
        ...args: unknown[]
      ) => {
        await (original as (...a: unknown[]) => Promise<unknown>)(...args);
        throw new Error('connection lost');
      }) as never);
      try {
        await expect(
          svc.submitOwn({
            classroomId: ids.x,
            assignmentId,
            studentId: ids.b,
            body: '',
            uploadIds: [uploadId],
            actor: actor(ids.b, 'STUDENT'),
          })
        ).rejects.toThrow('connection lost');
      } finally {
        spy.mockRestore();
      }
      const [row] = await prisma.assignmentSubmissionFile.findMany({
        where: { submission: { assignment_id: assignmentId } },
      });
      expect(bucket.get(row!.storage_key)?.toString()).toBe('kept');
    });

    it('refuses files with no bucket, and still takes text', async () => {
      const assignmentId = await makeAssignment(ids.x, 'No bucket', {
        student_deadline: new Date(Date.now() + 24 * HOUR),
      });
      vi.stubEnv('MEDIA_R2_BUCKET', '');
      try {
        expect(svc.handInFilesAvailable()).toBe(false);
        expect(
          await svc.startUpload({
            classroomId: ids.x,
            assignmentId,
            studentId: ids.a,
            filename: 'x.txt',
            contentType: 'text/plain',
            sizeBytes: 5,
          })
        ).toMatchObject({ ok: false, reason: 'storage_not_configured' });
        expect(
          await svc.submitOwn({
            classroomId: ids.x,
            assignmentId,
            studentId: ids.a,
            body: 'with a file',
            uploadIds: [randomUUID()],
            actor: actor(ids.a, 'STUDENT'),
          })
        ).toMatchObject({ ok: false, reason: 'storage_not_configured' });
        expect(
          await svc.submitOwn({
            classroomId: ids.x,
            assignmentId,
            studentId: ids.a,
            body: 'text only',
            actor: actor(ids.a, 'STUDENT'),
          })
        ).toMatchObject({ ok: true });
      } finally {
        stubBucketEnv();
      }
    });
  });
});
