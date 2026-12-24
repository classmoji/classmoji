import getPrisma from '@classmoji/database';
import { pickEffectivePlanOwner } from './planOwnerPick.ts';
import type { Prisma, SubscriptionTier } from '@classmoji/database/client';

type SubscriptionRecord = Prisma.SubscriptionGetPayload<Record<string, never>>;

type CurrentSubscription =
  | SubscriptionRecord
  | {
      id: null;
      tier: SubscriptionTier;
      stripe_subscription_id?: null;
      started_at?: null;
      ends_at?: null;
      cancelled_at?: null;
      cancellation_reason?: null;
      created_at?: null;
      updated_at?: null;
      user_id?: null;
    };

export const create = async (
  data: Prisma.SubscriptionUncheckedCreateInput
): Promise<SubscriptionRecord> => {
  return getPrisma().subscription.create({
    data,
  });
};

export const getCurrent = async (userId: string): Promise<CurrentSubscription> => {
  const subscription = await getPrisma().subscription.findFirst({
    where: { user_id: userId },
    orderBy: { created_at: 'desc' },
  });

  // Return a default FREE subscription object if none exists
  if (!subscription) {
    return {
      id: null,
      tier: 'FREE',
      stripe_subscription_id: null,
      started_at: null,
      ends_at: null,
      cancelled_at: null,
      cancellation_reason: null,
      created_at: null,
      updated_at: null,
      user_id: null,
    };
  }

  return subscription;
};

export const findBy = async ({
  where,
}: {
  where: Prisma.SubscriptionWhereUniqueInput;
}): Promise<SubscriptionRecord | null> => {
  return getPrisma().subscription.findUnique({
    where,
  });
};

export const update = async (
  subscriptionId: string,
  data: Prisma.SubscriptionUpdateInput
): Promise<SubscriptionRecord> => {
  return getPrisma().subscription.update({
    where: {
      id: subscriptionId,
    },
    data,
  });
};

export const deleteByUserId = async (userId: string): Promise<SubscriptionRecord> => {
  return getPrisma().subscription.delete({
    where: {
      user_id: userId,
    },
  } as unknown as { where: Prisma.SubscriptionWhereUniqueInput });
};

/**
 * The shape every activity test needs — deliberately structural, so a caller can
 * hand this a full `Subscription` row, a `CurrentSubscription` placeholder, or a
 * narrow `select` without a cast.
 */
export type SubscriptionActivity = {
  ends_at?: Date | string | null;
};

/**
 * Is this subscription live RIGHT NOW?
 *
 * THE single definition of "active", extracted because it was hand-copied into
 * four places (webapp `assertProTier`, the MCP mirror, `useSubscription`, and —
 * had this not landed first — the class-site serving path). Four copies of a
 * one-line predicate is four chances to write `>=` instead of `>`, or to forget
 * it entirely and gate on `tier` alone.
 *
 * A null `ends_at` means OPEN-ENDED, not expired: that is how a comped PRO row
 * is stored (no Stripe subscription, no end date), and every PRO account in
 * production today is that shape. An `ends_at` in the past is a lapsed row that
 * `tier` alone still reports as PRO forever — see the `customer.subscription.*`
 * handlers in packages/tasks/src/webhooks/stripe.ts, which stamp `ends_at` rather than rewriting
 * `tier`.
 */
export function isSubscriptionActive(
  subscription: SubscriptionActivity | null | undefined
): boolean {
  if (!subscription) return false;
  const endsAt = subscription.ends_at;
  if (endsAt === null || endsAt === undefined) return true;
  const ends = endsAt instanceof Date ? endsAt.getTime() : new Date(endsAt).getTime();
  // An unparseable timestamp is not a licence to serve a paid feature.
  if (Number.isNaN(ends)) return false;
  return ends > Date.now();
}

/** A classroom's effective billing tier, resolved across every owner. */
export type ClassroomProState = {
  tier: SubscriptionTier;
  /** Is the row behind `tier` still live? (See isSubscriptionActive.) */
  isActive: boolean;
  /** The only question a gate ever asks: `tier === 'PRO' && isActive`. */
  isPro: boolean;
  /** The row the decision came from, or null when it fell back to FREE. */
  subscription: SubscriptionRecord | null;
};

const FREE_STATE: ClassroomProState = {
  tier: 'FREE',
  isActive: false,
  isPro: false,
  subscription: null,
};

/**
 * THE classroom tier decision, by classroom id.
 *
 * Two rules, and the order between them is the whole point:
 *
 *  1. **Any owner with an active PRO wins.** A classroom can legitimately have
 *     several OWNER memberships (`@@unique([classroom_id, user_id, role])` is
 *     per-user, not per-classroom), and they do not share a billing account.
 *     Picking one owner and asking only them — which is what `getByClassroom`'s
 *     `memberships[0]` does — makes the answer depend on row order: cs87 at
 *     Dartmouth has five owners whose first-positioned members are FREE, so the
 *     arbitrary pick is already returning the wrong tier there. Resolving
 *     across all owners is also the only TIER-PRESERVING rule; "oldest owner"
 *     is merely deterministic, and would strip quizzes from any classroom whose
 *     paying owner is not the oldest.
 *  2. **Otherwise, the plan owner's tier** (`classrooms.plan_owner_id`, or
 *     the oldest accepted owner when that is unset or no longer an owner; see
 *     `pickEffectivePlanOwner`), so a FREE answer names the person whose
 *     Free-plan slot the classroom uses rather than varying between calls.
 *
 * Only ACCEPTED owners count. An unaccepted OWNER membership is an invitation,
 * and an invitation must not donate its recipient's subscription to a classroom
 * they have not joined — the same line `resolveSiteContext` draws for viewers.
 * Every code path that mints the founding OWNER sets `has_accepted_invite: true`
 * at creation, so this narrows pending co-owners only.
 *
 * Takes a classroom ID, never a slug: both call sites (route gates and the
 * site-serving path) already hold one, and an id cannot be re-pointed at a
 * different classroom by a rename.
 */
export const getProStateForClassroomId = async (
  classroomId: string
): Promise<ClassroomProState> => {
  const classroom = await getPrisma().classroom.findUnique({
    where: { id: classroomId },
    select: {
      plan_owner_id: true,
      memberships: {
        where: { role: 'OWNER', has_accepted_invite: true },
        // Oldest first: the order `pickEffectivePlanOwner` falls back on.
        orderBy: [{ created_at: 'asc' }, { id: 'asc' }],
        select: {
          user_id: true,
          user: {
            select: {
              subscriptions: {
                orderBy: { created_at: 'desc' },
                take: 1,
              },
            },
          },
        },
      },
    },
  });

  if (!classroom || classroom.memberships.length === 0) return FREE_STATE;

  const current = classroom.memberships.map(membership => membership.user.subscriptions[0] ?? null);

  const pro = current.find(
    subscription => subscription?.tier === 'PRO' && isSubscriptionActive(subscription)
  );
  if (pro) return { tier: 'PRO', isActive: true, isPro: true, subscription: pro };

  const ownerIds = classroom.memberships.map(membership => membership.user_id);
  const planOwnerId = pickEffectivePlanOwner(classroom.plan_owner_id, ownerIds);
  const planOwner = planOwnerId ? current[ownerIds.indexOf(planOwnerId)] : null;
  if (!planOwner) return FREE_STATE;

  const isActive = isSubscriptionActive(planOwner);
  return {
    tier: planOwner.tier,
    isActive,
    isPro: planOwner.tier === 'PRO' && isActive,
    subscription: planOwner,
  };
};

/**
 * A classroom's tier as a subscription row: the active PRO row that makes it
 * Pro, or a FREE placeholder. The shape `/api/get-org-subscription` has always
 * returned to the webapp store (`useSubscription`, which drives the owner
 * sidebar's Pro-only nav items; the /teacher and /assistant layouts get a bare
 * boolean from their own loaders instead), decided by
 * `getProStateForClassroomId` so the nav agrees with the Pro gates on the
 * routes it links to.
 *
 * Keyed on `isPro`, never on `tier`: the resolver reports the plan owner's
 * `tier` when nobody holds an active PRO, so a lapsed PRO row comes back as
 * `tier: 'PRO', isPro: false`.
 */
export const getClassroomSubscription = async (
  classroomId: string
): Promise<CurrentSubscription> => {
  const { isPro, subscription } = await getProStateForClassroomId(classroomId);
  if (isPro && subscription) return subscription;
  return { tier: 'FREE', id: null };
};
