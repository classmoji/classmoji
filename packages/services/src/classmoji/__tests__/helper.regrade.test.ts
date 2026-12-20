import { describe, it, expect, vi, beforeEach } from 'vitest';

// HelperService.addGradeToGitRepoAssignment must replace (not average with) the
// original grade when the submission's latest regrade request is still open
// (IN_REVIEW) — never merely because some older, superseded request happens
// to still carry that status. We mock the ClassmojiService aggregator and the
// Prisma client so we can assert exactly which grade rows get cleared before
// the new grade is added, and that the clearing, its token reversals and the
// new grade share one transaction.
const findLatestByGitRepoAssignmentIdMock = vi.fn();
const findByAssignmentIdMock = vi.fn();
const doesGradeExistMock = vi.fn();
const addGradeMock = vi.fn();
const assignToStudentMock = vi.fn();
const lockLedgersMock = vi.fn();
const lockSubmissionMock = vi.fn();
const findEmojiMappingsMock = vi.fn();
const transactionMock = vi.fn();

vi.mock('../index.ts', () => ({
  default: {
    regradeRequest: {
      findLatestByGitRepoAssignmentId: (...args: unknown[]) =>
        findLatestByGitRepoAssignmentIdMock(...args),
    },
    assignmentGrade: {
      findByAssignmentId: (...args: unknown[]) => findByAssignmentIdMock(...args),
      doesGradeExist: (...args: unknown[]) => doesGradeExistMock(...args),
      addGrade: (...args: unknown[]) => addGradeMock(...args),
      update: vi.fn(),
    },
    token: {
      assignToStudent: (...args: unknown[]) => assignToStudentMock(...args),
      lockLedgers: (...args: unknown[]) => lockLedgersMock(...args),
      lockSubmission: (...args: unknown[]) => lockSubmissionMock(...args),
    },
    emojiMapping: {
      findByClassroomId: (...args: unknown[]) => findEmojiMappingsMock(...args),
    },
  },
}));

const tx = {
  gitRepoAssignment: { findUnique: vi.fn() },
  teamMembership: { findMany: vi.fn() },
  assignmentGrade: { findFirst: vi.fn(), deleteMany: vi.fn() },
};

// helper imports the git provider transitively; it is never exercised here.
vi.mock('../../git/index.ts', () => ({ getGitProvider: () => ({}) }));
vi.mock('@classmoji/database', () => ({
  default: () => ({
    $transaction: (fn: (client: typeof tx) => unknown, options?: unknown) => {
      transactionMock(options);
      return fn(tx);
    },
  }),
}));

const { default: HelperService } = await import('../../helper/index.ts');

const classroom = { id: 'class-1' };
// The submission as the callers pass it: an id only. Who the tokens belong to
// is read from the submission's repo.
const gitRepoAssignment = { id: 'gra-1' };

beforeEach(() => {
  for (const mock of [
    findLatestByGitRepoAssignmentIdMock,
    findByAssignmentIdMock,
    doesGradeExistMock,
    addGradeMock,
    assignToStudentMock,
    lockLedgersMock,
    lockSubmissionMock,
    findEmojiMappingsMock,
    transactionMock,
    tx.gitRepoAssignment.findUnique,
    tx.teamMembership.findMany,
    tx.assignmentGrade.findFirst,
    tx.assignmentGrade.deleteMany,
  ]) {
    mock.mockReset();
  }

  doesGradeExistMock.mockResolvedValue(false);
  addGradeMock.mockResolvedValue({ id: 'new-grade' });
  findEmojiMappingsMock.mockResolvedValue([]);
  assignToStudentMock.mockResolvedValue({ id: 'tx-new' });
  tx.gitRepoAssignment.findUnique.mockResolvedValue({
    git_repo: { student_id: 'student-1', team_id: null },
  });
  tx.assignmentGrade.findFirst.mockResolvedValue({ emoji: '❌', token_transaction: null });
  tx.assignmentGrade.deleteMany.mockResolvedValue({ count: 1 });
});

const requestedAt = new Date('2026-06-01T00:00:00Z');

describe('addGradeToGitRepoAssignment with an open regrade request', () => {
  it('refuses an ordinary add outright while the latest request is open, writing nothing', async () => {
    // Once a regrade is open, no other grader may add a grade to the
    // submission directly — the grade changes only through that regrade's
    // own staged Approve/Deny (see `assertNoOpenRegradeUnlessSkipped`). A
    // fresh click on the ordinary picker (no `skipOpenRegradeReplace`) is
    // refused, not silently replaced into the regrade the way it used to be.
    findLatestByGitRepoAssignmentIdMock.mockResolvedValue({
      id: 'req-1',
      status: 'IN_REVIEW',
      created_at: requestedAt,
    });

    await expect(
      HelperService.addGradeToGitRepoAssignment({
        actor: null,
        classroom,
        gitRepoAssignment,
        graderId: 'grader-1',
        grade: '✅',
        studentId: 'student-1',
      })
    ).rejects.toThrow('open regrade request');

    // Nothing is read or written past the refusal.
    expect(findByAssignmentIdMock).not.toHaveBeenCalled();
    expect(tx.assignmentGrade.deleteMany).not.toHaveBeenCalled();
    expect(addGradeMock).not.toHaveBeenCalled();
    expect(assignToStudentMock).not.toHaveBeenCalled();
  });

  it('does not gate a numeric score: it replaces the grader\'s own score whether or not a regrade is open', async () => {
    // Numeric scores are one number per grader regardless of any regrade —
    // the open-regrade gate is for the emoji scale's stack-vs-replace rule
    // only (`addGradeInTransaction`'s `isNumeric` branch).
    findLatestByGitRepoAssignmentIdMock.mockResolvedValue({
      id: 'req-1',
      status: 'IN_REVIEW',
      created_at: requestedAt,
    });
    findByAssignmentIdMock.mockResolvedValue([
      { id: 'old-score', emoji: 'score-80', grader_id: 'grader-1', created_at: requestedAt },
    ]);
    tx.assignmentGrade.findFirst.mockResolvedValue({
      emoji: 'score-80',
      grader_id: 'grader-1',
      token_transaction: null,
    });

    const outcome = await HelperService.addGradeToGitRepoAssignment({
      actor: null,
      classroom,
      gitRepoAssignment,
      graderId: 'grader-1',
      grade: 'score-90',
      studentId: 'student-1',
    });

    expect(findLatestByGitRepoAssignmentIdMock).not.toHaveBeenCalled();
    expect(tx.assignmentGrade.deleteMany).toHaveBeenCalledTimes(1);
    expect(addGradeMock).toHaveBeenCalledWith('gra-1', 'grader-1', 'score-90', tx);
    expect(outcome.removed).toEqual([
      { id: 'old-score', emoji: 'score-80', grader_id: 'grader-1' },
    ]);
  });

  it('does not clear any grades when there is no open regrade request', async () => {
    findLatestByGitRepoAssignmentIdMock.mockResolvedValue(null);

    await HelperService.addGradeToGitRepoAssignment({
      actor: null,
      classroom,
      gitRepoAssignment,
      graderId: 'grader-1',
      grade: '✅',
      studentId: 'student-1',
    });

    expect(findByAssignmentIdMock).not.toHaveBeenCalled();
    expect(tx.assignmentGrade.deleteMany).not.toHaveBeenCalled();
    expect(addGradeMock).toHaveBeenCalledWith('gra-1', 'grader-1', '✅', tx);
  });

  it('stacks normally once the latest request is resolved, even if an older, superseded one is still IN_REVIEW', async () => {
    // The submission's latest regrade is already resolved: an older request
    // the student filed before it (and nobody ever resolved) must not keep
    // forcing a replace just because its own row still says IN_REVIEW.
    findLatestByGitRepoAssignmentIdMock.mockResolvedValue({
      id: 'req-2-latest',
      status: 'APPROVED',
      created_at: new Date('2026-06-10T00:00:00Z'),
    });

    await HelperService.addGradeToGitRepoAssignment({
      actor: null,
      classroom,
      gitRepoAssignment,
      graderId: 'grader-1',
      grade: '✅',
      studentId: 'student-1',
    });

    expect(findByAssignmentIdMock).not.toHaveBeenCalled();
    expect(tx.assignmentGrade.deleteMany).not.toHaveBeenCalled();
    expect(addGradeMock).toHaveBeenCalledWith('gra-1', 'grader-1', '✅', tx);
  });

  it('skipOpenRegradeReplace keeps every existing grade even while the latest request is open', async () => {
    // The regrade-resolution drawer's own staged queue already decided
    // exactly which rows to keep (a stack: the original emoji plus a new
    // one) — this call must not additionally strip the kept, pre-request
    // row just because a regrade is still open, the way a fresh click on
    // the ordinary picker would.
    findLatestByGitRepoAssignmentIdMock.mockResolvedValue({
      id: 'req-1',
      status: 'IN_REVIEW',
      created_at: requestedAt,
    });
    findByAssignmentIdMock.mockResolvedValue([
      { id: 'kept-grade', emoji: '❌', created_at: new Date('2026-05-30T00:00:00Z') },
    ]);

    const outcome = await HelperService.addGradeToGitRepoAssignment({
      actor: null,
      classroom,
      gitRepoAssignment,
      graderId: 'grader-1',
      grade: '✅',
      studentId: 'student-1',
      skipOpenRegradeReplace: true,
    });

    expect(findByAssignmentIdMock).not.toHaveBeenCalled();
    expect(tx.assignmentGrade.deleteMany).not.toHaveBeenCalled();
    expect(addGradeMock).toHaveBeenCalledWith('gra-1', 'grader-1', '✅', tx);
    expect(outcome.removed).toEqual([]);
  });
});

describe('removeGradeFromGitRepoAssignment with an open regrade request', () => {
  it('refuses an ordinary remove outright while the latest request is open, writing nothing', async () => {
    findLatestByGitRepoAssignmentIdMock.mockResolvedValue({
      id: 'req-1',
      status: 'IN_REVIEW',
      created_at: requestedAt,
    });

    await expect(
      HelperService.removeGradeFromGitRepoAssignment({
        actor: null,
        classroom,
        gitRepoAssignment,
        grade: { id: 'some-grade', emoji: '✅' },
      })
    ).rejects.toThrow('open regrade request');

    expect(tx.assignmentGrade.deleteMany).not.toHaveBeenCalled();
    expect(assignToStudentMock).not.toHaveBeenCalled();
  });

  it('skipOpenRegradeReplace (the regrade drawer\'s own queued removes) still goes through', async () => {
    findLatestByGitRepoAssignmentIdMock.mockResolvedValue({
      id: 'req-1',
      status: 'IN_REVIEW',
      created_at: requestedAt,
    });
    tx.assignmentGrade.findFirst.mockResolvedValue({
      emoji: '✅',
      grader_id: 'grader-1',
      token_transaction: null,
    });

    const outcome = await HelperService.removeGradeFromGitRepoAssignment({
      actor: null,
      classroom,
      gitRepoAssignment,
      grade: { id: 'some-grade', emoji: '✅' },
      skipOpenRegradeReplace: true,
    });

    expect(tx.assignmentGrade.deleteMany).toHaveBeenCalledTimes(1);
    expect(outcome.removed).toBe(true);
  });

  it('a numeric score is never gated by a regrade', async () => {
    findLatestByGitRepoAssignmentIdMock.mockResolvedValue({
      id: 'req-1',
      status: 'IN_REVIEW',
      created_at: requestedAt,
    });
    tx.assignmentGrade.findFirst.mockResolvedValue({
      emoji: 'score-80',
      grader_id: 'grader-1',
      token_transaction: null,
    });

    const outcome = await HelperService.removeGradeFromGitRepoAssignment({
      actor: null,
      classroom,
      gitRepoAssignment,
      grade: { id: 'some-score', emoji: 'score-80' },
    });

    expect(findLatestByGitRepoAssignmentIdMock).not.toHaveBeenCalled();
    expect(tx.assignmentGrade.deleteMany).toHaveBeenCalledTimes(1);
    expect(outcome.removed).toBe(true);
  });
});

describe('clearGradesForOpenRegradeRequest', () => {
  it('clears stale grades and their tokens in one locked transaction', async () => {
    findLatestByGitRepoAssignmentIdMock.mockResolvedValue({
      id: 'req-1',
      status: 'IN_REVIEW',
      created_at: requestedAt,
    });
    findByAssignmentIdMock.mockResolvedValue([
      { id: 'old-grade', emoji: '✅', created_at: new Date('2026-05-30T00:00:00Z') },
    ]);
    tx.assignmentGrade.findFirst.mockResolvedValue({
      emoji: '✅',
      token_transaction: { amount: 4 },
    });

    await HelperService.clearGradesForOpenRegradeRequest(classroom, gitRepoAssignment);

    expect(transactionMock).toHaveBeenCalledTimes(1);
    expect(lockLedgersMock).toHaveBeenCalledWith(tx, 'class-1', ['student-1']);
    expect(assignToStudentMock).toHaveBeenCalledWith(
      expect.objectContaining({ studentId: 'student-1', amount: -4, type: 'REMOVAL' }),
      tx
    );
  });
});
