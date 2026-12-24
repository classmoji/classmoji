import { logger } from '@trigger.dev/sdk';
import { getPrisma } from '@classmoji/database';

/**
 * Resend delivery webhooks, as the `webhook-resend` task hands them over
 * (workflows/webhooks.ts): the only place this system learns that a
 * verification email did not arrive. Trigger.dev has already checked the
 * delivery's Svix signature and timestamp against the endpoint's secret.
 *
 * Why it matters here more than for most mail: a public form response is
 * authenticated by a magic link and nothing else. If the link does not reach
 * the mailbox, the response sits at PENDING_VERIFICATION forever and looks, to
 * staff, exactly like somebody who changed their mind. A bounce is the
 * difference between "they never finished" and "we could never reach them",
 * and only the provider knows which.
 */

/** The delivery states this handler is prepared to write. */
type DeliveryState = 'DELIVERED' | 'BOUNCED' | 'DELAYED' | 'COMPLAINED';

export interface ResendEvent {
  type?: string;
  data?: {
    email_id?: string;
    bounce?: { type?: string; subType?: string; message?: string };
  };
}

/**
 * What one event means for the token it names, or null to ignore it.
 *
 * Unknown types return null and are ignored: a provider adds event types
 * whenever it likes.
 */
function interpret(
  event: ResendEvent | null | undefined
): { state: DeliveryState; detail: string | null } | null {
  switch (event?.type) {
    case 'email.bounced': {
      const bounce = event?.data?.bounce;
      /**
       * Hard and soft are both recorded, and the distinction is kept in the
       * detail rather than collapsed. Resend reports it as `type`:
       * "Permanent" is a hard bounce (the address is wrong or gone — the case
       * this feature exists for), "Transient" is a full mailbox or a server
       * having a bad day. Staff need to tell them apart; the person on the form
       * only needs to know it did not arrive.
       */
      const kind = bounce?.type
        ? `${bounce.type}${bounce.subType ? `/${bounce.subType}` : ''}`
        : null;
      const detail = [kind, bounce?.message].filter(Boolean).join(': ') || null;
      return { state: 'BOUNCED', detail };
    }

    case 'email.delivery_delayed':
      return { state: 'DELAYED', detail: 'The provider is still trying to deliver this message.' };

    case 'email.complained':
      return { state: 'COMPLAINED', detail: 'The recipient marked this message as spam.' };

    case 'email.delivered':
      /**
       * Recorded for the STAFF row, which is the one surface that benefits from
       * knowing a link genuinely landed and was still never clicked. The public
       * `/delivery` endpoint deliberately never reports it — see that module for
       * why "delivered" would turn a bounce check into an address-validity
       * probe.
       */
      return { state: 'DELIVERED', detail: null };

    default:
      return null;
  }
}

/**
 * One verified Resend event. Returns how many form links it updated.
 *
 * An unknown message id is a NO-OP, never an error. The endpoint receives
 * EVERY email event for the whole Resend account (roster invitations,
 * notifications, grade mails), and almost none corresponds to a form magic
 * token. `updateMany` makes that free: no match updates no rows and raises
 * nothing, where `update` would throw P2025. It also makes a retry or replay
 * idempotent: the same terminal state is written again and nothing observable
 * changes. A database fault throws, so the run is retried.
 */
export async function handleResendEvent(event: ResendEvent): Promise<number> {
  const outcome = interpret(event);
  const emailId = event?.data?.email_id;
  // An event type we do not act on, or one with no message to act on.
  if (!outcome || typeof emailId !== 'string' || !emailId) return 0;

  const { count } = await getPrisma().formMagicToken.updateMany({
    where: { provider_message_id: emailId },
    data: { delivery_state: outcome.state, delivery_detail: outcome.detail },
  });
  if (count > 0) {
    logger.info('recorded form link delivery state', {
      emailId,
      state: outcome.state,
      tokens: count,
    });
  }
  return count;
}
