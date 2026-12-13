/**
 * HelperService.addGraderInClassroom / removeGraderInClassroom, and
 * deleteRepository with a classroom id, including a repo the provider no
 * longer has.
 *
 * The grader helpers take ids only. They pin that:
 *   - the submission is looked up in the given classroom (and repository or
 *     assignment), and when it is not found nothing reaches GitHub or the DB;
 *   - an added grader must be in the classroom's grader pool;
 *   - the repo name, issue number and login sent to GitHub are the stored ones;
 *   - a removed grader is taken from the submission's own grader rows.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  addIssueAssignees: vi.fn(),
  removeIssueAssignees: vi.fn(),
  deleteRepository: vi.fn(),
  addGraderToAssignment: vi.fn(),
  removeGraderFromAssignment: vi.fn(),
  findSubmission: vi.fn(),
  findEligibleGrader: vi.fn(),
  deleteById: vi.fn(),
  deleteInClassroom: vi.fn(),
  recordForActor: vi.fn(),
}));

vi.mock('../../classmoji/audit.service.ts', async importOriginal => ({
  ...(await importOriginal<object>()),
  recordForActor: (...a: unknown[]) => mocks.recordForActor(...a),
}));

vi.mock('../../git/index.ts', () => ({
  getGitProvider: () => ({
    addIssueAssignees: (...a: unknown[]) => mocks.addIssueAssignees(...a),
    removeIssueAssignees: (...a: unknown[]) => mocks.removeIssueAssignees(...a),
    deleteRepository: (...a: unknown[]) => mocks.deleteRepository(...a),
  }),
}));

vi.mock('../../classmoji/index.ts', () => ({
  default: {
    gitRepoAssignment: {
      findByIdInClassroom: (...a: unknown[]) => mocks.findSubmission(...a),
    },
    gitRepoAssignmentGrader: {
      addGraderToAssignment: (...a: unknown[]) => mocks.addGraderToAssignment(...a),
      removeGraderFromAssignment: (...a: unknown[]) => mocks.removeGraderFromAssignment(...a),
      findEligibleGrader: (...a: unknown[]) => mocks.findEligibleGrader(...a),
    },
    gitRepo: {
      deleteById: (...a: unknown[]) => mocks.deleteById(...a),
      deleteInClassroomWithSnapshot: (...a: unknown[]) => mocks.deleteInClassroom(...a),
    },
  },
}));

const actualAudit = await vi.importActual<typeof import('../../classmoji/audit.service.ts')>(
  '../../classmoji/audit.service.ts'
);
const helper = await import('../index.ts');
const HelperService = helper.default;

const ORG = { login: 'acme', provider: 'GITHUB' };

/** The stored submission: repo lab-1-alice, issue #7, with ta-carol already assigned. */
const SUBMISSION = {
  id: 'ra-1',
  provider_issue_number: 7,
  git_repo: { id: 'gr-1', name: 'lab-1-alice', classroom_id: 'class-1' },
  graders: [{ grader_id: 'u-carol', grader: { id: 'u-carol', login: 'ta-carol' } }],
};

beforeEach(() => {
  for (const m of Object.values(mocks)) m.mockReset();
  // The real writer unless a test says otherwise; watched so a test can read the row.
  mocks.recordForActor.mockImplementation(actualAudit.recordForActor as never);
  mocks.findSubmission.mockImplementation((id: unknown, classroomId: string) =>
    Promise.resolve(id === 'ra-1' && classroomId === 'class-1' ? SUBMISSION : null)
  );
  mocks.findEligibleGrader.mockImplementation((classroomId: string, userId: unknown) =>
    Promise.resolve(
      classroomId === 'class-1' && userId === 'u-bob' ? { id: 'u-bob', login: 'ta-bob' } : null
    )
  );
});

describe('addGraderInClassroom', () => {
  it('assigns the eligible grader with the stored repo name, issue and login', async () => {
    const result = await HelperService.addGraderInClassroom({
      actor: null,
      classroomId: 'class-1',
      gitOrganization: ORG,
      gitRepoAssignmentId: 'ra-1',
      graderId: 'u-bob',
      repositoryId: 'repo-1',
    });

    // No actor here: nothing owed.
    expect(result).toEqual({
      status: 'added',
      graderLogin: 'ta-bob',
      audit: { written: 0, missed: 0 },
    });
    expect(mocks.findSubmission).toHaveBeenCalledWith('ra-1', 'class-1', {
      repositoryId: 'repo-1',
      assignmentId: undefined,
    });
    expect(mocks.addIssueAssignees).toHaveBeenCalledWith('acme', 'lab-1-alice', 7, ['ta-bob']);
    // Other callers keep the per-submission notification.
    expect(mocks.addGraderToAssignment).toHaveBeenCalledWith('ra-1', 'u-bob', { notify: true });
  });

  it('refuses a submission outside the classroom with no GitHub call and no write', async () => {
    const result = await HelperService.addGraderInClassroom({
      actor: null,
      classroomId: 'class-2',
      gitOrganization: ORG,
      gitRepoAssignmentId: 'ra-1',
      graderId: 'u-bob',
    });

    expect(result).toEqual({ status: 'submission_not_found' });
    expect(mocks.findEligibleGrader).not.toHaveBeenCalled();
    expect(mocks.addIssueAssignees).not.toHaveBeenCalled();
    expect(mocks.addGraderToAssignment).not.toHaveBeenCalled();
  });

  it('refuses a grader who is not in the classroom grader pool', async () => {
    const result = await HelperService.addGraderInClassroom({
      actor: null,
      classroomId: 'class-1',
      gitOrganization: ORG,
      gitRepoAssignmentId: 'ra-1',
      graderId: 'u-student',
    });

    expect(result).toEqual({ status: 'grader_not_eligible' });
    expect(mocks.findEligibleGrader).toHaveBeenCalledWith('class-1', 'u-student');
    expect(mocks.addIssueAssignees).not.toHaveBeenCalled();
    expect(mocks.addGraderToAssignment).not.toHaveBeenCalled();
  });

  it('leaves a grader already on the submission as is', async () => {
    mocks.findEligibleGrader.mockResolvedValue({ id: 'u-carol', login: 'ta-carol' });

    const result = await HelperService.addGraderInClassroom({
      actor: null,
      classroomId: 'class-1',
      gitOrganization: ORG,
      gitRepoAssignmentId: 'ra-1',
      graderId: 'u-carol',
    });

    expect(result).toEqual({ status: 'already_assigned', graderLogin: 'ta-carol' });
    expect(mocks.addIssueAssignees).not.toHaveBeenCalled();
    expect(mocks.addGraderToAssignment).not.toHaveBeenCalled();
  });

  it('skips GitHub for a submission with no issue and still records the grader', async () => {
    mocks.findSubmission.mockResolvedValue({ ...SUBMISSION, provider_issue_number: null });

    const result = await HelperService.addGraderInClassroom({
      actor: null,
      classroomId: 'class-1',
      gitOrganization: ORG,
      gitRepoAssignmentId: 'ra-1',
      graderId: 'u-bob',
    });

    expect(result.status).toBe('added');
    expect(mocks.addIssueAssignees).not.toHaveBeenCalled();
    // Other callers keep the per-submission notification.
    expect(mocks.addGraderToAssignment).toHaveBeenCalledWith('ra-1', 'u-bob', { notify: true });
  });

  it('reports already_assigned when a concurrent add inserts the row first (P2002)', async () => {
    mocks.addGraderToAssignment.mockRejectedValue(
      Object.assign(new Error('Unique constraint failed'), { code: 'P2002' })
    );

    const result = await HelperService.addGraderInClassroom({
      actor: null,
      classroomId: 'class-1',
      gitOrganization: ORG,
      gitRepoAssignmentId: 'ra-1',
      graderId: 'u-bob',
    });

    expect(result).toEqual({ status: 'already_assigned', graderLogin: 'ta-bob' });
  });

  it('still throws any other write failure', async () => {
    mocks.addGraderToAssignment.mockRejectedValue(
      Object.assign(new Error('Foreign key constraint failed'), { code: 'P2003' })
    );

    await expect(
      HelperService.addGraderInClassroom({
        actor: null,
        classroomId: 'class-1',
        gitOrganization: ORG,
        gitRepoAssignmentId: 'ra-1',
        graderId: 'u-bob',
      })
    ).rejects.toThrow('Foreign key constraint failed');
  });
});

describe('removeGraderInClassroom', () => {
  it('unassigns an assigned grader using the stored repo name, issue and login', async () => {
    const result = await HelperService.removeGraderInClassroom({
      actor: null,
      classroomId: 'class-1',
      gitOrganization: ORG,
      gitRepoAssignmentId: 'ra-1',
      graderId: 'u-carol',
      assignmentId: 'asg-1',
    });

    expect(result).toEqual({
      status: 'removed',
      graderLogin: 'ta-carol',
      audit: { written: 0, missed: 0 },
    });
    expect(mocks.findSubmission).toHaveBeenCalledWith('ra-1', 'class-1', {
      repositoryId: undefined,
      assignmentId: 'asg-1',
    });
    expect(mocks.removeIssueAssignees).toHaveBeenCalledWith('acme', 'lab-1-alice', 7, ['ta-carol']);
    expect(mocks.removeGraderFromAssignment).toHaveBeenCalledWith('ra-1', 'u-carol');
    // Removal does not depend on the grader pool.
    expect(mocks.findEligibleGrader).not.toHaveBeenCalled();
  });

  it('refuses a submission outside the classroom with no GitHub call and no write', async () => {
    const result = await HelperService.removeGraderInClassroom({
      actor: null,
      classroomId: 'class-2',
      gitOrganization: ORG,
      gitRepoAssignmentId: 'ra-1',
      graderId: 'u-carol',
    });

    expect(result).toEqual({ status: 'submission_not_found' });
    expect(mocks.removeIssueAssignees).not.toHaveBeenCalled();
    expect(mocks.removeGraderFromAssignment).not.toHaveBeenCalled();
  });

  it('refuses a grader who is not assigned to the submission', async () => {
    for (const graderId of ['u-bob', undefined, { not: '' }]) {
      const result = await HelperService.removeGraderInClassroom({
        actor: null,
        classroomId: 'class-1',
        gitOrganization: ORG,
        gitRepoAssignmentId: 'ra-1',
        graderId,
      });
      expect(result).toEqual({ status: 'grader_not_assigned' });
    }
    expect(mocks.removeIssueAssignees).not.toHaveBeenCalled();
    expect(mocks.removeGraderFromAssignment).not.toHaveBeenCalled();
  });
});

describe('deleteRepository', () => {
  beforeEach(() => {
    mocks.deleteInClassroom.mockResolvedValue({ id: 'gr-1', removed: null });
  });

  it('deletes the row through the classroom-scoped delete when given a classroom id', async () => {
    await HelperService.deleteRepository({
      id: 'gr-1',
      name: 'lab-1-alice',
      gitOrganization: ORG,
      classroomId: 'class-1',
      deleteFromGithub: true,
      actor: null,
    });

    expect(mocks.deleteRepository).toHaveBeenCalledWith('acme', 'lab-1-alice');
    expect(mocks.deleteInClassroom).toHaveBeenCalledWith('gr-1', 'class-1');
    expect(mocks.deleteById).not.toHaveBeenCalled();
  });

  it('keeps the id-only delete for callers that pass no classroom id', async () => {
    await HelperService.deleteRepository({
      id: 'gr-1',
      name: 'lab-1-alice',
      gitOrganization: ORG,
      deleteFromGithub: false,
      actor: null,
    });

    expect(mocks.deleteRepository).not.toHaveBeenCalled();
    expect(mocks.deleteById).toHaveBeenCalledWith('gr-1');
    expect(mocks.deleteInClassroom).not.toHaveBeenCalled();
  });

  const ACTOR = {
    userId: 'u-owner',
    role: 'OWNER',
    data: { tool: 'web:repos.delete_student_repo' },
  };
  const deleteGone = () =>
    HelperService.deleteRepository({
      id: 'gr-1',
      name: 'lab-1-alice',
      gitOrganization: ORG,
      classroomId: 'class-1',
      deleteFromGithub: true,
      repositoryId: 'repo-1',
      actor: ACTOR as never,
    });

  it('deletes the row of a repo the provider no longer has, and says so in the audit row', async () => {
    mocks.deleteRepository.mockRejectedValue(
      Object.assign(new Error('Not Found'), { name: 'HttpError', status: 404 })
    );
    mocks.recordForActor.mockResolvedValue({ recorded: 1, failed: 0 });

    await deleteGone();

    expect(mocks.deleteInClassroom).toHaveBeenCalledWith('gr-1', 'class-1');
    expect(mocks.recordForActor).toHaveBeenCalledWith(
      ACTOR,
      expect.objectContaining({
        resourceId: 'gr-1',
        action: 'DELETE',
        data: expect.objectContaining({ deleted_from_provider: false, provider_not_found: true }),
      })
    );
  });

  it('records a provider delete as one, with no not-found marker', async () => {
    mocks.deleteRepository.mockResolvedValue(undefined);
    mocks.recordForActor.mockResolvedValue({ recorded: 1, failed: 0 });

    await deleteGone();

    const [, row] = mocks.recordForActor.mock.calls[0] as [unknown, { data: object }];
    expect(row.data).toMatchObject({ deleted_from_provider: true });
    expect(row.data).not.toHaveProperty('provider_not_found');
  });

  it('keeps the row when the provider fails any other way', async () => {
    mocks.deleteRepository.mockRejectedValue(
      Object.assign(new Error('Forbidden'), { name: 'HttpError', status: 403 })
    );

    await expect(deleteGone()).rejects.toThrow('Forbidden');
    expect(mocks.deleteInClassroom).not.toHaveBeenCalled();
    expect(mocks.recordForActor).not.toHaveBeenCalled();
  });

  it("says so on a whole-repository submission delete's row too", async () => {
    mocks.deleteRepository.mockRejectedValue(
      Object.assign(new Error('Not Found'), { name: 'HttpError', status: 404 })
    );
    mocks.recordForActor.mockResolvedValue({ recorded: 1, failed: 0 });

    await HelperService.deleteSubmission({
      classroomId: 'class-1',
      submission: {
        id: 'ra-1',
        assignment_id: 'a-1',
        git_repo: { id: 'gr-1', name: 'lab-1-alice' },
      },
      repository: { gitOrganization: ORG },
      actor: ACTOR,
    } as never);

    expect(mocks.deleteInClassroom).toHaveBeenCalledWith('gr-1', 'class-1');
    // The repository's own delete records nothing here (actor null); the
    // submission's row does, for the caller.
    expect(mocks.recordForActor).toHaveBeenLastCalledWith(
      ACTOR,
      expect.objectContaining({
        resourceType: 'GIT_REPO_ASSIGNMENT',
        data: expect.objectContaining({ repository_deleted: true, provider_not_found: true }),
      })
    );
  });
});
