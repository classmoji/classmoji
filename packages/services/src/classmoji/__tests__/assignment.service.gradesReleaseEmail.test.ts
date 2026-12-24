/**
 * A grades release (a false→true flip of `grades_released`) notifies the
 * graded students with a bell item and, unless the caller asked otherwise
 * (`emailStudents: false`, MCP `email_students` / the web's "Release without
 * emailing"), an email. The quiet release still writes the bell rows and its
 * audit row says `email_students: false`; a normal release's row is as before.
 * The option touches only the graded notice: a deadline moved in the same
 * write still emails.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  assignmentFindUnique: vi.fn(),
  assignmentUpdate: vi.fn(),
  gitRepoAssignmentFindMany: vi.fn(),
  getStudentsForAssignment: vi.fn(),
  createNotifications: vi.fn(),
  recordForActor: vi.fn(),
}));

vi.mock('@classmoji/database', () => {
  const client = {
    assignment: {
      findUnique: (...a: unknown[]) => mocks.assignmentFindUnique(...a),
      update: (...a: unknown[]) => mocks.assignmentUpdate(...a),
    },
    gitRepoAssignment: { findMany: (...a: unknown[]) => mocks.gitRepoAssignmentFindMany(...a) },
    // No graded hand-ins: release notifies only repo submissions here.
    assignmentSubmission: { findMany: async () => [] },
    $transaction: (fn: (tx: unknown) => unknown) => fn(client),
    $queryRaw: async () => [],
  };
  return { default: () => client, GIT_IDENTITY: {} };
});

vi.mock('../entitlement.service.ts', () => ({ quizzesVisible: async () => true }));

vi.mock('../notification.service.ts', () => ({
  runSafely: async (_label: string, fn: () => Promise<unknown>) => fn(),
  getStudentsForAssignment: (...a: unknown[]) => mocks.getStudentsForAssignment(...a),
  createNotifications: (...a: unknown[]) => mocks.createNotifications(...a),
}));

vi.mock('../audit.service.ts', () => ({
  NO_SERVICE_AUDIT: { written: true, missed: false },
  recordForActor: (...a: unknown[]) => mocks.recordForActor(...a),
}));

const { setGradesReleased, updateWithPrevious } = await import('../assignment.service.ts');

const OLD = new Date('2026-10-01T23:59:00.000Z');
const NEW = new Date('2026-10-08T23:59:00.000Z');
const actor = { userId: 'teacher-1', role: 'TEACHER' as const, tool: 'test' };

const row = (grades_released: boolean, student_deadline: Date = OLD) => ({
  id: 'asg-1',
  type: 'REPO',
  quiz_id: null,
  module_id: 'mod-1',
  title: 'Lab 3',
  student_deadline,
  release_at: null,
  closes_at: null,
  weight: 1,
  tokens_per_hour: null,
  is_published: true,
  grades_released,
  module: { classroom_id: 'class-1' },
  repository: { is_published: true },
  form: null,
});

const gradedCall = () =>
  mocks.createNotifications.mock.calls
    .map(([input]) => input as { type: string; email?: boolean; recipientUserIds: string[] })
    .find(input => input.type === 'ASSIGNMENT_GRADED');

beforeEach(() => {
  for (const m of Object.values(mocks)) m.mockReset();
  mocks.assignmentFindUnique.mockResolvedValue({
    student_deadline: OLD,
    grades_released: false,
    is_published: true,
  });
  mocks.assignmentUpdate.mockResolvedValue(row(true));
  mocks.gitRepoAssignmentFindMany.mockResolvedValue([
    { git_repo: { student_id: 'student-1', team_id: null } },
  ]);
  mocks.getStudentsForAssignment.mockResolvedValue({
    classroomId: 'class-1',
    studentIds: ['student-1', 'student-2'],
  });
  mocks.createNotifications.mockResolvedValue({ count: 1 });
  mocks.recordForActor.mockResolvedValue({ written: true, missed: false });
});

describe('setGradesReleased', () => {
  it('emails by default, and the audit row is unchanged', async () => {
    await setGradesReleased({
      assignmentId: 'asg-1',
      classroomId: 'class-1',
      released: true,
      actor,
    });

    expect(gradedCall()).toMatchObject({ recipientUserIds: ['student-1'], email: true });
    const [, entry] = mocks.recordForActor.mock.calls[0];
    expect(entry.data).toEqual({
      fields: ['grades_released'],
      values: { grades_released: true },
      value: JSON.stringify({ grades_released: true }),
      previous: { grades_released: false },
    });
  });

  it('emailStudents false: the bell item still goes out, without an email, and the row says so', async () => {
    const result = await setGradesReleased({
      assignmentId: 'asg-1',
      classroomId: 'class-1',
      released: true,
      emailStudents: false,
      actor,
    });

    expect(result.changed).toBe(true);
    expect(gradedCall()).toMatchObject({ recipientUserIds: ['student-1'], email: false });
    const [, entry] = mocks.recordForActor.mock.calls[0];
    expect(entry.data).toMatchObject({ fields: ['grades_released'], email_students: false });
  });

  it('a repeat release changes nothing: no notice, no row', async () => {
    mocks.assignmentFindUnique.mockResolvedValue({
      student_deadline: OLD,
      grades_released: true,
      is_published: true,
    });

    const result = await setGradesReleased({
      assignmentId: 'asg-1',
      classroomId: 'class-1',
      released: true,
      emailStudents: false,
      actor,
    });

    expect(result.changed).toBe(false);
    expect(mocks.createNotifications).not.toHaveBeenCalled();
    expect(mocks.recordForActor).not.toHaveBeenCalled();
  });

  it('hiding grades never carries email_students, whatever was passed', async () => {
    mocks.assignmentFindUnique.mockResolvedValue({
      student_deadline: OLD,
      grades_released: true,
      is_published: true,
    });
    mocks.assignmentUpdate.mockResolvedValue(row(false));

    await setGradesReleased({
      assignmentId: 'asg-1',
      classroomId: 'class-1',
      released: false,
      emailStudents: false,
      actor,
    });

    expect(mocks.createNotifications).not.toHaveBeenCalled();
    const [, entry] = mocks.recordForActor.mock.calls[0];
    expect(entry.data).not.toHaveProperty('email_students');
  });
});

describe('updateWithPrevious emailGradedStudents', () => {
  it('false withholds only the graded email: a deadline moved in the same write still emails', async () => {
    mocks.assignmentUpdate.mockResolvedValue(row(true, NEW));

    await updateWithPrevious(
      'asg-1',
      { grades_released: true, student_deadline: NEW },
      { emailGradedStudents: false }
    );

    const due = mocks.createNotifications.mock.calls
      .map(([input]) => input as { type: string; email?: boolean })
      .find(input => input.type === 'ASSIGNMENT_DUE_DATE_CHANGED');
    expect(due).toBeDefined();
    expect(due?.email).toBeUndefined();
    expect(gradedCall()?.email).toBe(false);
  });
});
