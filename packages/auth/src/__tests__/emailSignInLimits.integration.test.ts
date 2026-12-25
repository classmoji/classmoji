/**
 * The limits on signing up and signing in by email (../emailSignInLimits.ts),
 * through the REAL `auth.handler` against a REAL Postgres, with better-auth's
 * limiter on (as in production) and a fake clock:
 *
 *   - a class signs up, enters its code and signs in from one address;
 *   - one email from one address keeps a tight limit, whatever its spelling,
 *     and no other address is held to it;
 *   - failed passwords and codes, sign-ups and mails are capped per address;
 *   - a refusal is the same for an email with an account and one without.
 *
 * SAFETY: fixtures are namespaced with a fresh uuid and deleted in afterAll.
 * Skipped unless DATABASE_URL names a LOCAL, non-shared database.
 */

import { randomInt, randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

process.env.WEBAPP_URL = 'http://localhost:3000';
process.env.BETTER_AUTH_SECRET = 'email-limits-auth-test-secret-32-chars!!';

const codes = vi.hoisted(() => new Map<string, string>());
vi.mock('@classmoji/services/auth-email', async importOriginal => ({
  ...(await importOriginal<object>()),
  sendAuthOtp: vi.fn(async (email: string, otp: string) => {
    codes.set(email, otp);
  }),
}));

const DATABASE_URL = process.env.DATABASE_URL ?? '';
const isLocal = /@(localhost|127\.0\.0\.1)[:/]/.test(DATABASE_URL);
const isSharedDevDb = /\/classmoji(\?|$)/.test(DATABASE_URL);
const RUN = Boolean(DATABASE_URL) && isLocal && !isSharedDevDb;

const BASE = 'http://localhost:3000/api/auth';
const PASSWORD = 'a-good-password-1';
const SECOND = 1000;
const MINUTE = 60 * SECOND;

describe.skipIf(!RUN)('email sign-in limits (real database)', async () => {
  const prisma = (await import('@classmoji/database')).default();
  const { auth } = await import('../server.ts');
  const suite = randomUUID().slice(0, 8);
  const ctx = await auth.$context;
  const before = { enabled: ctx.rateLimit.enabled, password: { ...ctx.password } };

  /** A fresh client address (the 198.18.0.0/15 benchmark range). */
  const newIp = () => `198.${randomInt(18, 20)}.${randomInt(0, 256)}.${randomInt(1, 255)}`;
  const emailOf = (name: string) => `${name}-${suite}@example.test`;

  const post = (path: string, ip: string, body: unknown) =>
    auth.handler(
      new Request(`${BASE}${path}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          origin: 'http://localhost:3000',
          'x-forwarded-for': ip,
        },
        body: JSON.stringify(body),
      })
    );
  const signUp = (ip: string, email: string) =>
    post('/sign-up/email', ip, { name: 'Student', email, password: PASSWORD });
  const sendCode = (ip: string, email: string) =>
    post('/email-otp/send-verification-otp', ip, { email, type: 'email-verification' });
  const verify = (ip: string, email: string, otp = codes.get(email)) =>
    post('/email-otp/verify-email', ip, { email, otp });
  const signIn = (ip: string, email: string, password = PASSWORD) =>
    post('/sign-in/email', ip, { email, password });

  /** The statuses of `times` calls, one after another. */
  const statuses = async (times: number, call: (i: number) => Promise<Response>) => {
    const seen: number[] = [];
    for (let i = 0; i < times; i++) seen.push((await call(i)).status);
    return seen;
  };
  /** A confirmed account. */
  const account = async (name: string) => {
    const email = emailOf(name);
    const ip = newIp();
    expect((await signUp(ip, email)).status).toBe(200);
    expect((await sendCode(ip, email)).status).toBe(200);
    expect((await verify(ip, email)).status).toBe(200);
    return email;
  };

  beforeAll(() => {
    ctx.rateLimit.enabled = true;
    // The limits, not the hash, are under test: hundreds of people sign in.
    ctx.password.hash = async password => `plain:${password}`;
    ctx.password.verify = async ({ hash, password }) => hash === `plain:${password}`;
  });

  // Each test starts on the hour, past every window of the one before.
  let start = Math.ceil(Date.now() / (60 * MINUTE)) * 60 * MINUTE;
  beforeEach(() => {
    start += 3 * 60 * MINUTE;
    vi.useFakeTimers({ toFake: ['Date'], now: start });
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    ctx.rateLimit.enabled = before.enabled;
    Object.assign(ctx.password, before.password);
    await prisma.verification.deleteMany({ where: { identifier: { contains: suite } } });
    await prisma.user.deleteMany({ where: { email: { contains: suite } } });
    await prisma.addressCodeCounter.deleteMany({ where: { kind: { startsWith: 'auth-' } } });
  });

  /**
   * `people` arriving evenly over `spanMs`: sign-up and code, the code 10 s
   * on, a sign-in 20 s on. Every `mistyping`-th person gets both wrong first.
   */
  const classArrives = async (label: string, people: number, spanMs: number, mistyping = 0) => {
    const ip = newIp();
    const last = spanMs - 20 * SECOND;
    const steps = Array.from({ length: people }, (_, i) => {
      const email = emailOf(`${label}${i}`);
      const at = Math.floor((last * i) / people);
      const wrong =
        mistyping && i % mistyping === 0
          ? [
              { at: at + 9 * SECOND, run: () => verify(ip, email, '00000000') },
              { at: at + 19 * SECOND, run: () => signIn(ip, email, 'mistyped-password') },
            ]
          : [];
      return [
        ...wrong,
        { at, run: () => signUp(ip, email) },
        { at, run: () => sendCode(ip, email) },
        { at: at + 10 * SECOND, run: () => verify(ip, email) },
        { at: at + 20 * SECOND, run: () => signIn(ip, email) },
      ];
    })
      .flat()
      .sort((a, b) => a.at - b.at);
    const seen: Record<number, number> = {};
    for (const step of steps) {
      vi.setSystemTime(start + step.at);
      const { status } = await step.run();
      seen[status] = (seen[status] ?? 0) + 1;
    }
    expect(Date.now() - start).toBeLessThanOrEqual(spanMs);
    return seen;
  };

  it('lets 100 people sign up, enter their code and sign in from one address in two minutes', async () => {
    expect(await classArrives('hundred', 100, 2 * MINUTE)).toEqual({ 200: 400 });
  }, 120_000);

  it('and with every tenth of them mistyping the code and the password once', async () => {
    expect(await classArrives('typos', 100, 2 * MINUTE, 10)).toEqual({
      200: 400,
      400: 10,
      401: 10,
    });
  }, 120_000);

  it('and 300 people over ten minutes', async () => {
    expect(await classArrives('lecture', 300, 10 * MINUTE)).toEqual({ 200: 1200 });
  }, 240_000);

  it.each([
    ['/sign-in/email', 5, { password: 'wrong-password' }],
    ['/sign-up/email', 3, { name: 'Student', password: PASSWORD }],
    ['/email-otp/send-verification-otp', 3, { type: 'email-verification' }],
    ['/email-otp/request-password-reset', 3, {}],
    ['/email-otp/verify-email', 5, { otp: '00000000' }],
    ['/email-otp/reset-password', 5, { otp: '00000000', password: PASSWORD }],
  ])(
    '%s takes %i a minute for one email from one address, alike with and without an account',
    async (path, max, body) => {
      const known = await account(`known${path.replaceAll('/', '-')}`);
      const unknown = emailOf(`unknown${path.replaceAll('/', '-')}`);
      const refusals: string[] = [];
      for (const email of [known, unknown]) {
        const ip = newIp();
        // Late in a minute, so the tries run over into the next one.
        vi.setSystemTime(start + 10 * MINUTE + 59 * SECOND);
        const first = await statuses(max, () => post(path, ip, { email, ...body }));
        expect(first).not.toContain(429);
        vi.setSystemTime(start + 11 * MINUTE + SECOND);
        // Another spelling of the same email is the same email.
        const spelled = path.startsWith('/sign') ? email.toUpperCase() : ` ${email.toUpperCase()} `;
        const refused = await post(path, ip, { email: spelled, ...body });
        expect(refused.status).toBe(429);
        refusals.push(await refused.text());
        // Nobody else is held to it: another email here, this email elsewhere.
        const other = await post(path, ip, { email: `other-${email}`, ...body });
        expect(other.status).not.toBe(429);
        const elsewhere = await post(path, newIp(), { email, ...body });
        expect(elsewhere.status).not.toBe(429);
        // And it clears.
        vi.setSystemTime(start + 13 * MINUTE);
        expect((await post(path, ip, { email, ...body })).status).not.toBe(429);
      }
      expect(refusals[0]).toBe(refusals[1]);
      expect(JSON.parse(refusals[0]!).message).toBe('Too many requests. Please try again later.');
    },
    60_000
  );

  it('refuses every sign-in from an address after 30 failed ones, and counts no good one', async () => {
    const email = await account('regular');
    const ip = newIp();
    // Good sign-ins, more than the limit on failed ones, take none of it.
    const people = await Promise.all([1, 2, 3, 4, 5, 6, 7, 8].map(i => account(`good${i}`)));
    for (const person of people)
      expect(await statuses(5, () => signIn(ip, person))).toEqual(Array(5).fill(200));

    const failed = await statuses(30, i => signIn(ip, emailOf(`sprayed${i}`), 'one-password-1'));
    expect(failed).toEqual(Array(30).fill(401));
    expect((await signIn(ip, emailOf('sprayed30'), 'one-password-1')).status).toBe(429);
    expect((await signIn(ip, email)).status).toBe(429);
    // Wrong codes share the count; another address is untouched.
    expect((await verify(ip, emailOf('sprayed31'), '00000000')).status).toBe(429);
    expect((await signIn(newIp(), email)).status).toBe(200);
    vi.setSystemTime(start + 2 * MINUTE);
    expect((await signIn(ip, email)).status).toBe(200);
  }, 60_000);

  it('holds that limit for tries sent at once', async () => {
    const ip = newIp();
    const answers = await Promise.all(
      Array.from({ length: 60 }, (_, i) => signIn(ip, emailOf(`parallel${i}`), 'one-password-1'))
    );
    expect(answers.filter(r => r.status === 401).length).toBeLessThanOrEqual(30);
    expect(answers.filter(r => r.status === 429).length).toBeGreaterThanOrEqual(30);
  }, 60_000);

  it('takes 30 right passwords in the same instant, and the rest on their next try', async () => {
    const people: string[] = [];
    for (let i = 0; i < 40; i++) people.push(await account(`instant${i}`));
    const ip = newIp();
    const first = await Promise.all(people.map(email => signIn(ip, email)));
    expect(first.filter(r => r.status === 200).length).toBeGreaterThanOrEqual(30);
    const refused = people.filter((_, i) => first[i]!.status === 429);
    const next = await Promise.all(refused.map(email => signIn(ip, email)));
    expect(next.map(r => r.status)).toEqual(refused.map(() => 200));
  }, 60_000);

  it('counts a right password for an unconfirmed email as failed: each one mails a code', async () => {
    const ip = newIp();
    for (let i = 0; i < 30; i++) {
      expect((await signUp(newIp(), emailOf(`unconfirmed${i}`))).status).toBe(200);
      expect((await signIn(ip, emailOf(`unconfirmed${i}`))).status).toBe(403);
    }
    expect((await signIn(ip, emailOf('unconfirmed0'))).status).toBe(429);
  }, 60_000);

  it('holds one email to its limit for tries sent at once', async () => {
    const email = await account('one');
    const ip = newIp();
    const answers = await Promise.all(Array.from({ length: 20 }, () => signIn(ip, email, 'wrong')));
    expect(answers.filter(r => r.status !== 429).length).toBeLessThanOrEqual(5);
  }, 60_000);

  it('caps sign-ups and mails per address over an hour', async () => {
    const { countAttempt } = await import('@classmoji/services/address-code');
    const { EMAIL_SIGN_IN_LIMITS } = await import('../emailSignInLimits.ts');
    // Room for a lecture of 500, twice.
    expect(EMAIL_SIGN_IN_LIMITS.signUps.max).toBeGreaterThanOrEqual(1000);
    expect(EMAIL_SIGN_IN_LIMITS.mails.max).toBeGreaterThanOrEqual(1000);
    // Counted to one short of each cap.
    const ip = newIp();
    await countAttempt(EMAIL_SIGN_IN_LIMITS.signUps, ip);
    await countAttempt(EMAIL_SIGN_IN_LIMITS.mails, ip);
    for (const { kind, max } of [EMAIL_SIGN_IN_LIMITS.signUps, EMAIL_SIGN_IN_LIMITS.mails])
      await prisma.addressCodeCounter.updateMany({
        where: { kind, window_start: new Date(start) },
        data: { count: max - 1 },
      });
    expect((await signUp(ip, emailOf('cap1'))).status).toBe(200);
    expect((await signUp(ip, emailOf('cap2'))).status).toBe(429);
    expect((await sendCode(ip, emailOf('cap1'))).status).toBe(200);
    expect((await sendCode(ip, emailOf('cap2'))).status).toBe(429);
    const reset = await post('/email-otp/request-password-reset', ip, { email: emailOf('cap3') });
    expect(reset.status).toBe(429);
    expect((await signUp(newIp(), emailOf('cap2'))).status).toBe(200);
  }, 60_000);

  it('takes 200 a minute in all from one address, on each path', async () => {
    const ip = newIp();
    // One email's refused tries take none of it.
    expect((await statuses(20, () => sendCode(ip, emailOf('many0')))).slice(3)).toEqual(
      Array(17).fill(429)
    );
    const emailRows = () =>
      prisma.addressCodeCounter.count({
        where: { kind: 'auth-email-ip', window_start: new Date(start) },
      });
    const rows = await emailRows();
    const seen = await statuses(197, i => sendCode(ip, emailOf(`many${i + 1}`)));
    expect(seen).toEqual(Array(197).fill(200));
    // Past it nothing more is counted per email, so no more rows are written.
    expect(await statuses(20, i => sendCode(ip, emailOf(`more${i}`)))).toEqual(Array(20).fill(429));
    expect((await emailRows()) - rows).toBe(197);
    expect((await signIn(ip, emailOf('many0'))).status).toBe(401);
  }, 60_000);

  it('stores no email and no address, and counts nothing for a call inside the server', async () => {
    await prisma.addressCodeCounter.deleteMany({ where: { kind: { startsWith: 'auth-' } } });
    const email = emailOf('stored');
    const ip = newIp();
    await signIn(ip, email);
    const rows = await prisma.addressCodeCounter.findMany({
      where: { kind: { startsWith: 'auth-' } },
    });
    expect(rows).toHaveLength(3);
    for (const row of rows) expect(row.key).toMatch(/^[0-9a-f]{64}$/);

    await expect(auth.api.signInEmail({ body: { email, password: 'wrong' } })).rejects.toThrow();
    expect(
      await prisma.addressCodeCounter.count({ where: { kind: { startsWith: 'auth-' } } })
    ).toBe(3);
  });

  it('refuses the sign-in when a count cannot be written, and not when one cannot be given back', async () => {
    const email = await account('store');
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const execute = vi.spyOn(prisma, '$executeRaw').mockRejectedValue(new Error('store down'));
    expect((await signIn(newIp(), email)).status).toBe(200);
    execute.mockRestore();
    vi.spyOn(prisma, '$queryRaw').mockRejectedValue(new Error('store down'));
    expect((await signIn(newIp(), email)).status).toBe(500);
  });

  it('is off where better-auth’s limiter is (local dev)', async () => {
    ctx.rateLimit.enabled = false;
    try {
      const ip = newIp();
      const seen = await statuses(8, () => signIn(ip, emailOf('dev'), 'wrong-password'));
      expect(seen).toEqual(Array(8).fill(401));
    } finally {
      ctx.rateLimit.enabled = true;
    }
  });
});
