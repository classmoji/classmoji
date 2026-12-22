/**
 * The two email change steps (send-code, change-email) are rate limited per
 * user, against a REAL Postgres (the count lives in the `verification`
 * table):
 *
 *   - under the limit both steps answer as before;
 *   - every attempt counts, whatever its outcome, and both steps share one
 *     count;
 *   - over the limit either step is refused with one plain line, whatever
 *     the address, and runs nothing of the step;
 *   - a sequential run gets exactly the limit through, then is refused;
 *   - requests sent at once never get more than the limit through;
 *   - an attempt older than the hour no longer counts;
 *   - one user's count does not limit another user;
 *   - the count's rows name no address.
 *
 * SAFETY: fixtures are namespaced with a fresh uuid and deleted in afterAll.
 * Skipped unless DATABASE_URL names a LOCAL, non-shared database.
 */

import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const session = vi.hoisted(() => ({ userId: '' }));
const sendCode = vi.hoisted(() => vi.fn(async () => ({ sent: true as const })));
// The step's address check builds its where clause with equalsIgnoringCase:
// counting its calls tells whether the step ran.
const stepsRun = vi.hoisted(() => ({ count: 0 }));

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
vi.mock('@classmoji/database/text-match', async importOriginal => {
  const real = await importOriginal<typeof import('@classmoji/database/text-match')>();
  return {
    ...real,
    equalsIgnoringCase: (...args: Parameters<typeof real.equalsIgnoringCase>) => {
      stepsRun.count += 1;
      return real.equalsIgnoringCase(...args);
    },
  };
});

const DATABASE_URL = process.env.DATABASE_URL ?? '';
const isLocal = /@(localhost|127\.0\.0\.1)[:/]/.test(DATABASE_URL);
const isSharedDevDb = /\/classmoji(\?|$)/.test(DATABASE_URL);
const RUN = Boolean(DATABASE_URL) && isLocal && !isSharedDevDb;

/** A send answers through `data()` (it sets the browser-binding cookie): its value. */
const valueOf = (answer: unknown) => {
  const a = answer as { type?: string; data?: unknown };
  return a?.type === 'DataWithResponseInit' ? a.data : answer;
};

describe.skipIf(!RUN)('settings: the email change steps are rate limited per user', () => {
  const suite = randomUUID().slice(0, 8);
  const domain = `email-change-${suite}.test`;
  const HELD = `held@${domain}`;
  const FREE = `free@${domain}`;
  let prisma: ReturnType<(typeof import('@classmoji/database'))['default']>;
  let route: typeof import('../route.tsx');
  let limit: typeof import('~/utils/emailChangeRate.server');
  let asker: string;
  let other: string;
  let burst: string;
  let stale: string;
  let steady: string;
  const userIds: string[] = [];

  beforeAll(async () => {
    prisma = (await import('@classmoji/database')).default();
    route = await import('../route.tsx');
    limit = await import('~/utils/emailChangeRate.server');
    for (const email of [
      `asker@elsewhere-${suite}.test`,
      `other@elsewhere-${suite}.test`,
      `burst@elsewhere-${suite}.test`,
      `stale@elsewhere-${suite}.test`,
      `steady@elsewhere-${suite}.test`,
      HELD,
    ]) {
      const { id } = await prisma.user.create({ data: { email }, select: { id: true } });
      userIds.push(id);
    }
    [asker, other, burst, stale, steady] = userIds;
    // The first import of the route builds its whole module graph.
  }, 60_000);

  afterAll(async () => {
    await prisma.verification.deleteMany({
      where: { identifier: { in: userIds.map(limit.emailChangeStepKey) } },
    });
    await prisma.user.deleteMany({ where: { id: { in: userIds } } });
  });

  const post = (userId: string, body: Record<string, unknown>) => {
    session.userId = userId;
    return route.action({
      request: new Request('http://localhost/settings/general', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      }),
    } as never);
  };
  const rowsOf = (userId: string) =>
    prisma.verification.findMany({
      where: { identifier: limit.emailChangeStepKey(userId) },
      select: { value: true },
    });

  const IN_USE = { error: 'This email is already in use by another account.' };
  const LIMITED = () => ({ error: limit.EMAIL_CHANGE_LIMIT_MESSAGE, limited: true });

  it('answers as before under the limit, counting every attempt across both steps', async () => {
    const max = limit.EMAIL_CHANGE_STEPS_PER_USER;
    sendCode.mockClear();
    stepsRun.count = 0;
    // Half the attempts send a code, the rest are answered "in use", on both
    // steps: each answers as before.
    for (let i = 0; i < max; i++) {
      if (i % 2 === 0) {
        expect(valueOf(await post(asker, { intent: 'send-code', email: FREE }))).toEqual({
          codeSent: true,
          currentCodeSentTo: null,
        });
      } else {
        const intent = i % 4 === 1 ? 'send-code' : 'change-email';
        expect(await post(asker, { intent, email: HELD, code: '1' })).toEqual(IN_USE);
      }
    }
    expect(stepsRun.count).toBe(max);
    expect(sendCode).toHaveBeenCalledTimes(max / 2);
  });

  it('over the limit, refuses either step whatever the address, and runs nothing of it', async () => {
    sendCode.mockClear();
    stepsRun.count = 0;
    for (const body of [
      { intent: 'send-code', email: HELD },
      { intent: 'send-code', email: FREE },
      { intent: 'change-email', email: HELD, code: '1' },
      { intent: 'change-email', email: FREE, code: '1' },
    ]) {
      expect(await post(asker, body)).toEqual(LIMITED());
    }
    expect(stepsRun.count).toBe(0);
    expect(sendCode).not.toHaveBeenCalled();
    // A refused attempt is not counted: the user holds exactly the limit.
    expect(await rowsOf(asker)).toHaveLength(limit.EMAIL_CHANGE_STEPS_PER_USER);
  });

  it('lets exactly the limit through one after another, then refuses the next', async () => {
    for (let i = 0; i < limit.EMAIL_CHANGE_STEPS_PER_USER; i++) {
      expect(await post(steady, { intent: 'send-code', email: HELD })).toEqual(IN_USE);
    }
    expect(await post(steady, { intent: 'send-code', email: HELD })).toEqual(LIMITED());
    expect(await rowsOf(steady)).toHaveLength(limit.EMAIL_CHANGE_STEPS_PER_USER);
  });

  it('lets no more than the limit through when requests arrive at once', async () => {
    stepsRun.count = 0;
    const answers = await Promise.all(
      Array.from({ length: 60 }, () => post(burst, { intent: 'send-code', email: HELD }))
    );

    const through = answers.filter(a => JSON.stringify(a) === JSON.stringify(IN_USE));
    const refused = answers.filter(a => JSON.stringify(a) === JSON.stringify(LIMITED()));
    expect(through.length + refused.length).toBe(60);
    // What the limiter guarantees: never more than the limit, each counted once.
    expect(through.length).toBeLessThanOrEqual(limit.EMAIL_CHANGE_STEPS_PER_USER);
    expect(stepsRun.count).toBe(through.length);
    expect(await rowsOf(burst)).toHaveLength(through.length);
  });

  it('no longer counts an attempt older than the hour', async () => {
    const identifier = limit.emailChangeStepKey(stale);
    const max = limit.EMAIL_CHANGE_STEPS_PER_USER;
    const rows = (expiresAt: Date) =>
      Array.from({ length: max }, () => ({ identifier, value: '', expires_at: expiresAt }));

    // A full hour of attempts that have all stopped counting.
    await prisma.verification.createMany({ data: rows(new Date(Date.now() - 1000)) });
    expect(await post(stale, { intent: 'send-code', email: HELD })).toEqual(IN_USE);
    // The old rows are gone; the new attempt is the only one counted.
    expect(await rowsOf(stale)).toHaveLength(1);

    // A full hour of attempts that still count.
    await prisma.verification.deleteMany({ where: { identifier } });
    await prisma.verification.createMany({
      data: rows(new Date(Date.now() + limit.EMAIL_CHANGE_STEPS_WINDOW_MS)),
    });
    expect(await post(stale, { intent: 'send-code', email: HELD })).toEqual(LIMITED());
    // The refused attempt took its own row back out.
    expect(await rowsOf(stale)).toHaveLength(max);
  });

  it("does not limit another user, and the count's rows name no address", async () => {
    expect(await post(other, { intent: 'send-code', email: HELD })).toEqual(IN_USE);
    expect(await post(other, { intent: 'change-email', email: HELD, code: '1' })).toEqual(IN_USE);

    const rows = [...(await rowsOf(asker)), ...(await rowsOf(other)), ...(await rowsOf(burst))];
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) expect(row.value).toBe('');
    expect(await rowsOf(other)).toHaveLength(2);
  });

  it('counts nothing for an invalid address or another intent', async () => {
    expect(await post(other, { intent: 'send-code', email: 'not an address' })).toEqual({
      error: expect.any(String),
    });
    expect(await post(other, { intent: 'nothing', email: HELD })).toEqual({
      error: 'Unknown action.',
    });
    expect(await rowsOf(other)).toHaveLength(2);
  });
});
