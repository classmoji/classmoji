/**
 * The hand-in comment route's own decisions, with the service faked (its
 * rules run against Postgres in `assignmentSubmissionComment.integration.test.ts`):
 *
 *   - a student addresses their own thread only: a student id in the request
 *     is not read; the teaching team names the student;
 *   - a staff read of a student's thread writes one VIEW row, a person's own
 *     none;
 *   - nothing is written while viewing as someone (403), by a pending member
 *     (403) or by a non-member (the gate's refusal), and a read under View as
 *     or in a read-only classroom offers no write;
 *   - each refusal has its own status and a sentence.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  assertClassroomAccess: vi.fn(),
  listThread: vi.fn(),
  addComment: vi.fn(),
  deleteComment: vi.fn(),
  recordView: vi.fn(async (..._args: unknown[]) => {}),
  recordRefusal: vi.fn(async (..._args: unknown[]) => {}),
  canMutate: vi.fn(() => true),
}));

vi.mock('@classmoji/services', () => ({
  ClassmojiService: {
    assignmentSubmissionComment: {
      listThread: mocks.listThread,
      addComment: mocks.addComment,
      deleteComment: mocks.deleteComment,
    },
  },
}));
vi.mock('@classmoji/auth/refusal-audit', () => ({
  recordMutationRefusal: async () => {},
  recordRefusal: mocks.recordRefusal,
}));
vi.mock('~/utils/helpers', () => ({
  assertClassroomAccess: mocks.assertClassroomAccess,
  assertClassroomMutationAllowed: () => {},
}));
vi.mock('~/utils/auditActor.server', () => ({
  auditActor: async (_request: Request, _gate: unknown, tool: string) => ({ tool }),
}));
vi.mock('~/utils/viewAudit.server', () => ({ recordView: mocks.recordView }));
vi.mock('~/utils/mutationRefusal.server', () => ({ canMutate: mocks.canMutate }));

const route = await import('../../api.handin-comments.$class.$assignmentId/route');

const CLASSROOM = { id: 'class-x', slug: 'intro', status: 'ACTIVE' };
const URL_ = 'http://localhost/api/handin-comments/intro/a-1';

const as = (role: string, userId: string, impersonatedBy: string | null = null) =>
  mocks.assertClassroomAccess.mockResolvedValue({
    userId,
    classroom: CLASSROOM,
    membership: { role, has_accepted_invite: true },
    impersonatedBy,
  });

const get = (query = '') =>
  route.loader({
    request: new Request(`${URL_}${query}`),
    params: { class: 'intro', assignmentId: 'a-1' },
    url: new URL(`${URL_}${query}`),
    context: {},
  } as never) as Promise<Response>;

const post = (body: unknown, method = 'POST') =>
  route.action({
    request: new Request(URL_, {
      method,
      ...(method === 'POST'
        ? {
            body: typeof body === 'string' ? body : JSON.stringify(body),
            headers: { 'content-type': 'application/json' },
          }
        : {}),
    }),
    params: { class: 'intro', assignmentId: 'a-1' },
    url: new URL(URL_),
    context: {},
  } as never) as Promise<Response>;

const comment = (id: string, canDelete: boolean) => ({
  id,
  body: 'hello',
  createdAt: new Date('2026-01-01T00:00:00Z'),
  author: { id: 'stu-1', name: 'Stu', image: null },
  fromStaff: false,
  canDelete,
});

const thread = (studentId: string, isOwn: boolean) => ({
  assignmentId: 'a-1',
  studentId,
  teamId: null as string | null,
  isOwn,
  canWrite: true,
  comments: [comment('c-1', true)],
});

beforeEach(() => {
  vi.clearAllMocks();
  mocks.canMutate.mockReturnValue(true);
});

describe('reading a thread', () => {
  it('gives a student their own thread, whatever student the request names, with no VIEW row', async () => {
    as('STUDENT', 'stu-1');
    mocks.listThread.mockResolvedValue(thread('stu-1', true));

    const res = await get('?student=stu-2');

    expect(res.status).toBe(200);
    expect(mocks.listThread).toHaveBeenCalledWith({
      classroomId: 'class-x',
      assignmentId: 'a-1',
      ownerId: 'stu-1',
      viewerId: 'stu-1',
      viewerRole: 'STUDENT',
    });
    expect(await res.json()).toMatchObject({
      ok: true,
      thread: {
        studentId: 'stu-1',
        teamId: null,
        canWrite: true,
        comments: [{ id: 'c-1', canDelete: true }],
      },
    });
    expect(mocks.recordView).not.toHaveBeenCalled();
  });

  it('gives the teaching team the student they name, and records the read', async () => {
    as('ASSISTANT', 'ta-1');
    mocks.listThread.mockResolvedValue(thread('stu-2', false));

    const res = await get('?student=stu-2');

    expect(res.status).toBe(200);
    expect(mocks.listThread).toHaveBeenCalledWith(
      expect.objectContaining({ classroomId: 'class-x', ownerId: 'stu-2', viewerId: 'ta-1' })
    );
    expect(mocks.recordView).toHaveBeenCalledTimes(1);
    expect(mocks.recordView.mock.calls[0]![2]).toEqual({
      resourceType: 'ASSIGNMENT_SUBMISSION',
      tool: 'web:handins.comments',
      data: { assignment_id: 'a-1', student_id: 'stu-2', count: 1 },
    });
  });

  it("records a staff read of a team's thread by the team, and a member's own read not at all", async () => {
    as('TEACHER', 'teacher-1');
    mocks.listThread.mockResolvedValue({
      ...thread('ignored', false),
      studentId: null,
      teamId: 'team-1',
    });
    const res = await get('?student=team-1');
    expect(mocks.listThread).toHaveBeenCalledWith(
      expect.objectContaining({ ownerId: 'team-1', viewerId: 'teacher-1' })
    );
    expect(await res.json()).toMatchObject({ thread: { studentId: null, teamId: 'team-1' } });
    expect(mocks.recordView.mock.calls[0]![2]).toEqual({
      resourceType: 'ASSIGNMENT_SUBMISSION',
      tool: 'web:handins.comments',
      data: { assignment_id: 'a-1', team_id: 'team-1', count: 1 },
    });

    vi.clearAllMocks();
    mocks.canMutate.mockReturnValue(true);
    as('STUDENT', 'stu-1');
    mocks.listThread.mockResolvedValue({
      ...thread('ignored', true),
      studentId: null,
      teamId: 'team-1',
    });
    // A student names no thread: theirs is found from the session.
    await get('?student=team-2');
    expect(mocks.listThread).toHaveBeenCalledWith(
      expect.objectContaining({ ownerId: 'stu-1', viewerId: 'stu-1' })
    );
    expect(mocks.recordView).not.toHaveBeenCalled();
  });

  it('answers a thread the service does not give as missing, with no VIEW row', async () => {
    as('TEACHER', 'teacher-1');
    mocks.listThread.mockResolvedValue(null);

    expect((await get('?student=someone-in-class-y')).status).toBe(404);
    expect(mocks.recordView).not.toHaveBeenCalled();
  });

  it('offers no write while viewing as someone or in a read-only classroom', async () => {
    as('STUDENT', 'stu-1', 'admin-1');
    mocks.listThread.mockResolvedValue(thread('stu-1', true));
    expect(await (await get()).json()).toMatchObject({
      thread: { canWrite: false, comments: [{ canDelete: false }] },
    });

    as('STUDENT', 'stu-1');
    mocks.canMutate.mockReturnValue(false);
    expect(await (await get()).json()).toMatchObject({
      thread: { canWrite: false, comments: [{ canDelete: false }] },
    });
  });

  it("answers a non-member with the gate's refusal and reads nothing", async () => {
    mocks.assertClassroomAccess.mockRejectedValue(new Response('Forbidden', { status: 403 }));

    await expect(get()).rejects.toMatchObject({ status: 403 });
    await expect(post({ intent: 'add', body: 'hi' })).rejects.toMatchObject({ status: 403 });
    expect(mocks.listThread).not.toHaveBeenCalled();
    expect(mocks.addComment).not.toHaveBeenCalled();
    expect(mocks.assertClassroomAccess).toHaveBeenCalledWith(
      expect.objectContaining({
        classroomSlug: 'intro',
        allowedRoles: ['OWNER', 'TEACHER', 'ASSISTANT', 'STUDENT'],
      })
    );
  });
});

describe('writing to a thread', () => {
  it("adds a student's comment to their own thread, whatever student the body names", async () => {
    as('STUDENT', 'stu-1');
    mocks.addComment.mockResolvedValue({ ok: true, comment: comment('c-2', true), audit: {} });

    const res = await post({ intent: 'add', body: 'a question', studentId: 'stu-2' });

    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, comment: { id: 'c-2' } });
    expect(mocks.addComment).toHaveBeenCalledWith({
      classroomId: 'class-x',
      assignmentId: 'a-1',
      ownerId: 'stu-1',
      authorId: 'stu-1',
      viewerRole: 'STUDENT',
      body: 'a question',
      actor: { tool: 'web:handins.comment' },
    });
  });

  it('adds a staff comment to the thread of the student named', async () => {
    as('TEACHER', 'teacher-1');
    mocks.addComment.mockResolvedValue({ ok: true, comment: comment('c-3', true), audit: {} });

    await post({ intent: 'add', body: 'an answer', studentId: 'stu-2' });

    expect(mocks.addComment).toHaveBeenCalledWith(
      expect.objectContaining({ ownerId: 'stu-2', authorId: 'teacher-1' })
    );
  });

  it('deletes by comment id, for the session user', async () => {
    as('STUDENT', 'stu-1');
    mocks.deleteComment.mockResolvedValue({ ok: true, audit: {} });

    const res = await post({ intent: 'delete', commentId: 'c-1', callerId: 'owner-1' });

    expect(res.status).toBe(200);
    expect(mocks.deleteComment).toHaveBeenCalledWith({
      classroomId: 'class-x',
      assignmentId: 'a-1',
      commentId: 'c-1',
      callerId: 'stu-1',
      viewerRole: 'STUDENT',
      actor: { tool: 'web:handins.comment_delete' },
    });
  });

  it('writes nothing while viewing as someone, and records the refusal', async () => {
    as('STUDENT', 'stu-1', 'admin-1');

    for (const body of [
      { intent: 'add', body: 'hi' },
      { intent: 'delete', commentId: 'c-1' },
    ]) {
      const res = await post(body);
      expect(res.status).toBe(403);
      expect(await res.json()).toMatchObject({
        ok: false,
        error: expect.stringMatching(/viewing as/),
      });
    }
    expect(mocks.recordRefusal).toHaveBeenCalledTimes(2);
    expect(mocks.recordRefusal.mock.calls[0]![2]).toEqual({
      tool: 'web:handins.comment',
      reason: 'impersonating',
    });
    expect(mocks.addComment).not.toHaveBeenCalled();
    expect(mocks.deleteComment).not.toHaveBeenCalled();
  });

  it('refuses a pending member', async () => {
    as('STUDENT', 'stu-1');
    mocks.addComment.mockResolvedValue({ ok: false, reason: 'pending', audit: {} });

    const res = await post({ intent: 'add', body: 'hi' });

    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({
      ok: false,
      error: 'Accept your class invitation to comment.',
    });
  });

  it('refuses another method, a body that is not JSON, one too large and an unknown intent', async () => {
    as('STUDENT', 'stu-1');

    expect((await post(null, 'DELETE')).status).toBe(405);
    expect((await post('not json')).status).toBe(400);
    expect((await post('[]')).status).toBe(400);
    expect((await post({ intent: 'add', body: 'x'.repeat(20_000) })).status).toBe(400);
    expect((await post({ intent: 'purge' })).status).toBe(400);
    expect(mocks.addComment).not.toHaveBeenCalled();
    expect(mocks.deleteComment).not.toHaveBeenCalled();
  });

  it.each([
    ['not_found', 404],
    ['pending', 403],
    ['empty', 400],
    ['too_long', 400],
    ['thread_full', 409],
    ['not_allowed', 403],
  ])('answers %s with %i and a sentence', async (reason, status) => {
    as('ASSISTANT', 'ta-1');
    mocks.addComment.mockResolvedValue({ ok: false, reason, audit: {} });

    const res = await post({ intent: 'add', body: 'hi', studentId: 'stu-2' });

    expect(res.status).toBe(status);
    const body = (await res.json()) as { ok: boolean; error: string };
    expect(body.ok).toBe(false);
    expect(body.error.length).toBeGreaterThan(10);
  });
});
