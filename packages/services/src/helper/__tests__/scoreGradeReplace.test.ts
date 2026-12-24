/**
 * Numeric grading: a `score-N` grade is one number per grader. Giving a new
 * score replaces the score that grader gave before (and reverses its tokens);
 * another grader's score is left alone. Any grade outside the classroom's
 * scale is refused. The call answers what it removed and created.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  findLatestByGitRepoAssignmentId: vi.fn(),
  findByClassroomId: vi.fn(),
  findByAssignmentId: vi.fn(),
  doesGradeExist: vi.fn(),
  addGrade: vi.fn(),
  update: vi.fn(),
  assignToStudent: vi.fn(),
  lockLedgers: vi.fn(),
  lockSubmission: vi.fn(),
  // The grade transaction's client: who the submission pays, the grade being
  // replaced, and its conditional delete.
  tx: {
    gitRepoAssignment: { findUnique: vi.fn() },
    teamMembership: { findMany: vi.fn() },
    assignmentGrade: { findFirst: vi.fn(), deleteMany: vi.fn() },
  },
}));

vi.mock('@classmoji/database', () => ({
  default: () => ({
    $transaction: (fn: (tx: unknown) => unknown) => fn(mocks.tx),
  }),
}));

vi.mock('../../git/index.ts', () => ({ getGitProvider: () => ({}) }));

vi.mock('../../classmoji/index.ts', () => ({
  default: {
    regradeRequest: {
      findLatestByGitRepoAssignmentId: (...a: unknown[]) =>
        mocks.findLatestByGitRepoAssignmentId(...a),
    },
    emojiMapping: { findByClassroomId: (...a: unknown[]) => mocks.findByClassroomId(...a) },
    assignmentGrade: {
      findByAssignmentId: (...a: unknown[]) => mocks.findByAssignmentId(...a),
      doesGradeExist: (...a: unknown[]) => mocks.doesGradeExist(...a),
      addGrade: (...a: unknown[]) => mocks.addGrade(...a),
      update: (...a: unknown[]) => mocks.update(...a),
    },
    token: {
      assignToStudent: (...a: unknown[]) => mocks.assignToStudent(...a),
      lockLedgers: (...a: unknown[]) => mocks.lockLedgers(...a),
      lockSubmission: (...a: unknown[]) => mocks.lockSubmission(...a),
    },
  },
}));

const helper = await import('../index.ts');
const HelperService =
  (helper as { default?: unknown; HelperService?: unknown }).HelperService ?? helper.default;

type Svc = { addGradeToGitRepoAssignment: (p: unknown) => Promise<unknown> };
const svc = HelperService as Svc;

const numericScale = [0, 50, 85, 90, 100].map(v => ({
  emoji: `score-${v}`,
  grade: v,
  extra_tokens: 0,
}));

const payload = (grade: string, graderId = 'ta-1') => ({
  classroom: { id: 'class-1' },
  gitRepoAssignment: { id: 'ra-1' },
  graderId,
  grade,
  studentId: 'student-1',
});

describe('addGradeToGitRepoAssignment with a numeric scale', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.findLatestByGitRepoAssignmentId.mockResolvedValue(null);
    mocks.findByClassroomId.mockResolvedValue(numericScale);
    mocks.findByAssignmentId.mockResolvedValue([]);
    mocks.doesGradeExist.mockResolvedValue(false);
    mocks.addGrade.mockImplementation(async (_ra: string, _grader: string, emoji: string) => ({
      id: 'grade-new',
      emoji,
    }));
    mocks.tx.gitRepoAssignment.findUnique.mockResolvedValue({
      git_repo: { student_id: 'student-1', team_id: null },
    });
    mocks.tx.assignmentGrade.findFirst.mockResolvedValue({
      emoji: 'score-85',
      grader_id: 'ta-1',
      token_transaction: null,
    });
    mocks.tx.assignmentGrade.deleteMany.mockResolvedValue({ count: 1 });
  });

  /** Grade ids the call deleted. */
  const removed = () =>
    mocks.tx.assignmentGrade.deleteMany.mock.calls.map(
      call => (call[0] as { where: { id: string } }).where.id
    );

  it("replaces the same grader's earlier score", async () => {
    mocks.findByAssignmentId.mockResolvedValue([
      { id: 'grade-old', emoji: 'score-85', grader_id: 'ta-1', token_transaction: null },
    ]);

    const outcome = await svc.addGradeToGitRepoAssignment(payload('score-90'));

    expect(removed()).toEqual(['grade-old']);
    expect(mocks.addGrade).toHaveBeenCalledWith('ra-1', 'ta-1', 'score-90', mocks.tx);
    expect(outcome).toEqual({
      removed: [{ id: 'grade-old', emoji: 'score-85', grader_id: 'ta-1' }],
      created: { id: 'grade-new', emoji: 'score-90' },
      // The payload names no actor: no row owed.
      audit: { written: 0, missed: 0 },
    });
  });

  it('answers nothing removed when a concurrent request already removed the score', async () => {
    mocks.findByAssignmentId.mockResolvedValue([
      { id: 'grade-old', emoji: 'score-85', grader_id: 'ta-1', token_transaction: null },
    ]);
    mocks.tx.assignmentGrade.deleteMany.mockResolvedValue({ count: 0 });

    const outcome = await svc.addGradeToGitRepoAssignment(payload('score-90'));

    expect(outcome).toEqual({
      removed: [],
      created: { id: 'grade-new', emoji: 'score-90' },
      audit: { written: 0, missed: 0 },
    });
  });

  it("leaves another grader's score in place", async () => {
    mocks.findByAssignmentId.mockResolvedValue([
      { id: 'grade-other', emoji: 'score-50', grader_id: 'ta-2', token_transaction: null },
    ]);

    await svc.addGradeToGitRepoAssignment(payload('score-90'));

    expect(removed()).toEqual([]);
    expect(mocks.addGrade).toHaveBeenCalledWith('ra-1', 'ta-1', 'score-90', mocks.tx);
  });

  it('is a no-op when the grader gives the same score again', async () => {
    mocks.findByAssignmentId.mockResolvedValue([
      { id: 'grade-old', emoji: 'score-90', grader_id: 'ta-1', token_transaction: null },
    ]);

    const outcome = await svc.addGradeToGitRepoAssignment(payload('score-90'));

    expect(removed()).toEqual([]);
    expect(mocks.addGrade).not.toHaveBeenCalled();
    expect(outcome).toEqual({ removed: [], created: null, audit: { written: 0, missed: 0 } });
  });

  it('answers nothing changed when the grade is already there', async () => {
    mocks.findByClassroomId.mockResolvedValue([{ emoji: 'heart', grade: 100, extra_tokens: 0 }]);
    mocks.doesGradeExist.mockResolvedValue(true);

    const outcome = await svc.addGradeToGitRepoAssignment(payload('heart'));

    expect(mocks.addGrade).not.toHaveBeenCalled();
    expect(outcome).toEqual({ removed: [], created: null, audit: { written: 0, missed: 0 } });
  });

  it('reverses the tokens of the replaced score', async () => {
    mocks.findByAssignmentId.mockResolvedValue([
      {
        id: 'grade-old',
        emoji: 'score-85',
        grader_id: 'ta-1',
        token_transaction: { id: 'tx-1', amount: 3 },
      },
    ]);
    mocks.tx.assignmentGrade.findFirst.mockResolvedValue({
      emoji: 'score-85',
      token_transaction: { amount: 3 },
    });

    await svc.addGradeToGitRepoAssignment(payload('score-100'));

    expect(mocks.assignToStudent).toHaveBeenCalledWith(
      expect.objectContaining({ studentId: 'student-1', amount: -3, type: 'REMOVAL' }),
      mocks.tx
    );
  });

  it('refuses a score that is not in the scale', async () => {
    await expect(svc.addGradeToGitRepoAssignment(payload('score-83'))).rejects.toThrow(
      /not in this classroom's grading scale/
    );
    expect(mocks.addGrade).not.toHaveBeenCalled();
  });

  it('refuses a glyph emoji on a numeric scale', async () => {
    await expect(svc.addGradeToGitRepoAssignment(payload('heart'))).rejects.toThrow(
      /not in this classroom's grading scale/
    );
  });

  it('still stacks glyph emojis on a glyph scale', async () => {
    mocks.findByClassroomId.mockResolvedValue([
      { emoji: 'heart', grade: 100, extra_tokens: 0 },
      { emoji: '+1', grade: 90, extra_tokens: 0 },
    ]);
    mocks.findByAssignmentId.mockResolvedValue([
      { id: 'grade-old', emoji: 'heart', grader_id: 'ta-1', token_transaction: null },
    ]);

    await svc.addGradeToGitRepoAssignment(payload('+1'));

    expect(removed()).toEqual([]);
    expect(mocks.addGrade).toHaveBeenCalledWith('ra-1', 'ta-1', '+1', mocks.tx);
  });

  it('accepts anything when the classroom has no scale yet', async () => {
    mocks.findByClassroomId.mockResolvedValue([]);

    await svc.addGradeToGitRepoAssignment(payload('rocket'));

    expect(mocks.addGrade).toHaveBeenCalledWith('ra-1', 'ta-1', 'rocket', mocks.tx);
  });
});
