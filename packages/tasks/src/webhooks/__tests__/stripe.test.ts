/**
 * Stripe subscription events, as the `webhook-stripe` task hands them to
 * `handleStripeEvent`. Trigger.dev has checked `Stripe-Signature` against the
 * endpoint's secret before a run starts, so there is no signature to test.
 *
 * These handlers are the only writers of the billing state that gates PRO
 * features, so most of what is pinned here is a refusal: an unrecognized price
 * grants nothing, a cancel REQUEST does not end the paid term early, and a
 * finished subscription leaves a FREE row behind rather than a lapsed PRO one.
 *
 * Every subscription payload therefore carries `items.data[].price.id`, because
 * a payload without the Pro price is now a no-op by design.
 *
 * The other axis these tests pin is what becomes of the EVENT, and the
 * distinction is the whole point: a refusal is an answer ('processed',
 * recorded, never run again), while a failure is not (the handler throws,
 * NOTHING is recorded, so the run's retry runs the handler again). Recording
 * an event the handler did not complete is unrecoverable: the retry
 * short-circuits as a duplicate and a paid grant is lost in silence.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import dayjs from 'dayjs';
import { setErrorReporter, type ReportContext } from '@classmoji/utils/error-report';

const PRO_PRICE_ID = 'price_pro_test';

/** A paid subscription payload carrying the configured Pro price. */
const proSub = (overrides: Record<string, unknown> = {}) => ({
  id: 'sub_new',
  customer: 'cus_1',
  status: 'active',
  items: { data: [{ price: { id: PRO_PRICE_ID } }] },
  ...overrides,
});

const userFindBy = vi.fn();
const subGetCurrent = vi.fn();
const subUpdate = vi.fn();
const subCreate = vi.fn();
const subFindBy = vi.fn();
const processedFindUnique = vi.fn();
const processedUpsert = vi.fn();
const loggerError = vi.fn();
const billingRecord = vi.fn();

vi.mock('@trigger.dev/sdk', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: (...a: unknown[]) => loggerError(...a) },
}));

vi.mock('@classmoji/database', () => ({
  getPrisma: () => ({
    processedWebhookEvent: {
      findUnique: processedFindUnique,
      upsert: processedUpsert,
    },
  }),
}));

vi.mock('@classmoji/services', () => ({
  ClassmojiService: {
    user: { findBy: userFindBy },
    subscription: {
      getCurrent: subGetCurrent,
      update: subUpdate,
      create: subCreate,
      findBy: subFindBy,
    },
    billing: { recordEvent: billingRecord },
  },
}));

const { handleStripeEvent } = await import('../stripe.ts');

type Outcome = Awaited<ReturnType<typeof handleStripeEvent>> | 'failed';

/** The event the next `deliver()` hands over. */
let event: Record<string, unknown>;
/** What the handler threw, when `deliver()` answered 'failed'. */
let thrown: unknown;

/** An event as Stripe sends it; one with no id of its own gets one. */
const stripeEvent = (fields: Record<string, unknown>) => {
  event = { id: 'evt_test', ...fields };
};

/**
 * One run of the handler on `event`: its outcome, or 'failed' when it threw
 * (the run fails and Trigger.dev retries it; `thrown` holds the error).
 */
const deliver = async (): Promise<Outcome> => {
  thrown = undefined;
  try {
    return await handleStripeEvent(event as never);
  } catch (error) {
    thrown = error;
    return 'failed';
  }
};

/** `processed_webhook_events` as a set: the unique `event_id` the real table has. */
const rememberProcessed = () => {
  const processed = new Set<string>();
  processedFindUnique.mockImplementation(async ({ where }: { where: { event_id: string } }) =>
    processed.has(where.event_id) ? { event_id: where.event_id } : null
  );
  processedUpsert.mockImplementation(
    async ({ create }: { create: { event_id: string; source: string } }) => {
      processed.add(create.event_id);
      return create;
    }
  );
  return processed;
};

const markedProcessed = (eventId: string) => ({
  where: { event_id: eventId },
  create: { event_id: eventId, source: 'stripe' },
  update: {},
});

describe('handleStripeEvent', () => {
  beforeEach(() => {
    process.env.STRIPE_PRO_PRICE_ID = PRO_PRICE_ID;
    [
      userFindBy,
      subGetCurrent,
      subUpdate,
      subCreate,
      subFindBy,
      processedFindUnique,
      processedUpsert,
      billingRecord,
      loggerError,
    ].forEach(m => m.mockReset());
    processedFindUnique.mockResolvedValue(null);
    processedUpsert.mockResolvedValue({});
  });

  afterEach(() => {
    delete process.env.STRIPE_PRO_PRICE_ID;
    vi.restoreAllMocks();
  });

  it('ignores an event type it has no handler for, and records it', async () => {
    stripeEvent({
      id: 'evt_invoice',
      type: 'invoice.paid',
      data: { object: { customer: 'cus_1' } },
    });
    const res = await deliver();
    expect(res).toBe('ignored');
    expect(userFindBy).not.toHaveBeenCalled();
    expect(subFindBy).not.toHaveBeenCalled();
    // A skipped (unhandled) event is not an error and must still be recorded for
    // idempotency so a later delivery of it short-circuits as a duplicate.
    expect(loggerError).not.toHaveBeenCalled();
    expect(processedUpsert).toHaveBeenCalledTimes(1);
    expect(processedUpsert).toHaveBeenCalledWith(markedProcessed('evt_invoice'));
  });

  it.each([
    ['no id', { type: 'customer.subscription.created', data: { object: proSub() } }],
    ['an id that is not a string', { id: 7, type: 'customer.subscription.created' }],
    ['no type', { id: 'evt_x', data: { object: proSub() } }],
    ['a type that is not a string', { id: 'evt_x', type: ['customer.subscription.created'] }],
  ])('ignores a body with %s, reading and writing nothing', async (_label, body) => {
    event = body;
    await expect(deliver()).resolves.toBe('ignored');

    expect(processedFindUnique).not.toHaveBeenCalled();
    expect(processedUpsert).not.toHaveBeenCalled();
    expect(userFindBy).not.toHaveBeenCalled();
    expect(subCreate).not.toHaveBeenCalled();
  });

  it.each([[null], [undefined], ['evt'], [42]])(
    'ignores a body that is %j, without throwing',
    async body => {
      event = body as never;
      await expect(deliver()).resolves.toBe('ignored');
      expect(processedUpsert).not.toHaveBeenCalled();
    }
  );

  it('records a handled event as processed only after its handler has run', async () => {
    stripeEvent({
      id: 'evt_order',
      type: 'customer.subscription.created',
      data: { object: proSub() },
    });
    userFindBy.mockResolvedValue({ id: 'user-1' });
    subGetCurrent.mockResolvedValue(null);

    await expect(deliver()).resolves.toBe('processed');

    expect(processedUpsert).toHaveBeenCalledTimes(1);
    expect(processedUpsert).toHaveBeenCalledWith(markedProcessed('evt_order'));
    expect(subCreate.mock.invocationCallOrder[0]).toBeLessThan(
      processedUpsert.mock.invocationCallOrder[0]
    );
    expect(billingRecord.mock.invocationCallOrder[0]).toBeLessThan(
      processedUpsert.mock.invocationCallOrder[0]
    );
  });

  it('looks the user up by the Stripe customer id, given as a string or an expanded object', async () => {
    subFindBy.mockResolvedValue({ id: 'sub-existing' });
    userFindBy.mockResolvedValue({ id: 'user-1' });

    stripeEvent({ type: 'customer.subscription.created', data: { object: proSub() } });
    await deliver();
    stripeEvent({
      id: 'evt_expanded',
      type: 'customer.subscription.created',
      data: { object: proSub({ customer: { id: 'cus_2', object: 'customer' } }) },
    });
    await deliver();

    expect(userFindBy).toHaveBeenNthCalledWith(1, { where: { stripe_customer_id: 'cus_1' } });
    expect(userFindBy).toHaveBeenNthCalledWith(2, { where: { stripe_customer_id: 'cus_2' } });
  });

  it('looks no user up, and grants nothing, for a subscription with no customer', async () => {
    stripeEvent({
      type: 'customer.subscription.created',
      data: { object: proSub({ customer: null }) },
    });

    await expect(deliver()).resolves.toBe('processed');

    expect(userFindBy).not.toHaveBeenCalled();
    expect(subCreate).not.toHaveBeenCalled();
  });

  it('subscription.created: cancels prior subscription and creates a new PRO one', async () => {
    stripeEvent({
      type: 'customer.subscription.created',
      data: { object: proSub() },
    });
    userFindBy.mockResolvedValue({ id: 'user-1' });
    subGetCurrent.mockResolvedValue({ id: 'sub-old' });
    const res = await deliver();

    expect(res).toBe('processed');
    expect(subUpdate).toHaveBeenCalledWith(
      'sub-old',
      expect.objectContaining({ ends_at: expect.any(Date) })
    );
    expect(subCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        user_id: 'user-1',
        tier: 'PRO',
        stripe_subscription_id: 'sub_new',
        // A live subscription has no end date. `isSubscriptionActive` reads a
        // null `ends_at` as open-ended, which is the whole point.
        ends_at: null,
      })
    );
  });

  it('subscription.created: skips when no user matches the customer', async () => {
    stripeEvent({
      type: 'customer.subscription.created',
      data: { object: proSub({ customer: 'cus_unknown' }) },
    });
    userFindBy.mockResolvedValue(null);
    const res = await deliver();

    expect(res).toBe('processed');
    expect(subCreate).not.toHaveBeenCalled();
  });

  describe('billing events', () => {
    it('records PRO_GRANTED for the paying user, with the Stripe ids', async () => {
      stripeEvent({
        id: 'evt_grant',
        type: 'customer.subscription.created',
        data: { object: proSub() },
      });
      userFindBy.mockResolvedValue({ id: 'user-1' });
      subGetCurrent.mockResolvedValue(null);
      await deliver();

      expect(billingRecord).toHaveBeenCalledWith(
        expect.objectContaining({
          userId: 'user-1',
          action: 'PRO_GRANTED',
          source: 'stripe:webhook',
          stripeCustomerId: 'cus_1',
          stripeSubscriptionId: 'sub_new',
          stripeEventId: 'evt_grant',
          data: expect.objectContaining({ tool: 'stripe:webhook' }),
        })
      );
    });

    it('records nothing when a price is refused', async () => {
      stripeEvent({
        id: 'evt_refused',
        type: 'customer.subscription.created',
        data: {
          object: proSub({
            items: { data: [{ price: { id: 'price_other' } }] },
          }),
        },
      });
      userFindBy.mockResolvedValue({ id: 'user-1' });
      await deliver();

      expect(billingRecord).not.toHaveBeenCalled();
    });

    it('records PLAN_UPDATED against the row owner, not the event customer', async () => {
      stripeEvent({
        id: 'evt_update',
        type: 'customer.subscription.updated',
        data: { object: proSub({ cancel_at: dayjs('2026-11-21').unix() }) },
      });
      userFindBy.mockResolvedValue({ id: 'someone-else' });
      subFindBy.mockResolvedValue({ id: 'row-1', user_id: 'owner-1' });
      await deliver();

      expect(billingRecord).toHaveBeenCalledWith(
        expect.objectContaining({ userId: 'owner-1', action: 'PLAN_UPDATED' })
      );
    });

    it('records MOVED_TO_FREE when the subscription ends', async () => {
      stripeEvent({
        id: 'evt_deleted',
        type: 'customer.subscription.deleted',
        data: { object: proSub() },
      });
      subFindBy.mockResolvedValue({ id: 'row-1', user_id: 'owner-1' });
      await deliver();

      expect(billingRecord).toHaveBeenCalledWith(
        expect.objectContaining({
          userId: 'owner-1',
          action: 'MOVED_TO_FREE',
          stripeEventId: 'evt_deleted',
        })
      );
    });

    it('reads the period end from the subscription item (newer Stripe API)', async () => {
      const periodEnd = dayjs('2026-11-21').unix();
      stripeEvent({
        id: 'evt_cancel_period_end',
        type: 'customer.subscription.updated',
        data: {
          object: proSub({
            cancel_at_period_end: true,
            items: {
              data: [{ price: { id: PRO_PRICE_ID }, current_period_end: periodEnd }],
            },
          }),
        },
      });
      subFindBy.mockResolvedValue({ id: 'row-1', user_id: 'owner-1' });
      await deliver();

      expect(subUpdate).toHaveBeenCalledWith(
        'row-1',
        expect.objectContaining({ ends_at: dayjs.unix(periodEnd).toDate() })
      );
    });
  });

  describe('subscription status', () => {
    it('created: grants nothing while the first payment is incomplete', async () => {
      stripeEvent({
        id: 'evt_incomplete',
        type: 'customer.subscription.created',
        data: { object: proSub({ status: 'incomplete' }) },
      });
      userFindBy.mockResolvedValue({ id: 'user-1' });
      const res = await deliver();

      expect(res).toBe('processed');
      expect(subCreate).not.toHaveBeenCalled();
      expect(subUpdate).not.toHaveBeenCalled();
    });

    it('created: grants a trial', async () => {
      stripeEvent({
        id: 'evt_trial',
        type: 'customer.subscription.created',
        data: { object: proSub({ status: 'trialing' }) },
      });
      userFindBy.mockResolvedValue({ id: 'user-1' });
      subGetCurrent.mockResolvedValue(null);
      await deliver();

      expect(subCreate).toHaveBeenCalledWith(expect.objectContaining({ tier: 'PRO' }));
    });

    it('updated: grants once an incomplete subscription becomes active', async () => {
      stripeEvent({
        id: 'evt_now_active',
        type: 'customer.subscription.updated',
        data: { object: proSub({ status: 'active' }) },
      });
      userFindBy.mockResolvedValue({ id: 'user-1' });
      subFindBy.mockResolvedValue(null);
      subGetCurrent.mockResolvedValue(null);
      const res = await deliver();

      expect(res).toBe('processed');
      expect(subCreate).toHaveBeenCalledWith(
        expect.objectContaining({
          user_id: 'user-1',
          tier: 'PRO',
          stripe_subscription_id: 'sub_new',
        })
      );
    });

    it('updated: still grants nothing while the subscription is unpaid', async () => {
      stripeEvent({
        id: 'evt_still_incomplete',
        type: 'customer.subscription.updated',
        data: { object: proSub({ status: 'incomplete_expired' }) },
      });
      userFindBy.mockResolvedValue({ id: 'user-1' });
      subFindBy.mockResolvedValue(null);
      await deliver();

      expect(subCreate).not.toHaveBeenCalled();
    });

    it('updated: never grants a customer nobody here owns', async () => {
      stripeEvent({
        id: 'evt_unknown_customer',
        type: 'customer.subscription.updated',
        data: { object: proSub({ customer: 'cus_unknown' }) },
      });
      userFindBy.mockResolvedValue(null);
      subFindBy.mockResolvedValue(null);
      await deliver();

      expect(subCreate).not.toHaveBeenCalled();
    });
  });

  describe('several Pro prices', () => {
    it('grants a subscriber on an older Pro price listed after the current one', async () => {
      process.env.STRIPE_PRO_PRICE_ID = `price_current, ${PRO_PRICE_ID}`;
      stripeEvent({
        id: 'evt_old_price',
        type: 'customer.subscription.created',
        data: { object: proSub() },
      });
      userFindBy.mockResolvedValue({ id: 'user-1' });
      subGetCurrent.mockResolvedValue(null);
      await deliver();

      expect(subCreate).toHaveBeenCalledWith(expect.objectContaining({ tier: 'PRO' }));
    });

    it('still refuses a price that is not in the list', async () => {
      process.env.STRIPE_PRO_PRICE_ID = 'price_current,price_older';
      stripeEvent({
        id: 'evt_foreign_price',
        type: 'customer.subscription.created',
        data: { object: proSub() },
      });
      userFindBy.mockResolvedValue({ id: 'user-1' });
      await deliver();

      expect(subCreate).not.toHaveBeenCalled();
    });

    it('treats a list of only commas as unset and fails the run, so it is retried', async () => {
      process.env.STRIPE_PRO_PRICE_ID = ' , ';
      stripeEvent({
        id: 'evt_empty_list',
        type: 'customer.subscription.created',
        data: { object: proSub() },
      });
      userFindBy.mockResolvedValue({ id: 'user-1' });
      const res = await deliver();

      expect(res).toBe('failed');
      expect(subCreate).not.toHaveBeenCalled();
    });
  });

  describe('price assertion', () => {
    // Checkout is a customer-facing flow; without this assertion a subscription
    // to ANY price mints a PRO row. An unrecognized price writes nothing.
    it('grants nothing when the subscription carries a different price', async () => {
      stripeEvent({
        type: 'customer.subscription.created',
        data: {
          object: proSub({
            items: { data: [{ price: { id: 'price_something_else' } }] },
          }),
        },
      });
      userFindBy.mockResolvedValue({ id: 'user-1' });
      const res = await deliver();

      // `refused`: the router task fails the run on it, so a person sees it.
      expect(res).toBe('refused');
      expect(subCreate).not.toHaveBeenCalled();
      expect(subUpdate).not.toHaveBeenCalled();
      expect(loggerError).toHaveBeenCalledTimes(1);
      // A refusal is an ANSWER, not a failure: recorded, never run again.
      // Retrying it would produce the same answer forever.
      expect(processedUpsert).toHaveBeenCalledWith(markedProcessed('evt_test'));
    });

    it('FAILS CLOSED and fails the run (to be RETRIED) when STRIPE_PRO_PRICE_ID is unset', async () => {
      // A deployment that forgot the variable must stop granting PRO, not grant
      // it to every price — the failure mode of an assertion decides whether it
      // is one. But the delivery is not the customer's fault and nothing about
      // it is wrong: the worker has its own environment, so a failed run here
      // means the grant lands by itself (a retry, or a replay of the delivery)
      // once the variable is set, instead of being lost the moment the event
      // is marked processed.
      delete process.env.STRIPE_PRO_PRICE_ID;
      stripeEvent({
        id: 'evt_no_price_env',
        type: 'customer.subscription.created',
        data: { object: proSub() },
      });
      userFindBy.mockResolvedValue({ id: 'user-1' });
      const res = await deliver();

      expect(res).toBe('failed');
      expect((thrown as Error).message).toMatch(/STRIPE_PRO_PRICE_ID is not set/);
      expect(subCreate).not.toHaveBeenCalled();
      expect(subFindBy).not.toHaveBeenCalled();
      expect(processedUpsert).not.toHaveBeenCalled();
    });
  });

  describe('subscription.updated: end dates come from Stripe', () => {
    it('persists current_period_end under cancel_at_period_end, NOT now', async () => {
      // The standard billing-portal cancel. Stripe sets `canceled_at` to the
      // moment of the CLICK and keeps the subscription usable until the period
      // ends; writing `new Date()` here ended the paid term weeks early.
      const periodEnd = dayjs().add(21, 'day');
      stripeEvent({
        type: 'customer.subscription.updated',
        data: {
          object: proSub({
            id: 'sub_x',
            canceled_at: dayjs().unix(),
            cancel_at_period_end: true,
            current_period_end: periodEnd.unix(),
            cancellation_details: { reason: 'cancellation_requested' },
          }),
        },
      });
      subFindBy.mockResolvedValue({ id: 'sub-cur', user_id: 'user-1' });
      const res = await deliver();
      expect(res).toBe('processed');

      expect(subFindBy).toHaveBeenCalledWith({
        where: { stripe_subscription_id: 'sub_x' },
      });
      const [, patch] = subUpdate.mock.calls[0] as [string, { ends_at: Date }];
      // Stripe timestamps are whole seconds — compare on that grid, not on ms.
      expect(patch.ends_at.getTime()).toBe(periodEnd.unix() * 1000);
      // Still PRO until the term runs out — `deleted` is what demotes.
      expect(subCreate).not.toHaveBeenCalled();
    });

    it('prefers an explicit cancel_at over the period end', async () => {
      const cancelAt = dayjs().add(3, 'day');
      stripeEvent({
        type: 'customer.subscription.updated',
        data: {
          object: proSub({
            id: 'sub_x',
            canceled_at: dayjs().unix(),
            cancel_at: cancelAt.unix(),
            cancel_at_period_end: true,
            current_period_end: dayjs().add(21, 'day').unix(),
          }),
        },
      });
      subFindBy.mockResolvedValue({ id: 'sub-cur', user_id: 'user-1' });
      await deliver();

      const [, patch] = subUpdate.mock.calls[0] as [string, { ends_at: Date }];
      expect(patch.ends_at.getTime()).toBe(cancelAt.unix() * 1000);
    });

    it('CLEARS the end date when a cancellation is undone', async () => {
      // Stripe drops cancel_at/cancel_at_period_end when a customer changes
      // their mind. The old handler early-returned unless `canceled_at` was
      // set, so an un-cancelled account stayed scheduled for expiry forever.
      stripeEvent({
        type: 'customer.subscription.updated',
        data: {
          object: proSub({
            id: 'sub_x',
            canceled_at: null,
            cancel_at: null,
            cancel_at_period_end: false,
            current_period_end: dayjs().add(21, 'day').unix(),
          }),
        },
      });
      subFindBy.mockResolvedValue({ id: 'sub-cur', user_id: 'user-1' });
      await deliver();

      expect(subUpdate).toHaveBeenCalledWith('sub-cur', {
        ends_at: null,
        cancelled_at: null,
        cancellation_reason: null,
      });
    });

    it('skips when no local row matches the stripe subscription id', async () => {
      stripeEvent({
        type: 'customer.subscription.updated',
        data: { object: proSub({ id: 'sub_unknown' }) },
      });
      subFindBy.mockResolvedValue(null);
      const res = await deliver();
      expect(res).toBe('processed');

      expect(subUpdate).not.toHaveBeenCalled();
      expect(subCreate).not.toHaveBeenCalled();
    });
  });

  describe('flexible billing mode', () => {
    // Subscriptions created on Stripe API 2025-09-30.clover or later default to
    // flexible billing mode. Their payloads keep the period end only on the
    // subscription item, and a portal cancel sets `cancel_at` to the period end
    // while leaving `cancel_at_period_end` false.
    const flexSub = (periodEnd: number, overrides: Record<string, unknown> = {}) =>
      proSub({
        id: 'sub_flex',
        billing_mode: {
          type: 'flexible',
          flexible: null,
          updated_at: periodEnd - 30 * 86400,
        },
        cancel_at: null,
        cancel_at_period_end: false,
        canceled_at: null,
        ended_at: null,
        cancellation_details: { comment: null, feedback: null, reason: null },
        items: {
          object: 'list',
          data: [
            {
              id: 'si_1',
              price: { id: PRO_PRICE_ID },
              current_period_end: periodEnd,
            },
          ],
        },
        ...overrides,
      });

    it('created: grants open-ended PRO', async () => {
      const periodEnd = dayjs().add(30, 'day').unix();
      stripeEvent({
        id: 'evt_flex_created',
        type: 'customer.subscription.created',
        data: { object: flexSub(periodEnd) },
      });
      userFindBy.mockResolvedValue({ id: 'user-1' });
      subFindBy.mockResolvedValue(null);
      subGetCurrent.mockResolvedValue(null);
      const res = await deliver();

      expect(res).toBe('processed');
      expect(subCreate).toHaveBeenCalledWith(
        expect.objectContaining({
          user_id: 'user-1',
          tier: 'PRO',
          stripe_subscription_id: 'sub_flex',
          ends_at: null,
        })
      );
    });

    it('updated: a portal cancel (cancel_at set, cancel_at_period_end false) ends at cancel_at', async () => {
      const periodEnd = dayjs().add(21, 'day').unix();
      const canceledAt = dayjs().unix();
      stripeEvent({
        id: 'evt_flex_cancel',
        type: 'customer.subscription.updated',
        data: {
          object: flexSub(periodEnd, {
            cancel_at: periodEnd,
            canceled_at: canceledAt,
            cancellation_details: {
              comment: null,
              feedback: null,
              reason: 'cancellation_requested',
            },
          }),
        },
      });
      subFindBy.mockResolvedValue({ id: 'sub-cur', user_id: 'user-1' });
      const res = await deliver();

      expect(res).toBe('processed');
      expect(subUpdate).toHaveBeenCalledWith('sub-cur', {
        ends_at: dayjs.unix(periodEnd).toDate(),
        cancelled_at: dayjs.unix(canceledAt).toDate(),
        cancellation_reason: 'cancellation_requested',
      });
      expect(billingRecord).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'PLAN_UPDATED',
          data: expect.objectContaining({
            ends_at: dayjs.unix(periodEnd).toDate().toISOString(),
          }),
        })
      );
      // Still PRO until the term runs out: `deleted` is what demotes.
      expect(subCreate).not.toHaveBeenCalled();
    });

    it('updated: undoing the cancel clears the end date', async () => {
      stripeEvent({
        id: 'evt_flex_uncancel',
        type: 'customer.subscription.updated',
        data: { object: flexSub(dayjs().add(21, 'day').unix()) },
      });
      subFindBy.mockResolvedValue({ id: 'sub-cur', user_id: 'user-1' });
      await deliver();

      expect(subUpdate).toHaveBeenCalledWith('sub-cur', {
        ends_at: null,
        cancelled_at: null,
        cancellation_reason: null,
      });
    });

    it('deleted: closes the row at ended_at and creates the FREE successor', async () => {
      const periodEnd = dayjs().subtract(1, 'hour').unix();
      stripeEvent({
        id: 'evt_flex_deleted',
        type: 'customer.subscription.deleted',
        data: {
          object: flexSub(periodEnd, {
            status: 'canceled',
            cancel_at: periodEnd,
            canceled_at: periodEnd - 86400,
            ended_at: periodEnd,
          }),
        },
      });
      subFindBy.mockResolvedValue({ id: 'sub-internal', user_id: 'user-1' });
      await deliver();

      expect(subUpdate).toHaveBeenCalledWith('sub-internal', {
        ends_at: dayjs.unix(periodEnd).toDate(),
      });
      expect(subCreate).toHaveBeenCalledWith({
        user_id: 'user-1',
        tier: 'FREE',
      });
    });
  });

  it('subscription.deleted: closes the PRO row AND creates the FREE successor', async () => {
    // The successor is what actually demotes the account: `getCurrent` returns
    // the newest row, so without it the newest row stays {tier:'PRO'} forever.
    const endedAt = dayjs().subtract(1, 'hour');
    stripeEvent({
      type: 'customer.subscription.deleted',
      data: { object: proSub({ id: 'sub_z', ended_at: endedAt.unix() }) },
    });
    userFindBy.mockResolvedValue(null);
    subFindBy.mockResolvedValue({ id: 'sub-internal', user_id: 'user-1' });
    const res = await deliver();

    expect(res).toBe('processed');
    expect(subFindBy).toHaveBeenCalledWith({
      where: { stripe_subscription_id: 'sub_z' },
    });
    const [, patch] = subUpdate.mock.calls[0] as [string, { ends_at: Date }];
    expect(patch.ends_at.getTime()).toBe(endedAt.unix() * 1000);
    expect(subCreate).toHaveBeenCalledWith({ user_id: 'user-1', tier: 'FREE' });
  });

  it('subscription.deleted: falls back to now when Stripe reports no ended_at', async () => {
    stripeEvent({
      type: 'customer.subscription.deleted',
      data: { object: proSub({ id: 'sub_z' }) },
    });
    subFindBy.mockResolvedValue({ id: 'sub-internal', user_id: 'user-1' });
    await deliver();

    expect(subUpdate).toHaveBeenCalledWith(
      'sub-internal',
      expect.objectContaining({ ends_at: expect.any(Date) })
    );
  });

  it('subscription.deleted: silent when no matching internal subscription', async () => {
    stripeEvent({
      type: 'customer.subscription.deleted',
      data: { object: proSub({ id: 'sub_z' }) },
    });
    subFindBy.mockResolvedValue(null);
    const res = await deliver();

    expect(res).toBe('processed');
    expect(subUpdate).not.toHaveBeenCalled();
    expect(subCreate).not.toHaveBeenCalled();
  });

  describe('a handler failure fails the run, so it is retried', () => {
    // A failed handler must NOT be recorded as processed. It used to be, and the
    // consequence was silent and permanent: the next delivery short-circuits as
    // a duplicate without running anything, so a transient database blip during
    // a PRO grant left a charged customer on the free tier with nothing to retry.
    it('created: throws and NO processed row when the grant write fails', async () => {
      stripeEvent({
        id: 'evt_err_created',
        type: 'customer.subscription.created',
        data: { object: proSub() },
      });
      userFindBy.mockResolvedValue({ id: 'user-1' });
      subGetCurrent.mockResolvedValue(null);
      subCreate.mockRejectedValue(new Error('db down'));
      const res = await deliver();

      expect(res).toBe('failed');
      expect(processedUpsert).not.toHaveBeenCalled();
    });

    it('updated: throws and NO processed row when the write fails', async () => {
      stripeEvent({
        id: 'evt_err_updated',
        type: 'customer.subscription.updated',
        data: {
          object: proSub({
            id: 'sub_x',
            canceled_at: dayjs().unix(),
            cancellation_details: { reason: 'cancellation_requested' },
          }),
        },
      });
      userFindBy.mockResolvedValue({ id: 'user-1' });
      subFindBy.mockResolvedValue({ id: 'sub-cur', user_id: 'user-1' });
      subUpdate.mockRejectedValue(new Error('db down'));
      const res = await deliver();

      expect(res).toBe('failed');
      expect(processedUpsert).not.toHaveBeenCalled();
    });

    it('deleted: throws and NO processed row when the read fails', async () => {
      stripeEvent({
        id: 'evt_err_deleted',
        type: 'customer.subscription.deleted',
        data: { object: proSub({ id: 'sub_z' }) },
      });
      subFindBy.mockRejectedValue(new Error('db down'));
      const res = await deliver();

      expect(res).toBe('failed');
      expect(processedUpsert).not.toHaveBeenCalled();
    });

    it('a retry after a failure RUNS the handler again', async () => {
      // The property the processed row must not defeat. Recording a failed
      // event is what turns a retryable blip into a permanent loss.
      stripeEvent({
        id: 'evt_retry_me',
        type: 'customer.subscription.created',
        data: { object: proSub() },
      });
      userFindBy.mockResolvedValue({ id: 'user-1' });
      subGetCurrent.mockResolvedValue(null);

      const processed = rememberProcessed();
      const failure = new Error('deadlock detected');
      subCreate.mockRejectedValueOnce(failure).mockResolvedValue({});

      const first = await deliver();
      expect(first).toBe('failed');
      // The error itself, so the failed run shows the cause.
      expect(thrown).toBe(failure);
      expect(processed.size).toBe(0);

      const second = await deliver();
      expect(second).toBe('processed');
      expect(subCreate).toHaveBeenCalledTimes(2);
      expect([...processed]).toEqual(['evt_retry_me']);
    });

    it('fails the run when the event cannot be marked processed, and the retry grants nothing twice', async () => {
      stripeEvent({
        id: 'evt_mark_fails',
        type: 'customer.subscription.created',
        data: { object: proSub() },
      });
      userFindBy.mockResolvedValue({ id: 'user-1' });
      subGetCurrent.mockResolvedValue(null);
      // The grant's own idempotency: the row exists once it has been created.
      subFindBy.mockImplementation(async () =>
        subCreate.mock.calls.length ? { id: 'sub-row', stripe_subscription_id: 'sub_new' } : null
      );
      const processed = rememberProcessed();
      const write = processedUpsert.getMockImplementation();
      processedUpsert.mockRejectedValueOnce(new Error('db down'));

      await expect(deliver()).resolves.toBe('failed');
      expect(subCreate).toHaveBeenCalledTimes(1);
      expect(processed.size).toBe(0);

      processedUpsert.mockImplementation(write as never);
      await expect(deliver()).resolves.toBe('processed');
      expect(subCreate).toHaveBeenCalledTimes(1);
      expect(billingRecord).toHaveBeenCalledTimes(1);
      expect([...processed]).toEqual(['evt_mark_fails']);
    });

    it('fails the run when the processed lookup itself fails, before any handler runs', async () => {
      stripeEvent({
        id: 'evt_lookup_fails',
        type: 'customer.subscription.created',
        data: { object: proSub() },
      });
      processedFindUnique.mockRejectedValue(new Error('db down'));

      await expect(deliver()).resolves.toBe('failed');
      expect(userFindBy).not.toHaveBeenCalled();
      expect(subCreate).not.toHaveBeenCalled();
    });

    it('created: a redelivery never mints a SECOND PRO row for the same stripe id', async () => {
      // Retries are only safe because `created` is idempotent. A retry after a
      // partial success (row written, processed-write failed) would otherwise
      // expire the fresh row and mint a duplicate.
      stripeEvent({
        id: 'evt_partial',
        type: 'customer.subscription.created',
        data: { object: proSub() },
      });
      userFindBy.mockResolvedValue({ id: 'user-1' });
      subFindBy.mockResolvedValue({
        id: 'sub-existing',
        stripe_subscription_id: 'sub_new',
      });
      const res = await deliver();

      expect(res).toBe('processed');
      expect(subCreate).not.toHaveBeenCalled();
      expect(subUpdate).not.toHaveBeenCalled();
      expect(billingRecord).not.toHaveBeenCalled();
      expect(processedUpsert).toHaveBeenCalledWith(markedProcessed('evt_partial'));
    });
  });

  // NOTE: idempotency is verified here against an in-memory Set that simulates the
  // processed_webhook_event.event_id unique constraint. It does NOT exercise the
  // real Postgres unique index or two runs of one event at once (the task's
  // queue runs one event at a time).
  describe('idempotency: an event already handled is not handled again', () => {
    it('a duplicate delivery of the same event.id is processed once', async () => {
      stripeEvent({
        id: 'evt_dup_1',
        type: 'customer.subscription.created',
        data: { object: proSub() },
      });
      userFindBy.mockResolvedValue({ id: 'user-1' });
      subGetCurrent.mockResolvedValue(null);

      // Mirrors the table's unique constraint: findUnique returns a row once the event is marked.
      rememberProcessed();

      const first = await deliver();
      expect(first).toBe('processed');
      expect(subCreate).toHaveBeenCalledTimes(1);

      const second = await deliver();
      expect(second).toBe('duplicate');
      expect(subCreate).toHaveBeenCalledTimes(1);
      expect(billingRecord).toHaveBeenCalledTimes(1);
      // A duplicate reads the processed row and nothing else.
      expect(userFindBy).toHaveBeenCalledTimes(1);
      expect(processedUpsert).toHaveBeenCalledTimes(1);
    });

    it('an ignored event type is a duplicate the second time, too', async () => {
      stripeEvent({ id: 'evt_dup_ignored', type: 'invoice.paid', data: { object: {} } });
      rememberProcessed();

      await expect(deliver()).resolves.toBe('ignored');
      await expect(deliver()).resolves.toBe('duplicate');
      expect(processedUpsert).toHaveBeenCalledTimes(1);
    });
  });
});

describe('handleStripeEvent error reports', () => {
  let captured: Array<{ error: unknown; context: ReportContext }>;

  beforeEach(() => {
    process.env.STRIPE_PRO_PRICE_ID = PRO_PRICE_ID;
    [
      userFindBy,
      subGetCurrent,
      subUpdate,
      subCreate,
      subFindBy,
      processedFindUnique,
      processedUpsert,
      billingRecord,
      loggerError,
    ].forEach(m => m.mockReset());
    processedFindUnique.mockResolvedValue(null);
    processedUpsert.mockResolvedValue({});
    captured = [];
    setErrorReporter({
      capture: (error, context) => {
        captured.push({ error, context });
      },
      flush: async () => true,
    });
  });

  afterEach(() => {
    delete process.env.STRIPE_PRO_PRICE_ID;
    setErrorReporter(null);
    vi.restoreAllMocks();
  });

  it('reports a price mismatch as an error and returns refused, the event marked processed', async () => {
    stripeEvent({
      id: 'evt_mismatch',
      type: 'customer.subscription.created',
      data: {
        object: proSub({ items: { data: [{ price: { id: 'price_other' } }] } }),
      },
    });
    userFindBy.mockResolvedValue({ id: 'user-1' });

    const res = await deliver();

    expect(res).toBe('refused');
    expect(captured).toHaveLength(1);
    expect(captured[0].context).toEqual({
      surface: 'stripe.price_mismatch',
      level: 'error',
      tags: {
        provider: 'stripe',
        stripe_event_id: 'evt_mismatch',
        stripe_subscription_id: 'sub_new',
        subscription_status: 'active',
      },
    });
  });

  it('reports a failed handler once (the run that is retried), with the event type and id only', async () => {
    const failure = new Error('db down');
    stripeEvent({
      id: 'evt_err',
      type: 'customer.subscription.created',
      data: { object: proSub() },
    });
    userFindBy.mockResolvedValue({ id: 'user-1' });
    subGetCurrent.mockResolvedValue(null);
    subFindBy.mockResolvedValue(null);
    subCreate.mockRejectedValue(failure);

    const res = await deliver();

    expect(res).toBe('failed');
    expect(captured).toHaveLength(1);
    expect(captured[0].error).toBe(failure);
    expect(captured[0].context).toEqual({
      surface: 'stripe.handler',
      tags: {
        provider: 'stripe',
        event: 'customer.subscription.created',
        stripe_event_id: 'evt_err',
      },
    });
  });

  it('reports nothing for a grant that succeeds', async () => {
    stripeEvent({
      id: 'evt_ok',
      type: 'customer.subscription.created',
      data: { object: proSub() },
    });
    userFindBy.mockResolvedValue({ id: 'user-1' });
    subGetCurrent.mockResolvedValue(null);
    subFindBy.mockResolvedValue(null);
    subCreate.mockResolvedValue({});

    const res = await deliver();

    expect(res).toBe('processed');
    expect(captured).toEqual([]);
  });
});
