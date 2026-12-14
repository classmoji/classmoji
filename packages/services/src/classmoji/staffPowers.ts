/**
 * Who holds staff powers anywhere, the rule the LTI plan's confined session
 * and apps/admin's Change address read: a platform admin
 * (`PLATFORM_ADMIN_USER_IDS`), a user whose role contains "admin", or the
 * holder of an OWNER, TEACHER or ASSISTANT membership, pending or archived, in
 * any classroom that is not an example classroom.
 *
 * Reads only Prisma and the environment, so services, the webapp and apps/admin
 * (on Workers, inside a request) share it.
 */

import getPrisma from '@classmoji/database';

export const STAFF_ROLES = ['OWNER', 'TEACHER', 'ASSISTANT'] as const;

/** The platform admins' user ids, from the environment (empty means nobody). */
export const platformAdminIds = (): string[] =>
  (process.env.PLATFORM_ADMIN_USER_IDS ?? '')
    .split(',')
    .map(id => id.trim())
    .filter(Boolean);

export const isPlatformAdminId = (userId: string): boolean => platformAdminIds().includes(userId);

/** True when `userId` holds staff powers anywhere (see the module comment). */
export async function userHoldsStaffPowers(
  userId: string,
  db: Pick<ReturnType<typeof getPrisma>, 'user' | 'classroomMembership'> = getPrisma()
): Promise<boolean> {
  if (isPlatformAdminId(userId)) return true;
  const [user, staffRow] = await Promise.all([
    db.user.findUnique({ where: { id: userId }, select: { role: true } }),
    db.classroomMembership.findFirst({
      where: {
        user_id: userId,
        role: { in: [...STAFF_ROLES] },
        classroom: { is_example: false },
      },
      select: { id: true },
    }),
  ]);
  if (typeof user?.role === 'string' && /admin/i.test(user.role)) return true;
  return staffRow !== null;
}
