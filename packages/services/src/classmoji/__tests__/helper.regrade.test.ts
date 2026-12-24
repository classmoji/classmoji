import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Prisma } from '@classmoji/database/client';

// HelperService.addGradeToGitRepoAssignment/removeGradeFromGitRepoAssignment
// must refuse outright while the submission's latest regrade request is open
// (IN_REVIEW) — never merely because some older, superseded request happens
// to still carry that status — and HelperService.applyRegradeResolutionGrades
// (the regrade's own resolution path, called under its own locked
// transaction) must apply exactly the clear-and-apply diff a `finalGrades`
// set implies. We mock the ClassmojiService aggregator and the Prisma client
// so we can assert exactly which grade rows get cleared or added, and that
// the clearing, its token reversals and the new grade share one transaction.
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
// The mock only implements what HelperService actually calls on a tx.
const txClient = tx as unknown as Prisma.TransactionClient;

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
    // Once a regrade is open, no grader may add a grade to the submission
    // directly through this path — the grade changes only through that
    // regrade's own resolution (see `assertNoOpenRegrade`,
    // `applyRegradeResolutionGrades`). A fresh click on the ordinary picker
    // is refused outright, never silently replaced into the regrade.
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

describe('applyRegradeResolutionGrades', () => {
  it('removes a prior grade not in finalGrades and adds one in finalGrades not already present, reversing/paying tokens', async () => {
    findByAssignmentIdMock.mockResolvedValue([
      { id: 'old-grade', emoji: '❌', created_at: requestedAt },
    ]);
    tx.assignmentGrade.findFirst.mockResolvedValue({
      emoji: '❌',
      grader_id: null,
      token_transaction: { amount: 4 },
    });
    findEmojiMappingsMock.mockResolvedValue([{ emoji: '✅', extra_tokens: 10 }]);
    addGradeMock.mockResolvedValue({ id: 'new-grade', emoji: '✅' });

    const outcome = await HelperService.applyRegradeResolutionGrades(txClient, {
      classroom,
      gitRepoAssignment,
      finalGrades: ['✅'],
      graderId: 'grader-1',
    });

    expect(lockLedgersMock).toHaveBeenCalledWith(tx, 'class-1', ['student-1']);
    expect(tx.assignmentGrade.deleteMany).toHaveBeenCalledTimes(1);
    expect(assignToStudentMock).toHaveBeenCalledWith(
      expect.objectContaining({ studentId: 'student-1', amount: -4, type: 'REMOVAL' }),
      tx
    );
    expect(addGradeMock).toHaveBeenCalledWith('gra-1', 'grader-1', '✅', tx);
    expect(assignToStudentMock).toHaveBeenCalledWith(
      expect.objectContaining({ studentId: 'student-1', amount: 10 }),
      tx
    );
    expect(outcome.removed).toEqual([{ id: 'old-grade', emoji: '❌', grader_id: null }]);
    expect(outcome.created).toEqual([{ id: 'new-grade', emoji: '✅' }]);
  });

  it('keeps a prior grade that is in finalGrades: neither removed nor re-added', async () => {
    findByAssignmentIdMock.mockResolvedValue([
      { id: 'kept-grade', emoji: '✅', created_at: requestedAt },
    ]);

    const outcome = await HelperService.applyRegradeResolutionGrades(txClient, {
      classroom,
      gitRepoAssignment,
      finalGrades: ['✅'],
      graderId: 'grader-1',
    });

    expect(tx.assignmentGrade.deleteMany).not.toHaveBeenCalled();
    expect(addGradeMock).not.toHaveBeenCalled();
    expect(outcome.removed).toEqual([]);
    expect(outcome.created).toEqual([]);
  });

  it('removes a grade timestamped after the request too: every current row is this regrade\'s own prior grade, no timestamp filter', async () => {
    // The open-regrade gate refuses grade_add/grade_remove outright while
    // this request is IN_REVIEW, so nothing legitimate can give a submission
    // a grade between the request opening and this resolution — a row whose
    // created_at happens to be later (an already-open request from before
    // this gate shipped, or reconstructed data) is still cleared like any
    // other prior row, not left standing just because of its timestamp.
    const afterRequest = new Date(requestedAt.getTime() + 60_000);
    findByAssignmentIdMock.mockResolvedValue([
      { id: 'later-grade', emoji: '🎉', created_at: afterRequest, grader_id: null },
    ]);
    tx.assignmentGrade.findFirst.mockResolvedValue({
      emoji: '🎉',
      grader_id: null,
      token_transaction: null,
    });

    const outcome = await HelperService.applyRegradeResolutionGrades(txClient, {
      classroom,
      gitRepoAssignment,
      finalGrades: ['✅'],
      graderId: 'grader-1',
    });

    expect(tx.assignmentGrade.deleteMany).toHaveBeenCalledTimes(1);
    expect(outcome.removed).toEqual([{ id: 'later-grade', emoji: '🎉', grader_id: null }]);
    expect(addGradeMock).toHaveBeenCalledWith('gra-1', 'grader-1', '✅', tx);
  });

  it('throws for a grade outside the classroom\'s scale, before reading or writing anything', async () => {
    findEmojiMappingsMock.mockResolvedValue([{ emoji: '✅', extra_tokens: 0 }]);

    await expect(
      HelperService.applyRegradeResolutionGrades(txClient, {
        classroom,
        gitRepoAssignment,
        finalGrades: ['👽'],
        graderId: 'grader-1',
      })
    ).rejects.toThrow("grading scale");

    expect(findByAssignmentIdMock).not.toHaveBeenCalled();
    expect(lockSubmissionMock).not.toHaveBeenCalled();
  });
});
