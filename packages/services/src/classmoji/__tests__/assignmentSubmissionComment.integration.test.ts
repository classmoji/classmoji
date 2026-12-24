/**
 * Hand-in comment threads (`assignmentSubmissionComment`) against a REAL
 * Postgres:
 *
 *   - a student reads and writes their own thread, before handing anything
 *     in, and the teaching team reads and answers it; both see every comment
 *     at once;
 *   - student A never reads, writes or deletes in B's thread; a student has no
 *     thread on an assignment that is not open to them yet;
 *   - staff of classroom X never reach a thread of classroom Y, nor a student
 *     of Y through an assignment of X;
 *   - a pending member writes nothing; the body is 1 to
 *     `HANDIN_COMMENT_MAX_CHARS` after trimming; a thread is capped;
 *   - the author deletes their own; an assistant cannot delete someone
 *     else's, an owner can;
 *   - each change writes one ASSIGNMENT_SUBMISSION row with ids and the
 *     body's length, never the text.
 *
 * SAFETY: fixtures are namespaced with a fresh uuid and torn down in afterAll.
 * Skipped unless DATABASE_URL names a LOCAL, non-shared database.
 */

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { HANDIN_COMMENTS_MAX_PER_THREAD, HANDIN_COMMENT_MAX_CHARS } from '@classmoji/utils';

const trigger = vi.hoisted(() =>
  vi.fn(async (_task: string, _payload: unknown) => ({ id: 'run' }))
);
vi.mock('@trigger.dev/sdk', () => ({ tasks: { trigger } }));

const DATABASE_URL = process.env.DATABASE_URL ?? '';
const isLocal = /@(localhost|127\.0\.0\.1)[:/]/.test(DATABASE_URL);
const isSharedDevDb = /\/classmoji(\?|$)/.test(DATABASE_URL);
const RUN = Boolean(DATABASE_URL) && isLocal && !isSharedDevDb;

const HOUR = 3_600_000;
const SECRET = 'a private question about my essay';

describe.skipIf(!RUN)('hand-in comments, against the database', () => {
  const suite = randomUUID().slice(0, 8);
  const userIds: string[] = [];
  const orgIds: string[] = [];
  let prisma: ReturnType<(typeof import('@classmoji/database'))['default']>;
  let svc: typeof import('../assignmentSubmissionComment.service.ts');

  // Classroom X: owner, teacher, assistant, students A and B, a pending
  // student. Classroom Y: its own owner and student C.
  const ids = {} as Record<
    | 'owner'
    | 'teacher'
    | 'assistant'
    | 'a'
    | 'b'
    | 'pending'
    | 'ownerY'
    | 'c'
    | 'x'
    | 'y'
    | 'handin'
    | 'later'
    | 'handinY',
    string
  >;

  const actor = (userId: string, role: 'OWNER' | 'TEACHER' | 'ASSISTANT' | 'STUDENT') => ({
    userId,
    role,
    tool: 'test:handins.comment',
  });

  const makeUser = async (label: string) => {
    const { id } = await prisma.user.create({
      data: { email: `hc-${label}-${suite}@example.test`, name: `Comment ${label}` },
      select: { id: true },
    });
    userIds.push(id);
    return id;
  };

  const makeClassroom = async (label: string, ownerId: string) => {
    const org = await prisma.gitOrganization.create({
      data: {
        provider: 'GITHUB',
        provider_id: `hc:${label}-${suite}`,
        login: `hc-${label}-${suite}`,
      },
      select: { id: true },
    });
    orgIds.push(org.id);
    const classroom = await prisma.classroom.create({
      data: {
        name: `Comments ${label} ${suite}`,
        slug: `hc-${label}-${suite}`,
        git_org_id: org.id,
        students_use_git: false,
        created_by: ownerId,
        status: 'ACTIVE',
        content_namespace: `hc-${label}-${suite}`,
        content_repo: `content-${label}-${suite}`,
      },
      select: { id: true },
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

  const makeAssignment = async (classroomId: string, title: string, releaseAt: Date | null) => {
    const mod = await prisma.module.create({
      data: { classroom_id: classroomId, title: `M ${title}`, is_published: true },
      select: { id: true },
    });
    const a = await prisma.assignment.create({
      data: {
        module_id: mod.id,
        type: 'SUBMISSION',
        title,
        weight: 10,
        is_published: true,
        release_at: releaseAt,
      },
      select: { id: true },
    });
    return a.id;
  };

  const add = (
    authorId: string,
    role: 'OWNER' | 'TEACHER' | 'ASSISTANT' | 'STUDENT',
    ownerId: string,
    body: unknown,
    where: { classroomId?: string; assignmentId?: string } = {}
  ) =>
    svc.addComment({
      classroomId: where.classroomId ?? ids.x,
      assignmentId: where.assignmentId ?? ids.handin,
      ownerId,
      authorId,
      body,
      actor: actor(authorId, role),
    });

  const read = (
    viewerId: string,
    ownerId: string,
    where: { classroomId?: string; assignmentId?: string } = {}
  ) =>
    svc.listThread({
      classroomId: where.classroomId ?? ids.x,
      assignmentId: where.assignmentId ?? ids.handin,
      ownerId,
      viewerId,
    });

  beforeAll(async () => {
    prisma = (await import('@classmoji/database')).default();
    svc = await import('../assignmentSubmissionComment.service.ts');

    for (const label of [
      'owner',
      'teacher',
      'assistant',
      'a',
      'b',
      'pending',
      'ownerY',
      'c',
    ] as const) {
      ids[label] = await makeUser(label);
    }
    ids.x = await makeClassroom('x', ids.owner);
    ids.y = await makeClassroom('y', ids.ownerY);
    await member(ids.x, ids.owner, 'OWNER');
    await member(ids.x, ids.teacher, 'TEACHER');
    await member(ids.x, ids.assistant, 'ASSISTANT');
    await member(ids.x, ids.a, 'STUDENT');
    await member(ids.x, ids.b, 'STUDENT');
    await member(ids.x, ids.pending, 'STUDENT', false);
    await member(ids.y, ids.ownerY, 'OWNER');
    await member(ids.y, ids.c, 'STUDENT');

    ids.handin = await makeAssignment(ids.x, 'Essay', null);
    ids.later = await makeAssignment(ids.x, 'Later', new Date(Date.now() + 24 * HOUR));
    ids.handinY = await makeAssignment(ids.y, 'Essay Y', null);
  });

  afterAll(async () => {
    if (!userIds.length) return;
    await prisma.notification.deleteMany({ where: { classroom_id: { in: [ids.x, ids.y] } } });
    await prisma.auditLog.deleteMany({
      where: { OR: [{ user_id: { in: userIds } }, { classroom_id: { in: [ids.x, ids.y] } }] },
    });
    await prisma.classroom.deleteMany({ where: { id: { in: [ids.x, ids.y].filter(Boolean) } } });
    await prisma.gitOrganization.deleteMany({ where: { id: { in: orgIds } } });
    await prisma.user.deleteMany({ where: { id: { in: userIds } } });
  });

  it('lets a student ask before handing in, and the teaching team answer', async () => {
    expect(await read(ids.a, ids.a)).toMatchObject({ isOwn: true, canWrite: true, comments: [] });

    const asked = await add(ids.a, 'STUDENT', ids.a, `  ${SECRET}\r\n`);
    expect(asked).toMatchObject({
      ok: true,
      comment: { body: SECRET, fromStaff: false, canDelete: true },
    });
    const answered = await add(ids.assistant, 'ASSISTANT', ids.a, 'See the rubric.');
    expect(answered).toMatchObject({ ok: true, comment: { fromStaff: true } });

    // Both sides see both comments at once, oldest first.
    const mine = await read(ids.a, ids.a);
    expect(mine?.comments.map(c => [c.body, c.fromStaff, c.canDelete])).toEqual([
      [SECRET, false, true],
      ['See the rubric.', true, false],
    ]);
    const staff = await read(ids.teacher, ids.a);
    expect(staff).toMatchObject({ isOwn: false, canWrite: true });
    expect(staff?.comments.map(c => c.canDelete)).toEqual([true, true]);
    // An assistant deletes only their own.
    expect((await read(ids.assistant, ids.a))?.comments.map(c => c.canDelete)).toEqual([
      false,
      true,
    ]);
  });

  it("tells the student of the teaching team's comment, by the assignment's title only", async () => {
    // Runs after the exchange above: one staff answer on A's thread so far.
    const notices = () =>
      prisma.notification.findMany({
        where: { classroom_id: ids.x, type: 'SUBMISSION_COMMENT' },
        select: {
          user_id: true,
          resource_type: true,
          resource_id: true,
          title: true,
          metadata: true,
        },
      });
    const rows = await notices();
    // The assistant's answer told A; A's own question told no one.
    expect(rows.map(r => r.user_id)).toEqual([ids.a]);
    expect(rows[0]).toMatchObject({ resource_type: 'handin', resource_id: ids.handin });
    expect(JSON.stringify(rows)).not.toContain(SECRET);
    expect(JSON.stringify(rows)).not.toContain('See the rubric.');
  });

  it('tells a student with no email address in the bell only', async () => {
    const learner = await prisma.user.create({
      data: { name: 'Launched learner', lti_created_at: new Date() },
    });
    userIds.push(learner.id);
    await member(ids.y, learner.id, 'STUDENT');
    const emailed = () => {
      const sent = trigger.mock.calls.filter(([task]) => task === 'send_batch_email');
      trigger.mockClear();
      return sent.flatMap(([, payload]) => (payload as { emails: { to: string }[] }).emails);
    };
    trigger.mockClear();

    const inY = { classroomId: ids.y, assignmentId: ids.handinY };
    expect(await add(ids.ownerY, 'OWNER', learner.id, 'Well done.', inY)).toMatchObject({
      ok: true,
    });
    // A classmate who has an address, by the same path: the emails are out.
    expect(await add(ids.ownerY, 'OWNER', ids.c, 'You too.', inY)).toMatchObject({ ok: true });
    await vi.waitFor(() =>
      expect(trigger.mock.calls.map(([task]) => task)).toContain('send_batch_email')
    );
    expect(emailed().map(e => e.to)).toEqual([`hc-c-${suite}@example.test`]);
    expect(
      await prisma.notification.findMany({
        where: { user_id: learner.id },
        select: { type: true, resource_id: true },
      })
    ).toEqual([{ type: 'SUBMISSION_COMMENT', resource_id: ids.handinY }]);
    await svc.deleteComment({
      ...inY,
      commentId: (await read(ids.ownerY, ids.c, inY))!.comments[0]!.id,
      callerId: ids.ownerY,
      actor: actor(ids.ownerY, 'OWNER'),
    });
  });

  it('records ids and the length, never the text', async () => {
    const rows = await prisma.auditLog.findMany({
      where: { classroom_id: ids.x, user_id: ids.a, resource_type: 'ASSIGNMENT_SUBMISSION' },
    });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ action: 'CREATE', role: 'STUDENT' });
    expect(rows[0]!.data).toMatchObject({
      tool: 'test:handins.comment',
      event: 'comment_added',
      assignment_id: ids.handin,
      student_id: ids.a,
      body_length: SECRET.length,
    });
    expect(JSON.stringify(rows)).not.toContain(SECRET);
    expect(JSON.stringify(rows)).not.toContain('private');
  });

  it("never lets student A into student B's thread", async () => {
    await add(ids.b, 'STUDENT', ids.b, "B's own question");
    const theirs = (await read(ids.b, ids.b))!.comments[0]!;

    expect(await read(ids.a, ids.b)).toBeNull();
    expect(await add(ids.a, 'STUDENT', ids.b, 'hello B')).toMatchObject({
      ok: false,
      reason: 'not_found',
    });
    expect(
      await svc.deleteComment({
        classroomId: ids.x,
        assignmentId: ids.handin,
        commentId: theirs.id,
        callerId: ids.a,
        actor: actor(ids.a, 'STUDENT'),
      })
    ).toMatchObject({ ok: false, reason: 'not_found' });
    expect((await read(ids.b, ids.b))!.comments.map(c => c.body)).toEqual(["B's own question"]);
    // A's own thread never carries B's.
    expect((await read(ids.a, ids.a))!.comments.map(c => c.body)).not.toContain("B's own question");
  });

  it('gives a student no thread on an assignment that is not open yet', async () => {
    expect(await read(ids.a, ids.a, { assignmentId: ids.later })).toBeNull();
    expect(await add(ids.a, 'STUDENT', ids.a, 'early', { assignmentId: ids.later })).toMatchObject({
      ok: false,
      reason: 'not_found',
    });
    // The teaching team may already write there.
    expect(await read(ids.owner, ids.a, { assignmentId: ids.later })).toMatchObject({
      comments: [],
    });
  });

  it('keeps classroom X staff out of classroom Y', async () => {
    await add(ids.c, 'STUDENT', ids.c, 'a question in Y', {
      classroomId: ids.y,
      assignmentId: ids.handinY,
    });
    const inY = (await read(ids.c, ids.c, { classroomId: ids.y, assignmentId: ids.handinY }))!
      .comments[0]!;

    // Y's classroom and assignment: X's owner holds no role there.
    expect(
      await read(ids.owner, ids.c, { classroomId: ids.y, assignmentId: ids.handinY })
    ).toBeNull();
    // X's classroom with Y's assignment, and X's assignment with Y's student.
    expect(await read(ids.owner, ids.c, { assignmentId: ids.handinY })).toBeNull();
    expect(await read(ids.owner, ids.c)).toBeNull();
    expect(await add(ids.owner, 'OWNER', ids.c, 'hi')).toMatchObject({
      ok: false,
      reason: 'not_found',
    });
    expect(
      await add(ids.owner, 'OWNER', ids.c, 'hi', { classroomId: ids.y, assignmentId: ids.handinY })
    ).toMatchObject({ ok: false, reason: 'not_found' });
    // Y's comment is not deleted through X, by its id.
    for (const where of [
      { classroomId: ids.x, assignmentId: ids.handin },
      { classroomId: ids.x, assignmentId: ids.handinY },
      { classroomId: ids.y, assignmentId: ids.handinY },
    ]) {
      expect(
        await svc.deleteComment({
          ...where,
          commentId: inY.id,
          callerId: ids.owner,
          actor: actor(ids.owner, 'OWNER'),
        })
      ).toMatchObject({ ok: false, reason: 'not_found' });
    }
    expect(await prisma.assignmentSubmissionComment.count({ where: { id: inY.id } })).toBe(1);
  });

  it('holds a caller to the role their gate read, whatever else they hold in the class', async () => {
    // Teaches the class and is enrolled in it too.
    const both = await makeUser('both');
    await member(ids.x, both, 'TEACHER');
    await member(ids.x, both, 'STUDENT');
    await add(ids.owner, 'OWNER', both, 'A note from the owner');
    await add(ids.b, 'STUDENT', ids.b, 'Another question of B');
    const theirs = (await read(ids.b, ids.b))!.comments.at(-1)!;

    const where = { classroomId: ids.x, assignmentId: ids.handin };
    const asStudent = { ...where, viewerRole: 'STUDENT' as const };
    const own = await svc.listThread({ ...asStudent, ownerId: both, viewerId: both });
    expect(own).toMatchObject({ isOwn: true, canWrite: true });
    expect(own!.comments.map(c => c.canDelete)).toEqual([false]);
    expect(await svc.listThread({ ...asStudent, ownerId: ids.b, viewerId: both })).toBeNull();
    const write = {
      ...asStudent,
      authorId: both,
      body: 'as a student',
      actor: actor(both, 'STUDENT'),
    };
    expect(await svc.addComment({ ...write, ownerId: ids.b })).toMatchObject({
      ok: false,
      reason: 'not_found',
    });
    const remove = { ...asStudent, callerId: both, actor: actor(both, 'STUDENT') };
    expect(await svc.deleteComment({ ...remove, commentId: theirs.id })).toMatchObject({
      ok: false,
      reason: 'not_found',
    });
    expect(await svc.deleteComment({ ...remove, commentId: own!.comments[0]!.id })).toMatchObject({
      ok: false,
      reason: 'not_allowed',
    });

    // Held to ASSISTANT, a teacher answers students but deletes no one else's.
    const asAssistant = { ...where, viewerRole: 'ASSISTANT' as const };
    await member(ids.x, both, 'ASSISTANT');
    expect(
      (await svc.listThread({ ...asAssistant, ownerId: ids.b, viewerId: both }))!.comments.at(-1)
    ).toMatchObject({ id: theirs.id, canDelete: false });

    // With the role they hold, both.
    expect(
      await svc.deleteComment({
        ...where,
        viewerRole: 'TEACHER',
        commentId: theirs.id,
        callerId: both,
        actor: actor(both, 'TEACHER'),
      })
    ).toMatchObject({ ok: true });
  });

  it('takes nothing from a pending member, an empty body or one too long', async () => {
    expect(await read(ids.pending, ids.pending)).toMatchObject({ canWrite: false, comments: [] });
    expect(await add(ids.pending, 'STUDENT', ids.pending, 'hello')).toMatchObject({
      ok: false,
      reason: 'pending',
    });
    expect(await add(ids.a, 'STUDENT', ids.a, '  \n ')).toMatchObject({
      ok: false,
      reason: 'empty',
    });
    expect(await add(ids.a, 'STUDENT', ids.a, { not: 'text' })).toMatchObject({
      ok: false,
      reason: 'empty',
    });
    expect(
      await add(ids.a, 'STUDENT', ids.a, 'x'.repeat(HANDIN_COMMENT_MAX_CHARS + 1))
    ).toMatchObject({ ok: false, reason: 'too_long' });
    expect(await add(ids.a, 'STUDENT', ids.a, 'x'.repeat(HANDIN_COMMENT_MAX_CHARS))).toMatchObject({
      ok: true,
    });
  });

  it('lets an owner delete what an assistant may not, and records it by id', async () => {
    const [question] = (await read(ids.a, ids.a))!.comments;
    const del = (callerId: string, role: 'OWNER' | 'ASSISTANT' | 'STUDENT', commentId: string) =>
      svc.deleteComment({
        classroomId: ids.x,
        assignmentId: ids.handin,
        commentId,
        callerId,
        actor: actor(callerId, role),
      });

    expect(await del(ids.assistant, 'ASSISTANT', question!.id)).toMatchObject({
      ok: false,
      reason: 'not_allowed',
    });
    // A comment of this classroom on another of its assignments is not found here.
    expect(
      await svc.deleteComment({
        classroomId: ids.x,
        assignmentId: ids.later,
        commentId: question!.id,
        callerId: ids.owner,
        actor: actor(ids.owner, 'OWNER'),
      })
    ).toMatchObject({ ok: false, reason: 'not_found' });
    expect(await del(ids.owner, 'OWNER', question!.id)).toMatchObject({ ok: true });
    // Gone: a second delete changes nothing and records nothing.
    expect(await del(ids.owner, 'OWNER', question!.id)).toMatchObject({
      ok: false,
      reason: 'not_found',
    });

    const rows = await prisma.auditLog.findMany({
      where: { classroom_id: ids.x, user_id: ids.owner, action: 'DELETE' },
    });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      resource_type: 'ASSIGNMENT_SUBMISSION',
      resource_id: question!.id,
    });
    expect(rows[0]!.data).toMatchObject({
      event: 'comment_deleted',
      assignment_id: ids.handin,
      student_id: ids.a,
      author_id: ids.a,
      body_length: SECRET.length,
      moderated: true,
    });
    expect(JSON.stringify(rows)).not.toContain(SECRET);

    // The author deletes their own.
    const own = (await read(ids.assistant, ids.a))!.comments.find(c => c.canDelete)!;
    expect(await del(ids.assistant, 'ASSISTANT', own.id)).toMatchObject({ ok: true });
  });

  it('caps a thread', async () => {
    const held = await prisma.assignmentSubmissionComment.count({
      where: { assignment_id: ids.handin, student_id: ids.b },
    });
    await prisma.assignmentSubmissionComment.createMany({
      data: Array.from({ length: HANDIN_COMMENTS_MAX_PER_THREAD - held }, () => ({
        classroom_id: ids.x,
        assignment_id: ids.handin,
        student_id: ids.b,
        author_id: ids.b,
        body: 'filler',
      })),
    });
    expect(await add(ids.b, 'STUDENT', ids.b, 'one more')).toMatchObject({
      ok: false,
      reason: 'thread_full',
    });
  });
});
