import { describe, it, expect, vi, beforeEach } from 'vitest';

/**
 * Resend delivery events, as the `webhook-resend` task hands them to
 * `handleResendEvent`: what a bounce writes, and what writes nothing.
 *
 * Trigger.dev checks the Svix signature and its timestamp against the
 * endpoint's secret before a run starts, so a tampered, unsigned or replayed
 * delivery reaches no code here and there is nothing of that to test.
 */

const updateMany = vi.fn();
const info = vi.fn();

vi.mock('@trigger.dev/sdk', () => ({
  logger: { info: (...a: unknown[]) => info(...a), warn: vi.fn(), error: vi.fn() },
}));

vi.mock('@classmoji/database', () => ({
  getPrisma: () => ({ formMagicToken: { updateMany } }),
  default: () => ({ formMagicToken: { updateMany } }),
}));

const { handleResendEvent } = await import('../resend.ts');

const bounce = (emailId = 'msg-abc') => ({
  type: 'email.bounced',
  created_at: new Date().toISOString(),
  data: {
    email_id: emailId,
    to: ['student@school.edu'],
    subject: 'Confirm your response',
    bounce: {
      type: 'Permanent',
      subType: 'General',
      message: 'The recipient does not exist.',
    },
  },
});

beforeEach(() => {
  updateMany.mockReset();
  updateMany.mockResolvedValue({ count: 1 });
  info.mockReset();
});

describe('what an event does', () => {
  it('marks the token the bounce names, with the provider reason', async () => {
    await expect(handleResendEvent(bounce('msg-xyz'))).resolves.toBe(1);

    expect(updateMany).toHaveBeenCalledTimes(1);
    expect(updateMany).toHaveBeenCalledWith({
      where: { provider_message_id: 'msg-xyz' },
      data: {
        delivery_state: 'BOUNCED',
        delivery_detail: 'Permanent/General: The recipient does not exist.',
      },
    });
  });

  it('keeps what the bounce does say when parts of it are missing', async () => {
    const detailFor = async (bounceInfo: unknown) => {
      updateMany.mockClear();
      await handleResendEvent({
        type: 'email.bounced',
        data: { email_id: 'm', bounce: bounceInfo as never },
      });
      return updateMany.mock.calls[0][0].data.delivery_detail;
    };

    expect(await detailFor({ type: 'Transient', message: 'Mailbox full' })).toBe(
      'Transient: Mailbox full'
    );
    expect(await detailFor({ type: 'Permanent', subType: 'Suppressed' })).toBe(
      'Permanent/Suppressed'
    );
    expect(await detailFor({ message: 'No such user' })).toBe('No such user');
    // A subtype with no type says nothing on its own.
    expect(await detailFor({ subType: 'General' })).toBeNull();
    expect(await detailFor({})).toBeNull();
    expect(await detailFor(undefined)).toBeNull();
  });

  it('records a delayed delivery without calling it a failure', async () => {
    await handleResendEvent({ type: 'email.delivery_delayed', data: { email_id: 'msg-slow' } });

    expect(updateMany).toHaveBeenCalledWith({
      where: { provider_message_id: 'msg-slow' },
      data: {
        delivery_state: 'DELAYED',
        delivery_detail: 'The provider is still trying to deliver this message.',
      },
    });
  });

  it('records a spam complaint', async () => {
    await handleResendEvent({ type: 'email.complained', data: { email_id: 'msg-spam' } });

    expect(updateMany).toHaveBeenCalledWith({
      where: { provider_message_id: 'msg-spam' },
      data: {
        delivery_state: 'COMPLAINED',
        delivery_detail: 'The recipient marked this message as spam.',
      },
    });
  });

  it('records a delivery, with no detail', async () => {
    await handleResendEvent({ type: 'email.delivered', data: { email_id: 'msg-ok' } });

    expect(updateMany).toHaveBeenCalledWith({
      where: { provider_message_id: 'msg-ok' },
      data: { delivery_state: 'DELIVERED', delivery_detail: null },
    });
  });

  it('returns how many form links it updated', async () => {
    updateMany.mockResolvedValue({ count: 3 });

    await expect(handleResendEvent(bounce())).resolves.toBe(3);
  });

  it('logs the message id, state and count of a recorded event, nothing of the mail', async () => {
    await handleResendEvent(bounce('msg-logged'));

    expect(info).toHaveBeenCalledTimes(1);
    expect(info).toHaveBeenCalledWith(expect.any(String), {
      emailId: 'msg-logged',
      state: 'BOUNCED',
      tokens: 1,
    });
    const logged = JSON.stringify(info.mock.calls);
    expect(logged).not.toContain('student@school.edu');
    expect(logged).not.toContain('Confirm your response');
  });

  /**
   * THE NO-OP THAT MUST NOT BE AN ERROR.
   *
   * The endpoint sees every email event for the whole Resend account — roster
   * invitations, notifications, grade mail. Almost none of them are form magic
   * tokens. `updateMany` matching nothing must end the run quietly: a throw
   * would retry, four times, a delivery that can never match.
   */
  it('is a quiet no-op for a message id it has never seen', async () => {
    updateMany.mockResolvedValue({ count: 0 });

    await expect(handleResendEvent(bounce('msg-belongs-to-something-else'))).resolves.toBe(0);

    expect(updateMany).toHaveBeenCalledTimes(1);
    expect(info).not.toHaveBeenCalled();
  });

  it.each([
    ['email.some_future_event'],
    ['email.sent'],
    ['email.opened'],
    ['email.clicked'],
    ['EMAIL.BOUNCED'],
    ['bounced'],
    [''],
    [undefined],
  ])('ignores event type %j, without touching the database', async type => {
    await expect(
      handleResendEvent({ type: type as string, data: { email_id: 'msg-abc' } })
    ).resolves.toBe(0);

    expect(updateMany).not.toHaveBeenCalled();
  });

  it.each([
    ['no data', { type: 'email.bounced' }],
    ['no email_id', { type: 'email.bounced', data: {} }],
    ['an empty email_id', { type: 'email.bounced', data: { email_id: '' } }],
    ['a null email_id', { type: 'email.bounced', data: { email_id: null } }],
    // Never handed to Prisma as a filter object ({ not: … } would match rows).
    ['an email_id that is an object', { type: 'email.bounced', data: { email_id: { not: '' } } }],
    ['an email_id that is a list', { type: 'email.bounced', data: { email_id: ['msg-abc'] } }],
    ['an email_id that is a number', { type: 'email.bounced', data: { email_id: 12 } }],
  ])('ignores a known event with %s, without touching the database', async (_label, event) => {
    await expect(handleResendEvent(event as never)).resolves.toBe(0);

    expect(updateMany).not.toHaveBeenCalled();
  });

  it.each([[null], [undefined], ['email.bounced'], [42]])(
    'ignores a body that is %j, without throwing',
    async body => {
      await expect(handleResendEvent(body as never)).resolves.toBe(0);

      expect(updateMany).not.toHaveBeenCalled();
    }
  );

  it('is idempotent under redelivery, which is how a retry is safe', async () => {
    const event = bounce('msg-retry');

    await handleResendEvent(event);
    await handleResendEvent(event);

    // The same terminal state written twice: nothing observable changes.
    expect(updateMany).toHaveBeenCalledTimes(2);
    expect(updateMany.mock.calls[0][0]).toEqual(updateMany.mock.calls[1][0]);
  });

  it('throws when the database fails, so the run is retried', async () => {
    const failure = new Error('connection lost');
    updateMany.mockRejectedValue(failure);

    // The same error object, not a wrapper: the run's failure shows the cause.
    await expect(handleResendEvent(bounce())).rejects.toBe(failure);
    expect(info).not.toHaveBeenCalled();
  });
});
