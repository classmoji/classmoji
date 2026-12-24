import { AbortTaskRunError, logger, webhook, webhooks } from '@trigger.dev/sdk';
import type Stripe from 'stripe';
import { handleGithubEvent } from '../webhooks/github.ts';
import { handleGitlabEvent } from '../webhooks/gitlab.ts';
import { handleStripeEvent } from '../webhooks/stripe.ts';
import { handleResendEvent, type ResendEvent } from '../webhooks/resend.ts';

/**
 * Every webhook Classmoji receives, on Trigger.dev's hosted endpoints.
 *
 * An endpoint is one URL per environment (dev, staging, production), shown on
 * the environment's Webhooks page. Trigger.dev checks each delivery against
 * the endpoint's signing secret, answers the provider 200, and only then
 * starts a run of the task below whose filter accepts the event. So:
 *
 *  - A delivery that fails verification starts nothing and reaches no code
 *    here. The secret lives on the endpoint, not in the worker's environment
 *    (packages/tasks/src/scripts/setWebhookSecrets.ts sets each one).
 *  - The provider never sees a handler fail. A run that throws is retried
 *    here (`retry`), and a delivery whose run failed for good is replayed from
 *    the Webhooks page: handlers must stay safe to repeat.
 *  - A filter reads only the delivery (body, headers). "Is this ours" needs
 *    the database, so it is the first thing each handler asks, and a miss ends
 *    the run without starting another.
 *
 * The handlers live in `src/webhooks/`; each provider's events and what they
 * start are in `packages/tasks/README.md`.
 *
 * Gitlab has one endpoint per Gitlab, because an endpoint holds one secret and
 * each Gitlab's hooks carry that Gitlab's own token: see
 * `gitlabInstance.webhookEndpointHost`.
 */

/**
 * These runs only look something up and start the task that does the work, so
 * they take the smallest machine that holds the worker's bundle.
 */
const ROUTER_MACHINE = 'small-1x' as const;

/** A run that failed on a blip (the database, Trigger.dev's API) tries again. */
const ROUTER_RETRY = {
  maxAttempts: 4,
  minTimeoutInMs: 2_000,
  maxTimeoutInMs: 60_000,
  factor: 3,
  randomize: true,
} as const;

/**
 * When Trigger.dev took the delivery in: the run was created then. A delivery
 * replayed from the Webhooks page gets the replay time instead.
 */
const receivedAt = (ctx: { run: { createdAt: Date | string } }): Date => {
  const at = new Date(ctx.run.createdAt);
  return Number.isNaN(at.getTime()) ? new Date() : at;
};

// ─── Github ──────────────────────────────────────────────────────────────────

export const githubEndpoint = webhooks.endpoint.define({
  id: 'github',
  // Typed loosely on purpose: the handlers check each field they read.
  source: webhooks.github<Record<string, unknown>>(),
  description: "The Github App's webhook (push, issues, organization, installation)",
});

export const githubWebhook = webhook({
  id: 'webhook-github',
  endpoint: githubEndpoint,
  // The App also sends events Classmoji never subscribed to on purpose
  // (installation_repositories, and whatever an App owner ticks); only these
  // have a handler.
  filter:
    "header.x-github-event == 'push' || (header.x-github-event == 'issues' && event.action in ['closed', 'reopened', 'deleted']) || (header.x-github-event == 'organization' && event.action == 'member_added') || (header.x-github-event == 'installation' && event.action in ['created', 'deleted', 'suspend', 'unsuspend'])",
  machine: ROUTER_MACHINE,
  retry: ROUTER_RETRY,
  maxDuration: 120,
  onEvent: async ({ event, headers, ctx }) => {
    await handleGithubEvent(headers.get('x-github-event'), event, receivedAt(ctx));
  },
});

// ─── Gitlab ──────────────────────────────────────────────────────────────────

const GITLAB_FILTER =
  "header.x-gitlab-event == 'Push Hook' || (header.x-gitlab-event == 'Issue Hook' && event.object_attributes.action in ['close', 'reopen'])";

const gitlabOnEvent = async ({
  event,
  headers,
  endpoint,
  ctx,
}: {
  event: unknown;
  headers: Headers;
  endpoint?: { declaredId?: string | null };
  ctx: { run: { createdAt: Date | string } };
}) => {
  const handled = await handleGitlabEvent(
    endpoint?.declaredId,
    headers.get('x-gitlab-event'),
    event,
    receivedAt(ctx)
  );
  if (!handled) {
    // A project of another Gitlab than this endpoint's, or of one Classmoji
    // does not trust: carrying the endpoint's token does not make it ours.
    logger.warn('Gitlab webhook ignored: not a project of this endpoint’s Gitlab', {
      endpoint: endpoint?.declaredId ?? null,
    });
  }
};

/** The default Gitlab (gitlab.com unless GITLAB_URL says otherwise). */
export const gitlabEndpoint = webhooks.endpoint.define({
  id: 'gitlab',
  source: webhooks.gitlab(),
  description: 'Project hooks of the default Gitlab (gitlab.com)',
});

export const gitlabWebhook = webhook({
  id: 'webhook-gitlab',
  endpoint: gitlabEndpoint,
  filter: GITLAB_FILTER,
  machine: ROUTER_MACHINE,
  retry: ROUTER_RETRY,
  maxDuration: 120,
  onEvent: gitlabOnEvent,
});

/** Classmoji's own Gitlab, gitlab.classmoji.io. */
export const gitlabClassmojiEndpoint = webhooks.endpoint.define({
  id: 'gitlab-classmoji',
  source: webhooks.gitlab(),
  description: 'Project hooks of gitlab.classmoji.io',
});

export const gitlabClassmojiWebhook = webhook({
  id: 'webhook-gitlab-classmoji',
  endpoint: gitlabClassmojiEndpoint,
  filter: GITLAB_FILTER,
  machine: ROUTER_MACHINE,
  retry: ROUTER_RETRY,
  maxDuration: 120,
  onEvent: gitlabOnEvent,
});

// ─── Stripe ──────────────────────────────────────────────────────────────────

export const stripeEndpoint = webhooks.endpoint.define({
  id: 'stripe',
  source: webhooks.stripe<Stripe.Event>(),
  description: 'Subscription events (Pro)',
});

export const stripeWebhook = webhook({
  id: 'webhook-stripe',
  endpoint: stripeEndpoint,
  filter:
    "event.type in ['customer.subscription.created', 'customer.subscription.updated', 'customer.subscription.deleted']",
  machine: ROUTER_MACHINE,
  // Stripe was answered 200 when the delivery was taken in, so these retries
  // are what its own redeliveries used to be: the recovery path of a one-shot
  // grant. Spread over about a day, enough for a missing STRIPE_PRO_PRICE_ID
  // to be set and deployed.
  retry: {
    maxAttempts: 12,
    minTimeoutInMs: 30_000,
    maxTimeoutInMs: 4 * 60 * 60 * 1000,
    factor: 3,
    randomize: true,
  },
  // One event at a time: `created` and `updated` arrive together, and each
  // reads the subscription row the other may be writing.
  queue: { concurrencyLimit: 1 },
  maxDuration: 120,
  onEvent: async ({ event }) => {
    const outcome = await handleStripeEvent(event as Stripe.Event);
    logger.info('Stripe event handled', { id: event.id, type: event.type, outcome });
    // Someone paid for a price that is not in STRIPE_PRO_PRICE_ID and got no
    // tier. The event is finished (a retry would answer the same), so fail the
    // run without retrying: a failed run is what alerts a person here.
    if (outcome === 'refused') {
      throw new AbortTaskRunError(
        `Stripe event ${event.id}: the subscription's price is not a Pro price; no tier granted`
      );
    }
  },
});

// ─── Resend ──────────────────────────────────────────────────────────────────

export const resendEndpoint = webhooks.endpoint.define({
  id: 'resend',
  source: webhooks.resend<ResendEvent>(),
  description: 'Email delivery events, for form magic links',
});

export const resendWebhook = webhook({
  id: 'webhook-resend',
  endpoint: resendEndpoint,
  filter:
    "event.type in ['email.bounced', 'email.delivery_delayed', 'email.complained', 'email.delivered']",
  machine: ROUTER_MACHINE,
  retry: ROUTER_RETRY,
  maxDuration: 60,
  onEvent: async ({ event }) => {
    await handleResendEvent(event);
  },
});
