/**
 * The hand-in routes' own decisions, with the service faked (its rules run
 * against Postgres in `assignmentSubmission.integration.test.ts`):
 *
 *   - the grading page's writes name the page's assignment, so a hand-in of
 *     another assignment of the classroom is not graded from this page;
 *   - the student page freezes a graded hand-in without saying it is graded
 *     before release, and sends a pending student who needs no git account to
 *     their classes page to accept (a git classroom keeps its own copy);
 *   - the student's submission names uploads by id for the session user, and
 *     the upload route starts one for the session user only, never while
 *     viewing as the student, answering each refusal with its own status.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  assertClassroomAccess: vi.fn(),
  requireStudentAccess: vi.fn(),
  setGrade: vi.fn(),
  setFeedback: vi.fn(),
  setLateOverride: vi.fn(),
  findOwn: vi.fn(),
  isAcceptedStudent: vi.fn(),
  handInFilesAvailable: vi.fn(() => true),
  submitOwn: vi.fn(),
  startUpload: vi.fn(),
}));

vi.mock('@classmoji/services', () => ({
  ClassmojiService: {
    assignmentSubmission: {
      setGrade: mocks.setGrade,
      setFeedback: mocks.setFeedback,
      setLateOverride: mocks.setLateOverride,
      findOwn: mocks.findOwn,
      isAcceptedStudent: mocks.isAcceptedStudent,
      handInFilesAvailable: mocks.handInFilesAvailable,
      submitOwn: mocks.submitOwn,
      startUpload: mocks.startUpload,
    },
    studentCoursework: { linkedMaterials: async () => new Map() },
  },
}));
vi.mock('@classmoji/auth/refusal-audit', () => ({
  recordMutationRefusal: async () => {},
  recordRefusal: async () => {},
}));
vi.mock('~/utils/helpers', () => ({
  assertClassroomAccess: mocks.assertClassroomAccess,
  assertClassroomMutationAllowed: () => {},
  requireStudentAccess: mocks.requireStudentAccess,
}));
vi.mock('~/utils/routeAuth.server', () => ({ requireClassroomTeachingTeam: vi.fn() }));
vi.mock('~/utils/auditActor.server', () => ({ auditActor: async () => ({ tool: 'test' }) }));
vi.mock('~/utils/viewAudit.server', () => ({ recordView: async () => {} }));
vi.mock('~/utils/mutationRefusal.server', () => ({ canMutate: () => true }));
vi.mock('~/utils/courseworkMaterials.server', () => ({ courseworkMaterials: () => [] }));
vi.mock('~/components/features/grading/GradesReleasedControl', () => ({ default: () => null }));
vi.mock('~/components/features/assignments/CourseworkMaterials', () => ({ default: () => null }));
vi.mock('~/components/ui/display/Emoji', () => ({ default: () => null }));
vi.mock('~/components/features/media/mediaUploadOptions', () => ({ formatBytes: String }));
vi.mock('antd', () => ({ Input: {}, Select: () => null, Switch: () => null }));

const grading = await import('../route');
const student = await import('../../student.$class.handins.$id/route');
const uploadRoute = await import('../../api.handin-upload.$class.$assignmentId/route');

const CLASSROOM = { id: 'class-x', slug: 'intro', status: 'ACTIVE' };

const gradeAction = (intent: string, body: Record<string, unknown>) =>
  grading.action({
    request: new Request(`http://localhost/admin/intro/handins/a-page?/${intent}`, {
      method: 'POST',
      body: JSON.stringify(body),
      headers: { 'content-type': 'application/json' },
    }),
    params: { class: 'intro', id: 'a-page' },
    url: new URL(`http://localhost/admin/intro/handins/a-page?/${intent}`),
    context: {},
  } as never) as Promise<unknown>;

beforeEach(() => {
  vi.clearAllMocks();
  mocks.assertClassroomAccess.mockResolvedValue({
    userId: 'teacher-1',
    classroom: CLASSROOM,
    membership: { role: 'TEACHER' },
    impersonatedBy: null,
  });
  for (const fn of [mocks.setGrade, mocks.setFeedback, mocks.setLateOverride]) {
    fn.mockResolvedValue({ ok: true, changed: true, audit: {} });
  }
});

describe("the grading page's writes", () => {
  it("name the page's assignment, with the hand-in id from the body", async () => {
    await gradeAction('grade', { submissionId: 'sub-1', emoji: 'star' });
    await gradeAction('feedback', { submissionId: 'sub-1', feedback: 'ok' });
    await gradeAction('lateOverride', { submissionId: 'sub-1', value: true });

    for (const fn of [mocks.setGrade, mocks.setFeedback, mocks.setLateOverride]) {
      expect(fn).toHaveBeenCalledWith(
        expect.objectContaining({
          classroomId: 'class-x',
          submissionId: 'sub-1',
          assignmentId: 'a-page',
        })
      );
    }
  });

  it('answers a hand-in of another assignment as missing', async () => {
    mocks.setGrade.mockResolvedValue({ ok: false, reason: 'not_found', audit: {} });

    const res = (await gradeAction('grade', {
      submissionId: 'sub-other',
      emoji: 'star',
    })) as Response;

    expect(res.status).toBe(404);
  });
});

describe("the student's hand-in page", () => {
  const own = (frozen: boolean) => ({
    assignment: {
      id: 'a-1',
      title: 'Essay',
      description: '',
      studentDeadline: null,
      gradesReleased: false,
    },
    extensionHours: 0,
    team: null as { id: string; name: string; members: { id: string; name: string }[] } | null,
    noTeam: false,
    submission: {
      id: 'sub-1',
      submittedBy: null,
      body: 'mine',
      submittedAt: new Date(),
      firstSubmittedAt: new Date(),
      submitCount: 1,
      lateHours: 0,
      isLateOverride: false,
      frozen,
      gradeEmoji: null,
      feedback: null,
      files: [],
    },
  });
  const load = async (noGit: boolean, accepted: boolean, frozen = false, noTeam = false) => {
    mocks.requireStudentAccess.mockResolvedValue({
      userId: 'stu-1',
      classroom: {
        ...CLASSROOM,
        students_use_git: !noGit,
        git_organization: { provider: 'GITHUB' },
      },
      membership: { role: 'STUDENT' },
      impersonatedBy: null,
    });
    mocks.findOwn.mockResolvedValue(
      noTeam ? { ...own(frozen), noTeam: true, submission: null } : own(frozen)
    );
    mocks.isAcceptedStudent.mockResolvedValue(accepted);
    return (await student.loader({
      request: new Request('http://localhost/student/intro/handins/a-1'),
      params: { class: 'intro', id: 'a-1' },
      url: new URL('http://localhost/student/intro/handins/a-1'),
      context: {},
    } as never)) as {
      canSubmit: boolean;
      canComment: boolean;
      whyNot: string | null;
      acceptLink: string | null;
      filesAvailable: boolean;
    };
  };

  it('freezes a graded hand-in with a message that does not say it is graded', async () => {
    const data = await load(true, true, true);

    expect(data.canSubmit).toBe(false);
    expect(data.whyNot).toBe(
      'This submission can no longer change. Ask your instructor if you need to update it.'
    );
    expect(data.whyNot).not.toMatch(/grade/i);
  });

  it('sends a pending student who needs no git account to their classes page', async () => {
    const data = await load(true, false);

    expect(data.canSubmit).toBe(false);
    expect(data.whyNot).toBe('Accept your invitation on your classes page to submit work.');
    expect(data.acceptLink).toBe('/select-organization');
  });

  it('lets a student with no team on a team assignment neither submit nor comment, and says why', async () => {
    const data = await load(true, true, false, true);

    expect(data.canSubmit).toBe(false);
    expect(data.canComment).toBe(false);
    expect(data.whyNot).toBe(
      "You're not on a team for this assignment yet. Ask your instructor to add you to one."
    );
    // A student on a team submits and comments as usual.
    expect(await load(true, true)).toMatchObject({
      canSubmit: true,
      canComment: true,
      whyNot: null,
    });
  });

  it('answers a hand-in from a student with no team with that reason', async () => {
    mocks.requireStudentAccess.mockResolvedValue({
      userId: 'stu-1',
      classroom: {
        ...CLASSROOM,
        students_use_git: false,
        git_organization: { provider: 'GITHUB' },
      },
      membership: { role: 'STUDENT' },
      impersonatedBy: null,
    });
    mocks.submitOwn.mockResolvedValue({ ok: false, reason: 'no_team' });
    const form = new FormData();
    form.append('body', 'ours');
    const res = (await student.action({
      request: new Request('http://localhost/student/intro/handins/a-1', {
        method: 'POST',
        body: form,
      }),
      params: { class: 'intro', id: 'a-1' },
      url: new URL('http://localhost/student/intro/handins/a-1'),
      context: {},
    } as never)) as Response;
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ ok: false, error: expect.stringMatching(/team/i) });
  });

  it('offers files only when this server can store them', async () => {
    expect((await load(true, true)).filesAvailable).toBe(true);
    mocks.handInFilesAvailable.mockReturnValueOnce(false);
    expect((await load(true, true)).filesAvailable).toBe(false);
  });

  it('keeps the class invitation copy where students use git', async () => {
    const data = await load(false, false);

    expect(data.whyNot).toBe('Accept your class invitation to submit work.');
    expect(data.acceptLink).toBeNull();
  });

  const asStudent = (impersonatedBy: string | null = null) =>
    mocks.requireStudentAccess.mockResolvedValue({
      userId: 'stu-1',
      classroom: { ...CLASSROOM, students_use_git: false },
      membership: { role: 'STUDENT' },
      impersonatedBy,
    });

  it('submits the uploads named, for the session user', async () => {
    asStudent();
    mocks.submitOwn.mockResolvedValue({ ok: true, lateHours: 0 });
    const form = new FormData();
    form.set('body', 'notes');
    form.append('keep', 'file-1');
    form.append('upload', 'up-1');
    form.append('upload', 'up-2');
    // A student id in the body is not read.
    form.set('studentId', 'someone-else');

    const out = await student.action({
      request: new Request('http://localhost/student/intro/handins/a-1', {
        method: 'POST',
        body: form,
      }),
      params: { class: 'intro', id: 'a-1' },
      url: new URL('http://localhost/student/intro/handins/a-1'),
      context: {},
    } as never);

    expect(out).toEqual({ ok: true, message: 'Submitted' });
    expect(mocks.submitOwn).toHaveBeenCalledWith(
      expect.objectContaining({
        classroomId: 'class-x',
        assignmentId: 'a-1',
        studentId: 'stu-1',
        body: 'notes',
        keepFileIds: ['file-1'],
        uploadIds: ['up-1', 'up-2'],
      })
    );
  });

  it('answers a submit after the session ended as data, so the page keeps what it holds', async () => {
    const submit = () =>
      student.action({
        request: new Request('http://localhost/student/intro/handins/a-1', {
          method: 'POST',
          body: new FormData(),
        }),
        params: { class: 'intro', id: 'a-1' },
        url: new URL('http://localhost/student/intro/handins/a-1'),
        context: {},
      } as never);

    mocks.requireStudentAccess.mockRejectedValue(new Response('Unauthorized', { status: 401 }));
    expect(await submit()).toMatchObject({
      data: { ok: false, error: expect.stringMatching(/Copy your notes, .* in another tab\.$/) },
      init: { status: 401 },
    });

    // Any other refusal is the gate's own.
    mocks.requireStudentAccess.mockRejectedValue(new Response('Forbidden', { status: 403 }));
    await expect(submit()).rejects.toMatchObject({ status: 403 });
    expect(mocks.submitOwn).not.toHaveBeenCalled();
  });

  it('answers an upload that did not finish as a conflict', async () => {
    asStudent();
    mocks.submitOwn.mockResolvedValue({ ok: false, reason: 'upload_missing' });
    const form = new FormData();
    form.append('upload', 'up-1');

    const res = (await student.action({
      request: new Request('http://localhost/student/intro/handins/a-1', {
        method: 'POST',
        body: form,
      }),
      params: { class: 'intro', id: 'a-1' },
      url: new URL('http://localhost/student/intro/handins/a-1'),
      context: {},
    } as never)) as Response;

    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ ok: false, error: expect.stringMatching(/upload/i) });
  });
});

describe('the size of a grading request', () => {
  it('is refused past its cap', async () => {
    const long = 'a'.repeat(65 * 1024);
    const feedback = (await gradeAction('feedback', { submissionId: 's-1', feedback: long })) as {
      status?: number;
    } & Response;
    expect(feedback.status).toBe(413);
    expect(JSON.stringify(await feedback.json())).toMatch(/at most 10,000 characters/);
    expect(mocks.setFeedback).not.toHaveBeenCalled();
  });
});

describe('starting an upload', () => {
  const start = (body: unknown, method = 'POST') =>
    uploadRoute.action({
      request: new Request('http://localhost/api/handin-upload/intro/a-1', {
        method,
        ...(method === 'POST'
          ? {
              body: typeof body === 'string' ? body : JSON.stringify(body),
              headers: { 'content-type': 'application/json' },
            }
          : {}),
      }),
      params: { class: 'intro', assignmentId: 'a-1' },
      url: new URL('http://localhost/api/handin-upload/intro/a-1'),
      context: {},
    } as never) as Promise<Response>;
  const asStudent = (impersonatedBy: string | null = null) =>
    mocks.requireStudentAccess.mockResolvedValue({
      userId: 'stu-1',
      classroom: { ...CLASSROOM, students_use_git: false },
      membership: { role: 'STUDENT' },
      impersonatedBy,
    });

  it('reserves the file for the session user and answers where to put it', async () => {
    asStudent();
    mocks.startUpload.mockResolvedValue({
      ok: true,
      uploadId: 'up-1',
      uploadUrl: 'https://bucket.example/signed',
      expiresAt: new Date(),
    });

    const res = await start({
      filename: 'project.zip',
      contentType: 'application/zip',
      sizeBytes: 1234,
      studentId: 'someone-else',
      classroomId: 'class-y',
    });

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      ok: true,
      uploadId: 'up-1',
      uploadUrl: 'https://bucket.example/signed',
    });
    expect(mocks.startUpload).toHaveBeenCalledWith({
      classroomId: 'class-x',
      assignmentId: 'a-1',
      studentId: 'stu-1',
      filename: 'project.zip',
      contentType: 'application/zip',
      sizeBytes: 1234,
    });
  });

  it('starts nothing while viewing as the student, or for another method', async () => {
    asStudent('admin-1');
    expect((await start({ filename: 'a', sizeBytes: 1 })).status).toBe(403);
    asStudent();
    expect((await start(null, 'DELETE')).status).toBe(405);
    expect((await start('not json')).status).toBe(400);
    expect((await start({ filename: 'a'.repeat(17 * 1024), sizeBytes: 1 })).status).toBe(413);
    expect(mocks.startUpload).not.toHaveBeenCalled();
  });

  it('hands a size that is not a number to the service as no size', async () => {
    asStudent();
    mocks.startUpload.mockResolvedValue({ ok: false, reason: 'file_too_large' });

    const res = await start({ filename: 'a.txt', sizeBytes: '12' });

    expect(res.status).toBe(400);
    expect(mocks.startUpload.mock.calls[0]![0].sizeBytes).toBeNaN();
  });

  it.each([
    ['not_found', 404],
    ['not_student', 400],
    ['graded', 409],
    ['classroom_full', 413],
    ['too_many_uploads', 429],
    ['storage_not_configured', 503],
  ])('answers %s with %i and a sentence', async (reason, status) => {
    asStudent();
    mocks.startUpload.mockResolvedValue({ ok: false, reason });

    const res = await start({ filename: 'a.txt', sizeBytes: 5 });

    expect(res.status).toBe(status);
    const body = (await res.json()) as { ok: boolean; error: string };
    expect(body.ok).toBe(false);
    expect(body.error.length).toBeGreaterThan(10);
    // A graded submission is not called graded before release.
    expect(body.error).not.toMatch(/grade/i);
  });
});
