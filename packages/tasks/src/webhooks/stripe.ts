import type Stripe from 'stripe';
import { logger } from '@trigger.dev/sdk';
import { ClassmojiService } from '@classmoji/services';
import { getPrisma } from '@classmoji/database';
import { proPriceIds } from '@classmoji/utils';
import { reportError } from '@classmoji/utils/error-report';

/**
 * Stripe subscription webhooks, as the `webhook-stripe` task hands them over
 * (workflows/webhooks.ts). Trigger.dev has already checked the delivery's
 * `Stripe-Signature` against the endpoint's signing secret.
 *
 * These handlers are the ONLY writers of the `subscriptions` table's billing
 * state, and that table is now what gates two paid features (quizzes and
 * class-site custom domains) through
 * `subscription.getProStateForClassroomId`. Three properties follow from that,
 * and each one is a bug this file used to have:
 *
 *  - **`ends_at` is Stripe's date, not ours.** Under `cancel_at_period_end` —
 *    the standard billing-portal cancel — Stripe sets `canceled_at` to the
 *    moment the button was clicked and keeps the subscription usable until
 *    `current_period_end`. Writing `new Date()` there ended the paid term the
 *    instant someone clicked Cancel, weeks early.
 *  - **Only PRO prices grant PRO.** The handler used to write `tier: 'PRO'` for
 *    any subscription on the account. The price is now asserted against
 *    `STRIPE_PRO_PRICE_ID` and an unrecognized one writes NOTHING.
 *  - **The newest row wins.** `subscription.getCurrent` orders by `created_at`
 *    desc, so creating a FREE successor row is how an account is demoted — and
 *    creating one EAGERLY (at cancel-request time, as `updated` used to) makes
 *    a correct future `ends_at` unreachable, because the FREE row shadows the
 *    PRO row immediately. The successor is therefore created only by
 *    `deleted`, when the term is genuinely over.
 *  - **"Processed" means the handler succeeded.** The event is recorded only
 *    after the handler returns. A thrown handler leaves no row and fails the
 *    run, which Trigger.dev retries (`webhook-stripe`'s `retry`): that is the
 *    recovery path a one-shot grant needs, since Stripe was answered 200 when
 *    the delivery was taken in and sends it only once. A run that fails every
 *    attempt is replayed from the delivery (Trigger.dev's Webhooks page). A
 *    deliberate REFUSAL is not a failure: it returns, and the event is done.
 */

interface BillingUser {
  id: string;
}

const getCustomerId = (
  customer: string | Stripe.Customer | Stripe.DeletedCustomer | null
): string | null => {
  if (!customer) {
    return null;
  }

  return typeof customer === 'string' ? customer : customer.id;
};

/**
 * The configured Pro price, or a throw.
 *
 * Deliberately split from the comparison below, because an unset variable and a
 * foreign price are opposite situations that used to share one `false`:
 *
 *  - **Unset is OUR bug.** Nothing about this delivery is wrong; this
 *    deployment cannot judge it. Throwing turns the webhook into a non-2xx, so
 *    the run fails and is retried, and the grant lands by itself once
 *    `STRIPE_PRO_PRICE_ID` reaches the worker (Infisical, synced at deploy).
 *  - **A foreign price is a real answer.** See `matchesProPrice`.
 *
 * Still fails closed either way: no branch here can mint a PRO row.
 *
 * The variable may list several prices, comma-separated: the FIRST is the one
 * checkout sells (the webapp reads only that one), the rest are older Pro
 * prices whose subscribers keep Pro after a price change.
 */
const getProPriceIds = (): string[] => {
  const ids = proPriceIds();
  if (ids.length === 0) {
    throw new Error(
      'STRIPE_PRO_PRICE_ID is not set on the worker; refusing to judge a subscription price.'
    );
  }
  return ids;
};

/**
 * Does this Stripe subscription carry a Pro price?
 *
 * Checked before ANY write that grants PRO. Checkout is a customer-facing flow
 * and the price it is handed has, historically, come from the browser; without
 * this assertion a subscription to any price at all — a $0 test price, a
 * different product — mints a PRO row here.
 */
const matchesProPrice = (subscription: Stripe.Subscription, proPriceIds: string[]): boolean => {
  const items = subscription.items?.data ?? [];
  return items.some(item => Boolean(item.price?.id) && proPriceIds.includes(item.price.id));
};

/**
 * Subscription states that have been paid for (or are in a trial). An
 * `incomplete` subscription, a first payment that failed or still needs 3D
 * Secure, must not grant Pro; Stripe sends `updated` when it becomes `active`,
 * and that grants it then. `past_due` is not here because it never starts a
 * grant: an existing Pro row stays while Stripe retries, and `deleted` ends it.
 */
const GRANTING_STATUSES: ReadonlySet<string> = new Set(['active', 'trialing']);

/** `source` / `data.tool` of every billing event this webhook records. */
const SOURCE = 'stripe:webhook';

const customerIdOf = (subscription: Stripe.Subscription): string | null =>
  typeof subscription.customer === 'string'
    ? subscription.customer
    : (subscription.customer?.id ?? null);

/**
 * Write the PRO row for a paid subscription. Shared by `created` and by
 * `updated` (a subscription that was `incomplete` when created).
 */
const grantPro = async (
  user: BillingUser,
  subscription: Stripe.Subscription,
  eventId: string
): Promise<void | 'refused'> => {
  // Throws when the variable is missing — see getProPriceIds. Read BEFORE any
  // database work so a misconfigured deployment fails without a half-write.
  const proPriceIds = getProPriceIds();

  if (!matchesProPrice(subscription, proPriceIds)) {
    // A price we do not sell: someone else's SKU, or a leftover test price.
    // Write nothing, and do not retry: the answer stays the same until the
    // configuration changes. But someone paid (or a price changed
    // without STRIPE_PRO_PRICE_ID following it): a person should look.
    logger.error('Stripe subscription does not carry a Pro price; no tier granted', {
      stripe_event_id: eventId,
      stripe_subscription_id: subscription.id,
      subscription_status: subscription.status,
    });
    reportError(new Error('Stripe subscription does not carry a Pro price; no tier granted'), {
      surface: 'stripe.price_mismatch',
      level: 'error',
      tags: {
        provider: 'stripe',
        stripe_event_id: eventId,
        stripe_subscription_id: subscription.id,
        subscription_status: subscription.status,
      },
    });
    return 'refused';
  }

  // Idempotent under a retry or a replay: a failure after this point fails
  // the run and the event is handled again.
  // Without this check the retry would expire the PRO row it just minted and
  // mint a duplicate. `stripe_subscription_id` is unique.
  const existing = await ClassmojiService.subscription.findBy({
    where: { stripe_subscription_id: subscription.id },
  });
  if (existing?.id) {
    return;
  }

  const currentSubscription = await ClassmojiService.subscription.getCurrent(user.id);

  if (currentSubscription?.id) {
    await ClassmojiService.subscription.update(currentSubscription.id, {
      ends_at: new Date(),
    });
  }

  const endsAt = resolveEndsAt(subscription);
  await ClassmojiService.subscription.create({
    user_id: user.id,
    tier: 'PRO',
    started_at: new Date(),
    ends_at: endsAt,
    stripe_subscription_id: subscription.id,
  });

  await ClassmojiService.billing.recordEvent({
    userId: user.id,
    action: 'PRO_GRANTED',
    source: SOURCE,
    stripeCustomerId: customerIdOf(subscription),
    stripeSubscriptionId: subscription.id,
    stripeEventId: eventId,
    data: { tool: SOURCE, status: subscription.status, ends_at: endsAt?.toISOString() ?? null },
  });
};

/**
 * When does this subscription's paid access actually end?
 *
 * Preference order, and each fallback is a real Stripe shape:
 *  1. `cancel_at` — set when a cancellation is SCHEDULED for a specific time.
 *  2. `current_period_end` under `cancel_at_period_end` — the ordinary
 *     "cancel at the end of the month" flow.
 *  3. `ended_at` — the subscription is already over.
 *  4. `null` — no end is known, which for an active subscription is correct:
 *     an open-ended row is what `isSubscriptionActive` reads as live.
 *
 * `canceled_at` is deliberately NOT in this list. It is the timestamp of the
 * REQUEST, not of the expiry, and treating it as an end date is exactly the bug
 * this replaces.
 */
/** Stripe's timestamps are epoch seconds. */
const fromUnix = (seconds: number): Date => new Date(seconds * 1000);

const resolveEndsAt = (subscription: Stripe.Subscription): Date | null => {
  const raw = subscription as unknown as {
    cancel_at?: number | null;
    cancel_at_period_end?: boolean;
    current_period_end?: number | null;
    ended_at?: number | null;
  };

  // Newer Stripe API versions keep the period end on the subscription item.
  const periodEnd =
    raw.current_period_end ??
    (subscription.items?.data?.[0] as { current_period_end?: number } | undefined)
      ?.current_period_end;

  if (raw.cancel_at) return fromUnix(raw.cancel_at);
  if (raw.cancel_at_period_end && periodEnd) {
    return fromUnix(periodEnd);
  }
  if (raw.ended_at) return fromUnix(raw.ended_at);
  return null;
};

const stripeWebhookHandlers: Record<
  string,
  (
    user: BillingUser | null,
    subscription: Stripe.Subscription,
    eventId: string
  ) => Promise<void | 'refused'>
> = {
  'customer.subscription.created': async (
    user: BillingUser | null,
    subscription: Stripe.Subscription,
    eventId: string
  ) => {
    if (!user) {
      // A customer nobody here owns. Retrying cannot make them matchable, so
      // this is a finished delivery, not a failure.
      return;
    }

    if (!GRANTING_STATUSES.has(subscription.status)) {
      // Not paid yet. `updated` grants it once it turns `active`.
      return;
    }

    return grantPro(user, subscription, eventId);
  },

  /**
   * Every mid-life change: cancel requested, cancel undone, plan updated,
   * renewal.
   *
   * Resolves the row by `stripe_subscription_id` rather than "the newest row
   * for this user", so an event about one subscription can never rewrite
   * another's dates. Writes only the end date and the cancellation metadata —
   * the tier does not change here, because a scheduled cancellation is still
   * PRO until the term runs out, and `deleted` is what finally demotes.
   *
   * Un-cancelling is handled by the same path with no special case: Stripe
   * clears `cancel_at`/`cancel_at_period_end`, `resolveEndsAt` returns null,
   * and the row goes back to open-ended. The previous version early-returned
   * unless `canceled_at` was set, so a customer who changed their mind stayed
   * scheduled for expiry forever.
   *
   * The old 30-second "is this subscription brand new?" guard is gone with the
   * bug it papered over. It existed because `created` and `updated` arrive
   * together and the old handler's response to any `updated` was to expire the
   * account; resolving by `stripe_subscription_id` and writing only dates makes
   * an `updated` for a fresh subscription a no-op write of the same values. It
   * also removes an ordering assumption — Stripe does not guarantee `created`
   * arrives first, and an `updated` that gets there early simply finds no row.
   *
   * No row and a paid status is the one case that grants here: a subscription
   * created `incomplete` (no grant then) whose first payment has now gone
   * through. `grantPro` makes a grant that `created` already wrote a no-op.
   */
  'customer.subscription.updated': async (
    user: BillingUser | null,
    subscription: Stripe.Subscription,
    eventId: string
  ) => {
    const existing = await ClassmojiService.subscription.findBy({
      where: { stripe_subscription_id: subscription.id },
    });
    if (!existing?.id) {
      if (user && GRANTING_STATUSES.has(subscription.status)) {
        return grantPro(user, subscription, eventId);
      }
      return;
    }

    const endsAt = resolveEndsAt(subscription);
    const cancelledAt = subscription.canceled_at ? fromUnix(subscription.canceled_at) : null;
    const cancellationReason = subscription.cancellation_details?.reason ?? null;

    await ClassmojiService.subscription.update(existing.id, {
      ends_at: endsAt,
      cancelled_at: cancelledAt,
      cancellation_reason: cancellationReason,
    });

    await ClassmojiService.billing.recordEvent({
      userId: existing.user_id,
      action: 'PLAN_UPDATED',
      source: SOURCE,
      stripeCustomerId: customerIdOf(subscription),
      stripeSubscriptionId: subscription.id,
      stripeEventId: eventId,
      data: {
        tool: SOURCE,
        status: subscription.status,
        ends_at: endsAt?.toISOString() ?? null,
        cancelled_at: cancelledAt?.toISOString() ?? null,
        cancellation_reason: cancellationReason,
      },
    });
  },

  /**
   * The subscription is over: close the PRO row and create the FREE successor.
   *
   * The successor is the half that used to be missing, and its absence was not
   * cosmetic. `getCurrent` returns the newest row, so without it the newest row
   * for a cancelled account stays `{ tier: 'PRO', ends_at: <past> }` forever —
   * live to any gate that reads `tier` alone, and only ever caught by the
   * `ends_at` test that now lives in `isSubscriptionActive`. Belt and braces:
   * the row says FREE *and* the old row has expired.
   *
   * `ends_at` prefers Stripe's `ended_at` over "now" so that a delivery delayed
   * by retries or a replay records when the subscription actually ended.
   */
  'customer.subscription.deleted': async (
    _user: BillingUser | null,
    subscription: Stripe.Subscription,
    eventId: string
  ) => {
    const classmojiSubscription = await ClassmojiService.subscription.findBy({
      where: {
        stripe_subscription_id: subscription.id,
      },
    });

    if (!classmojiSubscription?.id) {
      return;
    }

    const endedAt = (subscription as unknown as { ended_at?: number | null }).ended_at;
    const endsAt = endedAt ? fromUnix(endedAt) : new Date();
    await ClassmojiService.subscription.update(classmojiSubscription.id, {
      ends_at: endsAt,
    });

    await ClassmojiService.subscription.create({
      user_id: classmojiSubscription.user_id,
      tier: 'FREE',
    });

    await ClassmojiService.billing.recordEvent({
      userId: classmojiSubscription.user_id,
      action: 'MOVED_TO_FREE',
      source: SOURCE,
      stripeCustomerId: customerIdOf(subscription),
      stripeSubscriptionId: subscription.id,
      stripeEventId: eventId,
      data: { tool: SOURCE, ended_at: endsAt.toISOString() },
    });
  },
};

/**
 * One verified Stripe event. Returns what became of it; throws when the
 * handler failed, so the run is retried (nothing is marked processed).
 * `refused` is an event that granted nothing because its price is not a Pro
 * price: the caller fails the run, without retrying, so a person sees it.
 */
export async function handleStripeEvent(
  event: Stripe.Event
): Promise<'duplicate' | 'ignored' | 'processed' | 'refused'> {
  if (typeof event?.id !== 'string' || typeof event.type !== 'string') return 'ignored';

  // Idempotency: an event may arrive again (Stripe's own retries past
  // Trigger.dev's dedup window, a replayed delivery, a retried run); skip
  // one already handled so it doesn't produce a second subscription row.
  const prisma = getPrisma();
  const alreadyProcessed = await prisma.processedWebhookEvent.findUnique({
    where: { event_id: event.id },
  });
  if (alreadyProcessed) return 'duplicate';

  const markProcessed = () =>
    prisma.processedWebhookEvent.upsert({
      where: { event_id: event.id },
      create: { event_id: event.id, source: 'stripe' },
      update: {},
    });

  const handler = stripeWebhookHandlers[event.type];
  if (!handler) {
    await markProcessed();
    return 'ignored';
  }

  const subscription = event.data.object as Stripe.Subscription;
  const customerId = getCustomerId(subscription.customer);

  const user = customerId
    ? await ClassmojiService.user.findBy({
        where: {
          stripe_customer_id: customerId,
        },
      })
    : null;

  // "Processed" must mean the handler SUCCEEDED, not merely that it ran: a
  // failure here leaves no processed row, so the retry runs the (idempotent)
  // handler again and either finishes the job or fails the same way, loudly.
  // A refusal is NOT routed here: see the handlers.
  let refused = false;
  try {
    refused = (await handler(user, subscription, event.id)) === 'refused';
  } catch (err: unknown) {
    logger.error('Stripe handler failed', { eventId: event.id, type: event.type, err });
    reportError(err, {
      surface: 'stripe.handler',
      tags: { provider: 'stripe', event: event.type, stripe_event_id: event.id },
    });
    throw err;
  }

  // Not marked processed: once the price is added to STRIPE_PRO_PRICE_ID, a
  // replay of the delivery grants the tier. The caller's abort stops retries.
  if (refused) return 'refused';
  await markProcessed();
  return 'processed';
}
