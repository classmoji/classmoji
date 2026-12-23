/**
 * The hand-in routes' own decisions, with the service faked (its rules run
 * against Postgres in `assignmentSubmission.integration.test.ts`):
 *
 *   - the grading page's writes name the page's assignment, so a hand-in of
 *     another assignment of the classroom is not graded from this page;
 *   - the student page freezes a graded hand-in without saying it is graded
 *     before release, and sends a pending student who needs no git account to
 *     their classes page to accept (a git classroom keeps its own copy).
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
vi.mock('antd', () => ({ Drawer: () => null, Input: {}, Switch: () => null, Tooltip: () => null }));

const grading = await import('../route');
const student = await import('../../student.$class.handins.$id/route');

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
    submission: {
      id: 'sub-1',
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
  const load = async (noGit: boolean, accepted: boolean, frozen = false) => {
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
    mocks.findOwn.mockResolvedValue(own(frozen));
    mocks.isAcceptedStudent.mockResolvedValue(accepted);
    return (await student.loader({
      request: new Request('http://localhost/student/intro/handins/a-1'),
      params: { class: 'intro', id: 'a-1' },
      url: new URL('http://localhost/student/intro/handins/a-1'),
      context: {},
    } as never)) as {
      canSubmit: boolean;
      whyNot: string | null;
      acceptLink: string | null;
      filesAvailable: boolean;
    };
  };

  it('freezes a graded hand-in with a message that does not say it is graded', async () => {
    const data = await load(true, true, true);

    expect(data.canSubmit).toBe(false);
    expect(data.whyNot).toBe(
      'This hand-in can no longer change. Ask your instructor if you need to update it.'
    );
    expect(data.whyNot).not.toMatch(/grade/i);
  });

  it('sends a pending student who needs no git account to their classes page', async () => {
    const data = await load(true, false);

    expect(data.canSubmit).toBe(false);
    expect(data.whyNot).toBe('Accept your invitation on your classes page to hand in work.');
    expect(data.acceptLink).toBe('/select-organization');
  });

  it('offers files only when this server can store them', async () => {
    expect((await load(true, true)).filesAvailable).toBe(true);
    mocks.handInFilesAvailable.mockReturnValueOnce(false);
    expect((await load(true, true)).filesAvailable).toBe(false);
  });

  it('keeps the class invitation copy where students use git', async () => {
    const data = await load(false, false);

    expect(data.whyNot).toBe('Accept your class invitation to hand in work.');
    expect(data.acceptLink).toBeNull();
  });
});
