/**
 * classGradeSummary: the classroom-wide course-grade mean/median shown on the
 * Grading tab's "Class averages" card — same calculateStudentFinalGrade/
 * finalStudentGrade engine as the gradebook and its CSV export, scoped by the
 * classroom handed in and by current STUDENT roster membership only.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  findRepositoriesPerStudent: vi.fn(),
  findEmojiMappings: vi.fn(),
  findLetterGradeMappings: vi.fn(),
  findMemberships: vi.fn(),
  getSettings: vi.fn(),
  quizzesVisibleOrThrow: vi.fn(),
  loadQuizGradeItems: vi.fn(),
}));

vi.mock('../user.service.ts', () => ({
  findRepositoriesPerStudent: mocks.findRepositoriesPerStudent,
}));
vi.mock('../emojiMapping.service.ts', () => ({ findByClassroomId: mocks.findEmojiMappings }));
vi.mock('../letterGradeMapping.service.ts', () => ({
  findByClassroomId: mocks.findLetterGradeMappings,
}));
vi.mock('../classroomMembership.service.ts', () => ({ findByClassroomId: mocks.findMemberships }));
vi.mock('../classroom.service.ts', () => ({ getClassroomSettingsForServer: mocks.getSettings }));
vi.mock('../entitlement.service.ts', () => ({
  quizzesVisibleOrThrow: mocks.quizzesVisibleOrThrow,
}));
vi.mock('../quizGradeItems.service.ts', () => ({ loadQuizGradeItems: mocks.loadQuizGradeItems }));
// Quiz and hand-in grade items come through one loader; it answers the quiz items here.
vi.mock('../assignmentSubmission.service.ts', () => ({
  loadGradeItems: mocks.loadQuizGradeItems,
}));

const { classGradeSummary } = await import('../dashboard.service.ts');

const CLASS_X = { id: 'class-x', slug: 'intro-x' };
const CLASS_Y = { id: 'class-y', slug: 'intro-y' };

const submission = (assignmentId: string, emojis: string[], weight = 50) => ({
  assignment_id: assignmentId,
  assignment: { id: assignmentId, type: 'REPO', weight, is_extra_credit: false },
  grades: emojis.map(emoji => ({ emoji })),
  num_late_hours: 0,
  is_late_override: false,
});

const student = (id: string, name: string, subs: ReturnType<typeof submission>[] = []) => ({
  id,
  name,
  login: name.toLowerCase(),
  git_repos: [{ repository: { type: 'INDIVIDUAL' }, assignments: subs }],
});

beforeEach(() => {
  vi.clearAllMocks();
  mocks.quizzesVisibleOrThrow.mockResolvedValue(false);
  mocks.findEmojiMappings.mockResolvedValue({ '🔥': 100, '👍': 80 });
  mocks.findLetterGradeMappings.mockResolvedValue([
    { letter_grade: 'A', min_grade: 90 },
    { letter_grade: 'B', min_grade: 80 },
  ]);
  mocks.getSettings.mockResolvedValue({ late_penalty_points_per_hour: 0 });
  mocks.loadQuizGradeItems.mockResolvedValue(new Map());
});

describe('classGradeSummary', () => {
  it('scopes every read by the classroom it was handed, never another classroom', async () => {
    mocks.findRepositoriesPerStudent.mockResolvedValue([
      student('u1', 'Ada', [submission('a1', ['🔥'])]),
    ]);
    mocks.findMemberships.mockResolvedValue([{ user_id: 'u1' }]);

    await classGradeSummary(CLASS_X);

    expect(mocks.findRepositoriesPerStudent).toHaveBeenCalledWith(CLASS_X, {
      realOnly: true,
    });
    expect(mocks.findRepositoriesPerStudent).not.toHaveBeenCalledWith(CLASS_Y);
    for (const fn of [
      mocks.findEmojiMappings,
      mocks.findLetterGradeMappings,
      mocks.getSettings,
      mocks.quizzesVisibleOrThrow,
    ]) {
      expect(fn).toHaveBeenCalledWith('class-x');
      expect(fn).not.toHaveBeenCalledWith('class-y');
    }
    expect(mocks.findMemberships).toHaveBeenCalledWith('class-x', 'STUDENT');
  });

  it('counts only current STUDENT roster members: user A in, user B left', async () => {
    mocks.findRepositoriesPerStudent.mockResolvedValue([
      student('userA', 'Ada', [submission('a1', ['🔥'])]), // on the roster
      student('userB', 'Bob', [submission('a1', ['🔥'])]), // no longer a member
    ]);
    mocks.findMemberships.mockResolvedValue([{ user_id: 'userA' }]);

    const summary = await classGradeSummary(CLASS_X);

    expect(summary?.studentCount).toBe(1);
    expect(summary?.mean).toBe(100);
  });

  it('computes mean/median and letters from the full course-grade engine', async () => {
    mocks.findRepositoriesPerStudent.mockResolvedValue([
      student('u1', 'Ada', [submission('a1', ['🔥'])]),
      student('u2', 'Bob', [submission('a1', ['👍'])]),
    ]);
    mocks.findMemberships.mockResolvedValue([{ user_id: 'u1' }, { user_id: 'u2' }]);

    const summary = await classGradeSummary(CLASS_X);

    expect(summary).toEqual({
      mean: 90,
      median: 90,
      meanLetter: 'A',
      medianLetter: 'A',
      studentCount: 2,
    });
  });

  it('returns null when no current student has a computable grade', async () => {
    mocks.findRepositoriesPerStudent.mockResolvedValue([student('u1', 'Ada', [])]);
    mocks.findMemberships.mockResolvedValue([{ user_id: 'u1' }]);

    expect(await classGradeSummary(CLASS_X)).toBeNull();
  });
});
