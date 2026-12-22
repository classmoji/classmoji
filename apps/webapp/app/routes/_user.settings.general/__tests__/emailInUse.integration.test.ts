/**
 * Account settings refuse a new email another account already holds, against
 * a REAL Postgres: the same address in any letter case is refused, and an
 * address that only resembles a held one (`_` or `%` where it has another
 * character) is not. The check belongs to the two email steps: any other
 * intent never reaches it.
 *
 * SAFETY: fixtures are namespaced with a fresh uuid and deleted in afterAll.
 * Skipped unless DATABASE_URL names a LOCAL, non-shared database.
 */

import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const session = vi.hoisted(() => ({ userId: '' }));
const sendCode = vi.hoisted(() => vi.fn(async () => ({ sent: true as const })));

vi.mock('@classmoji/auth/server', () => ({
  auth: { api: {} },
  requireAuth: async () => ({ userId: session.userId }),
  isViewingAsAnotherUser: async () => false,
  isSessionOpen: async () => true,
}));
vi.mock('@classmoji/auth/client', () => ({ authClient: {} }));
vi.mock('@classmoji/auth/request-impersonator', () => ({
  requestImpersonator: async () => null,
}));
vi.mock('@classmoji/services/address-code', () => ({
  sendAddressCode: sendCode,
  checkAddressCode: async () => ({ ok: false, reason: 'wrong' }),
  burnPendingAddressCodes: async () => 0,
  sendAddressChangedNotice: async () => undefined,
  bindingForSend: () => ({ binding: 'b'.repeat(43), setCookie: 'classmoji.address_code=b' }),
  readBrowserBinding: () => null,
  requestIp: () => null,
  addressCodeCheckMessage: () => 'Too many tries. Try again later.',
}));

const DATABASE_URL = process.env.DATABASE_URL ?? '';
const isLocal = /@(localhost|127\.0\.0\.1)[:/]/.test(DATABASE_URL);
const isSharedDevDb = /\/classmoji(\?|$)/.test(DATABASE_URL);
const RUN = Boolean(DATABASE_URL) && isLocal && !isSharedDevDb;

/** A send answers through `data()` (it sets the browser-binding cookie): its value. */
const valueOf = (answer: unknown) => {
  const a = answer as { type?: string; data?: unknown };
  return a?.type === 'DataWithResponseInit' ? a.data : answer;
};

describe.skipIf(!RUN)('settings: an email held by another account', () => {
  const suite = randomUUID().slice(0, 8);
  const domain = `in-use-${suite}.test`;
  let prisma: ReturnType<(typeof import('@classmoji/database'))['default']>;
  let route: typeof import('../route.tsx');
  const userIds: string[] = [];

  beforeAll(async () => {
    prisma = (await import('@classmoji/database')).default();
    route = await import('../route.tsx');
    for (const email of [
      `self-${suite}@elsewhere.test`,
      `held@${domain}`,
      `Mixed_Case@${domain}`,
    ]) {
      const { id } = await prisma.user.create({ data: { email }, select: { id: true } });
      userIds.push(id);
    }
    session.userId = userIds[0];
    // The first import of the route builds its whole module graph.
  }, 60_000);

  afterAll(async () => {
    // The email change steps count each attempt in `verification` (emailChangeRate).
    const { emailChangeStepKey } = await import('~/utils/emailChangeRate.server');
    await prisma.verification.deleteMany({
      where: { identifier: { in: userIds.map(emailChangeStepKey) } },
    });
    await prisma.user.deleteMany({ where: { id: { in: userIds } } });
  });

  const post = (body: Record<string, unknown>) =>
    route.action({
      request: new Request('http://localhost/settings/general', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      }),
    } as never);

  const IN_USE = { error: 'This email is already in use by another account.' };

  it('refuses the held address in any letter case', async () => {
    expect(await post({ intent: 'send-code', email: `HELD@${domain}` })).toEqual(IN_USE);
    expect(await post({ intent: 'send-code', email: `mixed_case@${domain}` })).toEqual(IN_USE);
    expect(await post({ intent: 'change-email', email: `held@${domain}`, code: '1' })).toEqual(
      IN_USE
    );
  });

  it('sends a code to an address that only resembles a held one', async () => {
    sendCode.mockClear();
    // The account's own address is unverified, so only the new one gets a code.
    const SENT = { codeSent: true, currentCodeSentTo: null };
    expect(valueOf(await post({ intent: 'send-code', email: `h_ld@${domain}` }))).toEqual(SENT);
    expect(valueOf(await post({ intent: 'send-code', email: `%@${domain}` }))).toEqual(SENT);
    expect(sendCode).toHaveBeenCalledTimes(2);
  });

  it('answers an unknown intent as unknown, whatever the address', async () => {
    expect(await post({ intent: 'nothing', email: `held@${domain}` })).toEqual({
      error: 'Unknown action.',
    });
  });
});
