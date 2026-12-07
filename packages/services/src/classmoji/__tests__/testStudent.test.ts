/**
 * The class creator's test student ("Student view"): what a new class's creator
 * is given, and the rule that keeps that row out of stats and queues while the
 * submission lists keep it.
 */
import { describe, expect, it, vi } from 'vitest';

vi.mock('@classmoji/database', () => ({ default: () => ({}) }));

const { creatorMembershipRows, realStudentMembership, REAL_STUDENT } =
  await import('../classroomStudents.ts');
const { onRosterRepoWhere, realRosterRepoWhere } = await import('../gitRepo.service.ts');

describe('creatorMembershipRows', () => {
  it('gives the creator every staff role and one test student, all accepted, none a grader', () => {
    const rows = creatorMembershipRows('class-x', 'user-a');
    expect(rows.map(r => r.role)).toEqual(['OWNER', 'TEACHER', 'ASSISTANT', 'STUDENT']);
    for (const r of rows) {
      expect(r).toMatchObject({
        classroom_id: 'class-x',
        user_id: 'user-a',
        has_accepted_invite: true,
      });
      expect(r).not.toHaveProperty('is_grader');
    }
    expect(rows.filter(r => r.is_test_student).map(r => r.role)).toEqual(['STUDENT']);
  });

  it('names only the classroom and user it is given', () => {
    const rows = creatorMembershipRows('class-y', 'user-b');
    expect(new Set(rows.map(r => `${r.classroom_id}:${r.user_id}`))).toEqual(
      new Set(['class-y:user-b'])
    );
  });
});

describe('real students', () => {
  it('a real-student membership filter leaves out the test student', () => {
    expect(REAL_STUDENT).toEqual({ role: 'STUDENT', is_test_student: false });
    expect(realStudentMembership('class-x')).toEqual({
      classroom_id: 'class-x',
      role: 'STUDENT',
      is_test_student: false,
    });
  });

  it('stats read the real roster; submission lists keep the test student', () => {
    const studentFilter = (where: ReturnType<typeof onRosterRepoWhere>) =>
      (where.OR as { student?: { classroom_memberships: { some: object } } }[])[1]!.student!
        .classroom_memberships.some;
    expect(studentFilter(realRosterRepoWhere('class-x'))).toEqual({
      classroom_id: 'class-x',
      role: 'STUDENT',
      is_test_student: false,
    });
    expect(studentFilter(onRosterRepoWhere('class-x'))).toEqual({
      classroom_id: 'class-x',
      role: 'STUDENT',
    });
    // Team repos count either way.
    expect(realRosterRepoWhere('class-x').OR).toContainEqual({
      student_id: null,
    });
  });
});
