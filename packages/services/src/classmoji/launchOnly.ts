/**
 * Launch-only accounts: users an LTI launch made (`users.lti_created_at`).
 * Such an account is launch-only for life: it never gains a sign-in method,
 * an address, a staff role or an invite, and is used only through a confined
 * session from a launch. Every service that would give one of those reads
 * this module.
 */

import getPrisma from '@classmoji/database';

/** What a refused service answers for a launch-only account. */
export const LAUNCH_ONLY_REFUSED_MESSAGE =
  'This account opens only from an LMS course. It cannot be invited, made staff or given an address.';

export class LaunchOnlyRefusal extends Error {
  readonly code = 'launch_only' as const;
  constructor(message = LAUNCH_ONLY_REFUSED_MESSAGE) {
    super(message);
    this.name = 'LaunchOnlyRefusal';
  }
}

type UserReader = Pick<ReturnType<typeof getPrisma>, 'user'>;

/** True when the user was made by an LTI launch (false for a user with no row). */
export async function isLaunchOnlyUser(userId: string, db: UserReader = getPrisma()) {
  const row = await db.user.findUnique({
    where: { id: userId },
    select: { lti_created_at: true },
  });
  return row?.lti_created_at != null;
}

/** Throws `LaunchOnlyRefusal` for a launch-only account. */
export async function refuseLaunchOnly(userId: string, db: UserReader = getPrisma()) {
  if (await isLaunchOnlyUser(userId, db)) throw new LaunchOnlyRefusal();
}
