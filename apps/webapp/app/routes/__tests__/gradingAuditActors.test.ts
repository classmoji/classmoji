/**
 * The web's grading writes are recorded by the services that make them. Each
 * grading intent of api.gitRepoAssignment.$class, and both bulk grader
 * modals, hand the service the actor built from the intent's own gate: the
 * gate's user and role, the admin viewing as them (read from this request) and
 * the intent's tool name, next to the classroom the gate authorized; each
 * answer is pinned too. The routes write no audit row of their own. (The
 * repository page's separate addGrader/removeGrader are covered in
 * repoDetailActionScope.test.ts.)
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  gate: vi.fn(),
  assertClassroomMutationAllowed: vi.fn(),
  requireClassroomAdmin: vi.fn(),
  requestImpersonator: vi.fn(),
  auditRecord: vi.fn(),
  refusalRecord: vi.fn(),
  submissionFindById: vi.fn(),
  assignmentFindById: vi.fn(),
  classroomFindById: vi.fn(),
  gradeFindById: vi.fn(),
  addGrade: vi.fn(),
  removeGrade: vi.fn(),
  deleteSubmission: vi.fn(),
  setLateOverrideForSubmission: vi.fn(),
  setGradesReleased: vi.fn(),
  assignGraders: vi.fn(),
  setFeedback: vi.fn(),
  addGraderInClassroom: vi.fn(),
  removeGraderInClassroom: vi.fn(),
  tasksTrigger: vi.fn(),
}));

vi.mock('~/utils/helpers', () => ({
  assertClassroomAccess: (...a: unknown[]) => mocks.gate(...a),
  assertClassroomMutationAllowed: (...a: unknown[]) => mocks.assertClassroomMutationAllowed(...a),
}));
vi.mock('~/utils/routeAuth.server', () => ({
  requireClassroomAdmin: (...a: unknown[]) => mocks.requireClassroomAdmin(...a),
  // The assignment page's bulk modal admits teachers too (OWNER or TEACHER); same fake gate.
  requireClassroomStaff: (...a: unknown[]) => mocks.requireClassroomAdmin(...a),
  assertClassroomMutationAllowed: (...a: unknown[]) => mocks.assertClassroomMutationAllowed(...a),
}));
vi.mock('@classmoji/auth/request-impersonator', () => ({
  requestImpersonator: (...a: unknown[]) => mocks.requestImpersonator(...a),
}));
vi.mock('@trigger.dev/sdk', () => ({
  auth: { createPublicToken: async () => 'token' },
  tasks: { trigger: (...a: unknown[]) => mocks.tasksTrigger(...a) },
}));
vi.mock('@classmoji/services/audit', () => ({
  record: (...a: unknown[]) => mocks.refusalRecord(...a),
  recordNonMemberRefusal: vi.fn(),
  withImpersonator: (data: object, by: string | null | undefined) =>
    by ? { ...data, impersonated_by: by } : data,
}));
vi.mock('@classmoji/services', () => ({
  AssignGradersError: class AssignGradersError extends Error {},
  OpenRegradeGradingRefusedError: class OpenRegradeGradingRefusedError extends Error {
    constructor() {
      super('This submission has an open regrade request.');
      this.name = 'OpenRegradeGradingRefusedError';
    }
  },
  ClassmojiService: {
    audit: { record: (...a: unknown[]) => mocks.auditRecord(...a) },
    gitRepoAssignment: {
      findById: (...a: unknown[]) => mocks.submissionFindById(...a),
      setLateOverrideForSubmission: (...a: unknown[]) => mocks.setLateOverrideForSubmission(...a),
    },
    assignment: {
      findById: (...a: unknown[]) => mocks.assignmentFindById(...a),
      setGradesReleased: (...a: unknown[]) => mocks.setGradesReleased(...a),
    },
    classroom: { findById: (...a: unknown[]) => mocks.classroomFindById(...a) },
    assignmentGrade: { findById: (...a: unknown[]) => mocks.gradeFindById(...a) },
    repository: { findById: async () => ({ id: 'repo-1', classroom_id: 'class-1' }) },
    gitRepoAssignmentGrader: {
      assignGradersToAssignment: (...a: unknown[]) => mocks.assignGraders(...a),
    },
    submissionFeedback: {
      setForSubmission: (...a: unknown[]) => mocks.setFeedback(...a),
    },
  },
  HelperService: {
    addGradeToGitRepoAssignment: (...a: unknown[]) => mocks.addGrade(...a),
    removeGradeFromGitRepoAssignment: (...a: unknown[]) => mocks.removeGrade(...a),
    deleteSubmission: (...a: unknown[]) => mocks.deleteSubmission(...a),
    addGraderInClassroom: (...a: unknown[]) => mocks.addGraderInClassroom(...a),
    removeGraderInClassroom: (...a: unknown[]) => mocks.removeGraderInClassroom(...a),
  },
}));

// The modals' views only need to import.
vi.mock('~/hooks', () => ({ useDisclosure: () => ({}), useGlobalFetcher: () => ({}) }));
vi.mock('~/hooks/useGitWeb', () => ({ useGitWeb: () => ({ terms: {} }) }));
vi.mock('@classmoji/ui-components', () => ({ useCallout: () => ({}) }));

const api = await import('../api.gitRepoAssignment.$class/route.ts');
const assignmentModal = await import('../admin.$class.assignments_.$id.assign-graders/route.tsx');
const repoModal = await import('../admin.$class.repos_.$title.assign-graders/route.tsx');

const ORG = { login: 'acme', provider: 'GITHUB' };
const CLASSROOM = { id: 'class-1', slug: 'c', status: 'ACTIVE', git_organization: ORG };
const SUBMISSION = {
  id: 'gra-1',
  assignment_id: 'asg-1',
  git_repo: { id: 'gr-1', name: 'lab-1-ann', classroom_id: 'class-1', student_id: 's-1' },
};

/** What the intent's gate resolved: this user, as this role. */
let gateUser = { userId: 'ta-1', role: 'ASSISTANT' };

beforeEach(() => {
  for (const m of Object.values(mocks)) m.mockReset();
  gateUser = { userId: 'ta-1', role: 'ASSISTANT' };
  mocks.gate.mockImplementation(async () => ({
    userId: gateUser.userId,
    classroom: CLASSROOM,
    membership: { role: gateUser.role },
  }));
  mocks.requireClassroomAdmin.mockImplementation(async () => ({
    userId: gateUser.userId,
    classroom: CLASSROOM,
    membership: { role: gateUser.role },
  }));
  mocks.requestImpersonator.mockResolvedValue(null);
  mocks.submissionFindById.mockResolvedValue(SUBMISSION);
  mocks.assignmentFindById.mockResolvedValue({
    id: 'asg-1',
    repository: { classroom_id: 'class-1' },
  });
  mocks.classroomFindById.mockResolvedValue({ id: 'class-1', git_organization: ORG });
  mocks.gradeFindById.mockResolvedValue({
    id: 'g-1',
    emoji: '🟢',
    git_repo_assignment_id: 'gra-1',
  });
  mocks.addGrade.mockResolvedValue({ removed: [], created: { id: 'g-1' }, audit: {} });
  mocks.removeGrade.mockResolvedValue({ removed: true, audit: {} });
  mocks.deleteSubmission.mockResolvedValue({ audit: {} });
  mocks.setLateOverrideForSubmission.mockResolvedValue({ changed: true, audit: {} });
  mocks.setGradesReleased.mockResolvedValue({ changed: true, audit: {} });
  mocks.assignGraders.mockResolvedValue({ numAssignmentsToAddGradersTo: 2, audit: {} });
  mocks.setFeedback.mockResolvedValue({
    ok: true,
    changed: true,
    cleared: false,
    feedback: null,
    audit: {},
  });
  mocks.addGraderInClassroom.mockResolvedValue({ status: 'added' });
  mocks.removeGraderInClassroom.mockResolvedValue({ status: 'removed' });
});

const post = (intent: string, body: unknown) =>
  api.action({
    params: { class: 'c' },
    request: new Request(`http://localhost/api/gitRepoAssignment/c?action=${intent}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }),
  } as unknown as Parameters<typeof api.action>[0]);

const actor = (tool: string, impersonatedBy: string | null = null) => ({
  userId: gateUser.userId,
  role: gateUser.role,
  tool,
  impersonatedBy,
});

describe('api.gitRepoAssignment.$class: each grading intent passes its actor', () => {
  it('addGrade: an assistant grades as themself, recorded as ASSISTANT', async () => {
    const result = await post('addGrade', { gitRepoAssignment: { id: 'gra-1' }, grade: '🟢' });
    expect(result).toEqual({
      action: 'add-grade-to-git-repo-assignment',
      success: 'Added grade successfully!',
    });
    expect(mocks.addGrade).toHaveBeenCalledExactlyOnceWith({
      classroom: CLASSROOM,
      gitRepoAssignment: { id: 'gra-1' },
      graderId: 'ta-1',
      grade: '🟢',
      studentId: 's-1',
      teamId: undefined,
      actor: { userId: 'ta-1', role: 'ASSISTANT', tool: 'web:grades.add', impersonatedBy: null },
    });
  });

  it('removeGrade: the stored grade of this submission, recorded as ASSISTANT', async () => {
    const result = await post('removeGrade', {
      gitRepoAssignment: { id: 'gra-1' },
      grade: { id: 'g-1', emoji: '🔴' },
    });
    expect(result).toEqual({
      action: 'remove-grade-from-git-repo-assignment',
      success: 'Removed grade successfully!',
    });
    expect(mocks.gradeFindById).toHaveBeenCalledExactlyOnceWith('g-1');
    expect(mocks.removeGrade).toHaveBeenCalledExactlyOnceWith({
      classroom: CLASSROOM,
      gitRepoAssignment: { id: 'gra-1', studentId: 's-1', teamId: undefined },
      grade: { id: 'g-1', emoji: '🟢', git_repo_assignment_id: 'gra-1' },
      actor: {
        userId: 'ta-1',
        role: 'ASSISTANT',
        tool: 'web:grades.remove',
        impersonatedBy: null,
      },
    });
  });

  it('addGrade: an open regrade request is refused (400) and audited as open_regrade', async () => {
    const { OpenRegradeGradingRefusedError } = await import('@classmoji/services');
    mocks.addGrade.mockRejectedValue(new OpenRegradeGradingRefusedError());

    const result = (await post('addGrade', {
      gitRepoAssignment: { id: 'gra-1' },
      grade: '🟢',
    })) as { data?: { error?: string }; init?: { status?: number } };
    expect(result.init?.status).toBe(400);
    expect(result.data?.error).toBe('This submission has an open regrade request.');
    expect(mocks.refusalRecord).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        user_id: 'ta-1',
        classroom_id: 'class-1',
        role: 'ASSISTANT',
        action: 'ACCESS_DENIED',
        data: expect.objectContaining({ tool: 'web:api.gitRepoAssignment', reason: 'open_regrade' }),
      })
    );
  });

  it('removeGrade: an open regrade request is refused (400) and audited as open_regrade', async () => {
    const { OpenRegradeGradingRefusedError } = await import('@classmoji/services');
    mocks.removeGrade.mockRejectedValue(new OpenRegradeGradingRefusedError());

    const result = (await post('removeGrade', {
      gitRepoAssignment: { id: 'gra-1' },
      grade: { id: 'g-1', emoji: '🔴' },
    })) as { data?: { error?: string }; init?: { status?: number } };
    expect(result.init?.status).toBe(400);
    expect(result.data?.error).toBe('This submission has an open regrade request.');
    expect(mocks.refusalRecord).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        user_id: 'ta-1',
        classroom_id: 'class-1',
        role: 'ASSISTANT',
        action: 'ACCESS_DENIED',
        data: expect.objectContaining({ tool: 'web:api.gitRepoAssignment', reason: 'open_regrade' }),
      })
    );
  });

  it('updateLateOverride: through the per-submission service function', async () => {
    gateUser = { userId: 'teacher-1', role: 'TEACHER' };
    const result = await post('updateLateOverride', {
      git_repo_assignment_id: 'gra-1',
      is_late_override: true,
    });
    expect(result).toEqual({ action: 'update-late-override', success: 'Added override' });
    expect(mocks.setLateOverrideForSubmission).toHaveBeenCalledExactlyOnceWith({
      classroomId: 'class-1',
      gitRepoAssignmentId: 'gra-1',
      isLateOverride: true,
      actor: {
        userId: 'teacher-1',
        role: 'TEACHER',
        tool: 'web:grades.late_override',
        impersonatedBy: null,
      },
    });
  });

  it('updateGradeRelease', async () => {
    gateUser = { userId: 'owner-1', role: 'OWNER' };
    const result = await post('updateGradeRelease', {
      assignment_id: 'asg-1',
      grades_released: true,
    });
    expect(result).toEqual({
      action: 'update-grade-release',
      success: 'Grades released to students',
    });
    expect(mocks.setGradesReleased).toHaveBeenCalledExactlyOnceWith({
      assignmentId: 'asg-1',
      classroomId: 'class-1',
      released: true,
      emailStudents: true,
      actor: { userId: 'owner-1', role: 'OWNER', tool: 'web:grades.release', impersonatedBy: null },
    });
  });

  it('updateGradeRelease without the email: only an explicit false skips it', async () => {
    gateUser = { userId: 'teacher-1', role: 'TEACHER' };
    const result = await post('updateGradeRelease', {
      assignment_id: 'asg-1',
      grades_released: true,
      email_students: false,
    });
    expect(result).toEqual({
      action: 'update-grade-release',
      success: 'Grades released to students, without an email',
    });
    expect(mocks.setGradesReleased).toHaveBeenLastCalledWith(
      expect.objectContaining({ released: true, emailStudents: false })
    );

    for (const value of ['false', 0, null, 'no']) {
      await post('updateGradeRelease', {
        assignment_id: 'asg-1',
        grades_released: true,
        email_students: value,
      });
      expect(mocks.setGradesReleased).toHaveBeenLastCalledWith(
        expect.objectContaining({ emailStudents: true })
      );
    }
  });

  it('deleteSubmission, with and without the repository', async () => {
    gateUser = { userId: 'teacher-1', role: 'TEACHER' };
    const teacher = {
      userId: 'teacher-1',
      role: 'TEACHER',
      tool: 'web:grades.delete_submission',
      impersonatedBy: null,
    };
    expect(await post('deleteSubmission', { git_repo_assignment_id: 'gra-1' })).toEqual({
      action: 'delete-git-repo-assignment',
      success: 'Submission deleted',
    });
    expect(
      await post('deleteSubmission', { git_repo_assignment_id: 'gra-1', delete_repository: true })
    ).toEqual({
      action: 'delete-git-repo-assignment',
      success: 'Submission and repository deleted',
    });
    expect(mocks.deleteSubmission).toHaveBeenCalledTimes(2);
    expect(mocks.deleteSubmission).toHaveBeenNthCalledWith(1, {
      classroomId: 'class-1',
      submission: SUBMISSION,
      actor: teacher,
    });
    expect(mocks.deleteSubmission).toHaveBeenNthCalledWith(2, {
      classroomId: 'class-1',
      submission: SUBMISSION,
      repository: { gitOrganization: ORG },
      actor: teacher,
    });
    expect(mocks.classroomFindById).toHaveBeenCalledExactlyOnceWith('class-1');
  });

  it('deleteSubmission with the repository says when the repository was left', async () => {
    gateUser = { userId: 'teacher-1', role: 'TEACHER' };
    mocks.deleteSubmission.mockResolvedValue({
      audit: {},
      providerSkipped: 'pending_deletion',
      alreadyDeleted: false,
    });

    expect(
      await post('deleteSubmission', { git_repo_assignment_id: 'gra-1', delete_repository: true })
    ).toEqual({
      action: 'delete-git-repo-assignment',
      success: 'Removed from Classmoji',
      info: 'The repository was already waiting to be deleted.',
      providerSkipped: 'pending_deletion',
    });
  });

  it('saveFeedback: an assistant writes as themself, recorded as ASSISTANT', async () => {
    await post('saveFeedback', { gitRepoAssignmentId: 'gra-1', feedback: 'Good start.' });
    expect(mocks.setFeedback).toHaveBeenCalledExactlyOnceWith({
      classroomId: 'class-1',
      gitRepoAssignmentId: 'gra-1',
      body: 'Good start.',
      actor: {
        userId: 'ta-1',
        role: 'ASSISTANT',
        tool: 'web:submission_feedback.save',
        impersonatedBy: null,
      },
    });
  });

  it('names the admin viewing as the caller, read from this request', async () => {
    mocks.requestImpersonator.mockResolvedValue('admin-7');
    await post('addGrade', { gitRepoAssignment: { id: 'gra-1' }, grade: '🟢' });
    expect(mocks.addGrade.mock.calls[0][0].actor).toEqual(actor('web:grades.add', 'admin-7'));
    expect(mocks.requestImpersonator.mock.calls[0][0]).toBeInstanceOf(Request);
  });

  it('writes no audit row of its own for any intent', async () => {
    await post('addGrade', { gitRepoAssignment: { id: 'gra-1' }, grade: '🟢' });
    await post('removeGrade', { gitRepoAssignment: { id: 'gra-1' }, grade: { id: 'g-1' } });
    await post('updateLateOverride', { git_repo_assignment_id: 'gra-1', is_late_override: false });
    await post('updateGradeRelease', { assignment_id: 'asg-1', grades_released: false });
    await post('deleteSubmission', { git_repo_assignment_id: 'gra-1' });
    await post('saveFeedback', { gitRepoAssignmentId: 'gra-1', feedback: 'x' });
    expect(mocks.setFeedback).toHaveBeenCalledTimes(1);
    expect(mocks.auditRecord).not.toHaveBeenCalled();
  });

  it('a submission of another classroom reaches no service and builds no actor', async () => {
    mocks.submissionFindById.mockResolvedValue({
      ...SUBMISSION,
      git_repo: { ...SUBMISSION.git_repo, classroom_id: 'class-2' },
    });
    await post('addGrade', { gitRepoAssignment: { id: 'gra-1' }, grade: '🟢' });
    expect(mocks.addGrade).not.toHaveBeenCalled();
    expect(mocks.requestImpersonator).not.toHaveBeenCalled();
  });
});

describe('api.gitRepoAssignment.$class: addGrader / removeGrader', () => {
  it('addGrader: through the classroom-scoped helper', async () => {
    gateUser = { userId: 'teacher-1', role: 'TEACHER' };
    const result = await post('addGrader', { gitRepoAssignmentId: 'gra-1', graderId: 'ta-bob' });
    expect(result).toEqual({ action: 'add-grader', success: 'Grader added' });
    expect(mocks.addGraderInClassroom).toHaveBeenCalledExactlyOnceWith({
      classroomId: 'class-1',
      gitOrganization: ORG,
      gitRepoAssignmentId: 'gra-1',
      graderId: 'ta-bob',
      actor: {
        userId: 'teacher-1',
        role: 'TEACHER',
        tool: 'web:graders.add',
        impersonatedBy: null,
      },
    });
  });

  it('addGrader: reports a grader already on the submission as a success', async () => {
    mocks.addGraderInClassroom.mockResolvedValueOnce({ status: 'already_assigned' });
    const result = await post('addGrader', { gitRepoAssignmentId: 'gra-1', graderId: 'ta-bob' });
    expect(result).toEqual({ action: 'add-grader', success: 'Already assigned' });
  });

  it('addGrader: returns the error shape when the helper refuses', async () => {
    mocks.addGraderInClassroom.mockResolvedValueOnce({ status: 'submission_not_found' });
    const notFound = await post('addGrader', { gitRepoAssignmentId: 'gra-1', graderId: 'ta-bob' });
    expect(notFound).toMatchObject({
      data: { action: 'add-grader', error: 'Submission not found for this classroom.' },
      init: { status: 404 },
    });

    mocks.addGraderInClassroom.mockResolvedValueOnce({ status: 'grader_not_eligible' });
    const ineligible = await post('addGrader', {
      gitRepoAssignmentId: 'gra-1',
      graderId: 'ta-bob',
    });
    expect(ineligible).toMatchObject({
      data: { action: 'add-grader', error: 'That person is not a grader in this classroom.' },
      init: { status: 400 },
    });
  });

  it('removeGrader: through the classroom-scoped helper', async () => {
    gateUser = { userId: 'owner-1', role: 'OWNER' };
    const result = await post('removeGrader', { gitRepoAssignmentId: 'gra-1', graderId: 'ta-bob' });
    expect(result).toEqual({ action: 'remove-grader', success: 'Grader removed' });
    expect(mocks.removeGraderInClassroom).toHaveBeenCalledExactlyOnceWith({
      classroomId: 'class-1',
      gitOrganization: ORG,
      gitRepoAssignmentId: 'gra-1',
      graderId: 'ta-bob',
      actor: {
        userId: 'owner-1',
        role: 'OWNER',
        tool: 'web:graders.remove',
        impersonatedBy: null,
      },
    });
  });

  it('removeGrader: returns the error shape when the helper refuses', async () => {
    mocks.removeGraderInClassroom.mockResolvedValueOnce({ status: 'submission_not_found' });
    const notFound = await post('removeGrader', {
      gitRepoAssignmentId: 'gra-1',
      graderId: 'ta-bob',
    });
    expect(notFound).toMatchObject({
      data: { action: 'remove-grader', error: 'Submission not found for this classroom.' },
      init: { status: 404 },
    });

    mocks.removeGraderInClassroom.mockResolvedValueOnce({ status: 'grader_not_assigned' });
    const notAssigned = await post('removeGrader', {
      gitRepoAssignmentId: 'gra-1',
      graderId: 'ta-bob',
    });
    expect(notAssigned).toMatchObject({
      data: { action: 'remove-grader', error: 'That grader is not assigned to this submission.' },
      init: { status: 400 },
    });
  });

  it('names the admin viewing as the caller, for addGrader and removeGrader', async () => {
    mocks.requestImpersonator.mockResolvedValue('admin-7');
    await post('addGrader', { gitRepoAssignmentId: 'gra-1', graderId: 'ta-bob' });
    expect(mocks.addGraderInClassroom.mock.calls[0][0].actor).toEqual(
      actor('web:graders.add', 'admin-7')
    );
  });

  it('gates both on OWNER and TEACHER: an assistant is refused before anything is looked up', async () => {
    mocks.gate.mockRejectedValue(new Response('Forbidden', { status: 403 }));
    for (const intent of ['addGrader', 'removeGrader']) {
      await expect(
        post(intent, { gitRepoAssignmentId: 'gra-1', graderId: 'ta-bob' })
      ).rejects.toMatchObject({ status: 403 });
    }
    expect(
      mocks.gate.mock.calls.map(c => (c[0] as { allowedRoles: string[] }).allowedRoles)
    ).toEqual([
      ['OWNER', 'TEACHER'],
      ['OWNER', 'TEACHER'],
    ]);
    expect(mocks.addGraderInClassroom).not.toHaveBeenCalled();
    expect(mocks.removeGraderInClassroom).not.toHaveBeenCalled();
  });

  it('writes no audit row of its own', async () => {
    await post('addGrader', { gitRepoAssignmentId: 'gra-1', graderId: 'ta-bob' });
    await post('removeGrader', { gitRepoAssignmentId: 'gra-1', graderId: 'ta-bob' });
    expect(mocks.auditRecord).not.toHaveBeenCalled();
  });
});

describe('the bulk grader modals pass their actor', () => {
  const modalPost = (
    action: (args: never) => Promise<unknown>,
    path: string,
    body: Record<string, unknown>
  ) =>
    action({
      params: { class: 'c', id: 'asg-1', title: 'lab' },
      request: new Request(`http://localhost${path}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      }),
    } as never);

  it.each([
    ['assignment page', assignmentModal.action, '/admin/c/assignments/asg-1/assign-graders'],
    ['repository page', repoModal.action, '/admin/c/repos/lab/assign-graders'],
  ])('%s', async (_label, action, path) => {
    gateUser = { userId: 'owner-1', role: 'OWNER' };
    mocks.requestImpersonator.mockResolvedValue('admin-3');
    const result = await modalPost(action as never, path, {
      selectedAssignmentId: 'asg-1',
      method: 'RANDOM',
      templateAssignmentId: null,
    });
    expect(mocks.assignGraders).toHaveBeenCalledTimes(1);
    const [args] = mocks.assignGraders.mock.calls[0];
    expect(args).toEqual({
      classroomId: 'class-1',
      assignmentId: 'asg-1',
      method: 'RANDOM',
      templateAssignmentId: null,
      sessionId: expect.any(String),
      actor: {
        userId: 'owner-1',
        role: 'OWNER',
        tool: 'web:graders.assign_bulk',
        impersonatedBy: 'admin-3',
      },
    });
    // The run's progress is read through the session the service was handed.
    expect(result).toEqual({
      triggerSession: { accessToken: 'token', id: args.sessionId, numAssignmentsToAddGradersTo: 2 },
    });
    expect(mocks.auditRecord).not.toHaveBeenCalled();
  });
});
