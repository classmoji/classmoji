/**
 * Who a classroom's staff views count: its CURRENT students and its current
 * teaching team. One rule for every surface that counts students (page
 * sections, Ask Moji insights): accepted members only; a person holding both
 * a STUDENT and an accepted OWNER/TEACHER/ASSISTANT membership is staff, never
 * a student. Rows of people who left drop out because their membership did.
 */
import getPrisma from '@classmoji/database';
import type { Role } from '@classmoji/database/client';

/** Roles that make a member part of the teaching team. */
export const TEACHING_TEAM_ROLES: readonly Role[] = ['OWNER', 'TEACHER', 'ASSISTANT'];

/** The classroom's current students and current teaching team (user ids, disjoint). */
export const currentMembers = async (
  classroomId: string
): Promise<{ studentIds: string[]; staffIds: string[] }> => {
  const rows = await getPrisma().classroomMembership.findMany({
    where: { classroom_id: classroomId, has_accepted_invite: true },
    select: { user_id: true, role: true },
  });
  const students = new Set<string>();
  const staff = new Set<string>();
  for (const row of rows) {
    if (row.role === 'STUDENT') students.add(row.user_id);
    else if (TEACHING_TEAM_ROLES.includes(row.role)) staff.add(row.user_id);
  }
  return { studentIds: [...students].filter(id => !staff.has(id)), staffIds: [...staff] };
};

/**
 * The classroom's current students: accepted STUDENT members holding no
 * accepted OWNER/TEACHER/ASSISTANT membership there.
 */
export const currentStudentIds = async (classroomId: string): Promise<string[]> =>
  (await currentMembers(classroomId)).studentIds;
/**
 * A class creator's own STUDENT row ("Student view", like Canvas's test
 * student) is enrolled — it gets repositories and shows in the gradebook and on
 * the grading page — but it is never a REAL student. Every query about real
 * students (stats, counts, roster, teams, emails, random grader assignment)
 * filters on this.
 */
export const REAL_STUDENT = {
  role: 'STUDENT',
  is_test_student: false,
} as const;

/** Spread into a `classroomMembership` where to keep real students only. */
export const realStudentMembership = (classroomId: string) => ({
  classroom_id: classroomId,
  ...REAL_STUDENT,
});

/**
 * The memberships a classroom's creator gets: OWNER and ASSISTANT (accepted,
 * not graders; OWNER already passes every teacher check, so no TEACHER row)
 * plus their test student. Written inside each create
 * path's transaction, and by the backfill for existing classes.
 */
export const creatorMembershipRows = (classroomId: string, userId: string) => [
  ...(['OWNER', 'ASSISTANT'] as Role[]).map(role => ({
    classroom_id: classroomId,
    user_id: userId,
    role,
    has_accepted_invite: true,
    is_test_student: false,
  })),
  {
    classroom_id: classroomId,
    user_id: userId,
    role: 'STUDENT' as Role,
    has_accepted_invite: true,
    is_test_student: true,
  },
];

/** Comma-separated roles of `creatorMembershipRows`, for audit rows (scalars only). */
export const CREATOR_ROLES_AUDIT = 'OWNER,ASSISTANT,STUDENT(test)';