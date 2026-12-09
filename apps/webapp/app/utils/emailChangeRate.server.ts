/**
 * The two email change steps of account settings (send-code, change-email)
 * are rate limited per user: EMAIL_CHANGE_STEPS_PER_USER attempts in any
 * hour, both steps together, every attempt counted whatever its outcome. An
 * attempt over the limit is refused and not counted.
 *
 * Twenty an hour: the join link's budget (JOIN_LINK_RATE_LIMIT), and well
 * above the five codes an hour a user may be sent (CODE_SENDS_PER_USER), so
 * an email change (a send, a resend or two, the code, a mistyped code) stays
 * well under it.
 *
 * Kept as the per-user send cap in emailVerification.server.ts is: rows in the
 * `verification` table (`identifier` = emailChangeStepKey(user id),
 * `expires_at` = when the attempt stops counting), so it holds across the
 * webapp's machines and restarts, with no new table. A row names no address.
 * Each attempt writes its row before it counts, so however many arrive at
 * once, no more than the limit are allowed.
 */

import getPrisma from '@classmoji/database';

export const EMAIL_CHANGE_STEPS_PER_USER = 20;
export const EMAIL_CHANGE_STEPS_WINDOW_MS = 60 * 60 * 1000;
export const EMAIL_CHANGE_LIMIT_MESSAGE = 'Too many attempts. Try again later.';

/** The `verification.identifier` of one user's email change attempts. */
export const emailChangeStepKey = (userId: string) => `email-change-step:${userId}`;

/** True when the user may take an email change step now, and counts it; false means wait. */
export const allowEmailChangeStep = async (userId: string): Promise<boolean> => {
  const prisma = getPrisma();
  const now = new Date();
  const identifier = emailChangeStepKey(userId);
  await prisma.verification.deleteMany({ where: { identifier, expires_at: { lte: now } } });
  const attempt = await prisma.verification.create({
    data: {
      identifier,
      value: '',
      expires_at: new Date(now.getTime() + EMAIL_CHANGE_STEPS_WINDOW_MS),
    },
    select: { id: true },
  });
  const counted = await prisma.verification.count({
    where: { identifier, expires_at: { gt: now } },
  });
  if (counted <= EMAIL_CHANGE_STEPS_PER_USER) return true;
  await prisma.verification.delete({ where: { id: attempt.id } });
  return false;
};
