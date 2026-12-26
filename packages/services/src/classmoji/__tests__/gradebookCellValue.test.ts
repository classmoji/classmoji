/**
 * One number per gradebook cell: the gradebook CSV export and the LMS grade
 * passback (`pairScore`) both read `gradebookCellValue`, so for the same
 * submission or quiz item they give the same number (one decimal):
 *   - REPO with emoji grades through the classroom's scale;
 *   - REPO submitted late (the late penalty on);
 *   - QUIZ through its grade item;
 *   - FORM: no number (the export has no column; the passback posts nothing).
 * The reads are mocked; only the numbers are compared.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  gradebookCellValue,
  type GitRepoAssignment,
  type OrganizationSettings,
} from '@classmoji/utils';

const mocks = vi.hoisted(() => ({
  findRepositoriesPerStudent: vi.fn(),
  findEmojiMappings: vi.fn(),
  findLetterGradeMappings: vi.fn(),
  findMemberships: vi.fn(),
  listForClassroom: vi.fn(),
  getSettings: vi.fn(),
  quizzesVisible: vi.fn(),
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
vi.mock('../assignment.service.ts', () => ({ listForClassroom: mocks.listForClassroom }));
vi.mock('../classroom.service.ts', () => ({ getClassroomSettingsForServer: mocks.getSettings }));
vi.mock('../entitlement.service.ts', () => ({
  quizzesVisible: mocks.quizzesVisible,
  quizzesVisibleOrThrow: mocks.quizzesVisible,
}));
vi.mock('../quizGradeItems.service.ts', () => ({ loadQuizGradeItems: mocks.loadQuizGradeItems }));

const { buildGradebookExport } = await import('../gradebookExport.service.ts');
const { pairScore } = await import('../ltiPassback.service.ts');

const CLASSROOM = { id: 'class-x', slug: 'intro-x' };
const SCALE = { '🔥': 100, '👍': 80, '😐': 50 };
const PENALTY = 2;
const settings = { late_penalty_points_per_hour: PENALTY } as OrganizationSettings;
const round1 = (v: number) => Math.round(v * 10) / 10;

const columns = [
  { id: 'emoji', title: 'Emoji lab', type: 'REPO' },
  { id: 'late', title: 'Late lab', type: 'REPO' },
  { id: 'quiz', title: 'Quiz', type: 'QUIZ' },
  { id: 'form', title: 'Survey', type: 'FORM' },
].map((a, i) => ({ ...a, module: { position: 1 }, created_at: new Date(2026, 8, i + 1) }));

const submission = (assignmentId: string, emojis: string[], lateHours = 0) => ({
  assignment_id: assignmentId,
  assignment: { id: assignmentId, type: 'REPO', weight: 10, is_extra_credit: false },
  grades: emojis.map(emoji => ({ emoji })),
  num_late_hours: lateHours,
  is_late_override: false,
  should_be_zero: false,
});
const SUBS = {
  emoji: submission('emoji', ['🔥', '👍', '👍']),
  late: submission('late', ['🔥', '👍', '👍'], 3),
};
const QUIZ_ITEM = {
  assignment_id: 'quiz',
  module_id: 'm1',
  weight: 10,
  is_extra_credit: false,
  grade: 72.349,
  raw_grade: 80,
  counts_as_zero: false,
  late_hours: 0,
  counting_raw_percentage: 80,
};

/** A fake database for `pairScore`: the assignment row and the submissions it reads. */
const passbackDb = (type: string) =>
  ({
    assignment: {
      findFirst: vi.fn(async ({ where }: { where: { id: string } }) => ({
        id: where.id,
        type,
        is_published: true,
        grades_released: true,
        student_deadline: null,
        repository: { is_published: true },
      })),
    },
    gitRepoAssignment: {
      findMany: vi.fn(async ({ where }: { where: { assignment_id: string } }) => {
        const found = SUBS[where.assignment_id as keyof typeof SUBS];
        return found ? [{ ...found, git_repo: { student_id: 'u1', team: null } }] : [];
      }),
    },
  }) as never;

beforeEach(() => {
  vi.clearAllMocks();
  mocks.quizzesVisible.mockResolvedValue(true);
  mocks.findEmojiMappings.mockResolvedValue(SCALE);
  mocks.findLetterGradeMappings.mockResolvedValue([]);
  mocks.getSettings.mockResolvedValue({ late_penalty_points_per_hour: PENALTY });
  mocks.listForClassroom.mockResolvedValue(columns);
  mocks.findMemberships.mockResolvedValue([{ user_id: 'u1', letter_grade: null }]);
  mocks.findRepositoriesPerStudent.mockResolvedValue([
    {
      id: 'u1',
      name: 'Ada',
      login: 'ada',
      email: 'ada@school.edu',
      school_id: 'S1',
      git_repos: [{ repository: { type: 'INDIVIDUAL' }, assignments: [SUBS.emoji, SUBS.late] }],
    },
  ]);
  mocks.loadQuizGradeItems.mockResolvedValue(new Map([['u1', [QUIZ_ITEM]]]));
});

describe('the export cell, the passback score and gradebookCellValue agree', () => {
  it.each([
    ['REPO with emoji grades', 'emoji', 'REPO', 86.7],
    ['REPO submitted late', 'late', 'REPO', 80.7],
    ['QUIZ', 'quiz', 'QUIZ', 72.3],
  ])('%s', async (_label, id, type, expected) => {
    const direct = gradebookCellValue({
      type,
      submission:
        type === 'REPO' ? (SUBS[id as keyof typeof SUBS] as unknown as GitRepoAssignment) : null,
      item: type === 'QUIZ' ? QUIZ_ITEM : null,
      emojiMappings: SCALE,
      settings,
    });
    expect(round1(direct!)).toBe(expected);

    const { headers, rows } = await buildGradebookExport(CLASSROOM);
    const title = columns.find(c => c.id === id)!.title;
    expect(rows[0]![headers.indexOf(title)]).toBe(expected);

    const score = await pairScore({ assignmentId: id, userId: 'u1' }, CLASSROOM.id, {
      db: passbackDb(type),
    });
    expect(score).toMatchObject({ score: expected });
  });

  it('FORM: no number anywhere', async () => {
    expect(
      gradebookCellValue({ type: 'FORM', emojiMappings: SCALE, settings, submission: null })
    ).toBeNull();
    const { headers } = await buildGradebookExport(CLASSROOM);
    expect(headers).not.toContain('Survey');
    expect(
      await pairScore({ assignmentId: 'form', userId: 'u1' }, CLASSROOM.id, {
        db: passbackDb('FORM'),
      })
    ).toEqual({ skip: 'no_grade' });
  });
});
