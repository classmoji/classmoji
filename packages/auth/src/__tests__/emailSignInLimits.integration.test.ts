/**
 * The limits on signing up and signing in by email (../emailSignInLimits.ts),
 * through the REAL `auth.handler` against a REAL Postgres, with better-auth's
 * limiter and origin checks on (as in production) and a fake clock:
 *
 *   - a class signs up, enters its code and signs in from one address;
 *   - one email from one address keeps a tight limit, whatever its spelling,
 *     and no other address is held to it;
 *   - failed passwords and codes, sign-ups and mails are capped per address,
 *     each counting only what it names;
 *   - a refusal is the same for an email with an account and one without.
 *
 * The clock runs through the last ten minutes, up to now: a code lives ten,
 * so no row this file writes looks expired to the suites beside it, nor
 * theirs to this one (better-auth deletes every expired code it passes).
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
  const { EMAIL_SIGN_IN_LIMITS: LIMITS } = await import('../emailSignInLimits.ts');
  const suite = randomUUID().slice(0, 8);
  const ctx = await auth.$context;
  const before = {
    enabled: ctx.rateLimit.enabled,
    skipOriginCheck: ctx.skipOriginCheck,
    password: { ...ctx.password },
  };

  /** A client address no test here has used (the 198.18.0.0/15 benchmark range). */
  let ips = randomInt(0, 0x10000);
  const newIp = () => `198.18.${(ips >> 8) & 255}.${ips++ & 255}`;
  const emailOf = (name: string) => `${name}-${suite}@example.test`;

  const post = (path: string, ip: string, body: unknown, headers: Record<string, string> = {}) =>
    auth.handler(
      new Request(`${BASE}${path}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          origin: 'http://localhost:3000',
          'x-forwarded-for': ip,
          ...headers,
        },
        body: JSON.stringify(body),
      })
    );
  const signUp = (ip: string, email: string, extra: Record<string, unknown> = {}) =>
    post('/sign-up/email', ip, { name: 'Student', email, password: PASSWORD, ...extra });
  const sendCode = (ip: string, email: string) =>
    post('/email-otp/send-verification-otp', ip, { email, type: 'email-verification' });
  const verify = (ip: string, email: string, otp = codes.get(email)) =>
    post('/email-otp/verify-email', ip, { email, otp });
  const signIn = (ip: string, email: string, password = PASSWORD) =>
    post('/sign-in/email', ip, { email, password });
  const askReset = (ip: string, email: string) =>
    post('/email-otp/request-password-reset', ip, { email });
  const reset = (ip: string, email: string, otp = codes.get(email), password = PASSWORD) =>
    post('/email-otp/reset-password', ip, { email, otp, password });

  /** The statuses of `times` calls, one after another. */
  const statuses = async (times: number, call: (i: number) => Promise<Response>) => {
    const seen: number[] = [];
    for (let i = 0; i < times; i++) seen.push((await call(i)).status);
    return seen;
  };
  const all = (status: number, times: number) => Array<number>(times).fill(status);
  /** A confirmed account. */
  const account = async (name: string) => {
    const email = emailOf(name);
    const ip = newIp();
    expect((await signUp(ip, email)).status).toBe(200);
    expect((await sendCode(ip, email)).status).toBe(200);
    expect((await verify(ip, email)).status).toBe(200);
    return email;
  };
  /** The counters these limits write. */
  const KINDS = ['auth-email-ip', ...Object.values(LIMITS).map(limit => limit.kind)];
  /** What `run` left counted under `kind`, all addresses together. */
  const counted = async (kind: string, run: () => Promise<unknown>) => {
    const sum = async () =>
      (await prisma.addressCodeCounter.aggregate({ where: { kind }, _sum: { count: true } }))._sum
        .count ?? 0;
    const already = await sum();
    await run();
    return (await sum()) - already;
  };

  beforeAll(() => {
    ctx.rateLimit.enabled = true;
    ctx.skipOriginCheck = false;
    // The limits, not the hash, are under test: hundreds of people sign in.
    ctx.password.hash = async password => `plain:${password}`;
    ctx.password.verify = async ({ hash, password }) => hash === `plain:${password}`;
  });

  // The start of a minute, nine and a half minutes ago at most.
  let start: number;
  beforeEach(() => {
    start = Math.ceil((Date.now() - 9.5 * MINUTE) / MINUTE) * MINUTE;
    vi.useFakeTimers({ toFake: ['Date'], now: start });
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    ctx.rateLimit.enabled = before.enabled;
    ctx.skipOriginCheck = before.skipOriginCheck;
    Object.assign(ctx.password, before.password);
    await prisma.verification.deleteMany({ where: { identifier: { contains: suite } } });
    await prisma.user.deleteMany({ where: { email: { contains: suite } } });
    await prisma.addressCodeCounter.deleteMany({ where: { kind: { in: KINDS } } });
  });

  /**
   * `people` arriving evenly from one address, the last of them done at
   * `spanMs`: sign-up and code, the code 10 s on, a sign-in 10 s after that.
   * Every tenth person gets both wrong once first (`mistyping`). A refused
   * step is tried again 5 s later.
   */
  const classArrives = async (
    label: string,
    people: number,
    spanMs: number,
    { mistyping = false } = {}
  ) => {
    const ip = newIp();
    const arriving = Array.from({ length: people }, (_, i) => {
      const email = emailOf(`${label}${i}`);
      const wrong = mistyping && i % 10 === 0;
      const steps = [
        { wait: 0, run: () => signUp(ip, email) },
        { wait: 0, run: () => sendCode(ip, email) },
        ...(wrong ? [{ wait: 8 * SECOND, run: () => verify(ip, email, '00000000') }] : []),
        { wait: wrong ? 2 * SECOND : 10 * SECOND, run: () => verify(ip, email) },
        ...(wrong ? [{ wait: 8 * SECOND, run: () => signIn(ip, email, 'mistyped-one') }] : []),
        { wait: wrong ? 2 * SECOND : 10 * SECOND, run: () => signIn(ip, email) },
      ];
      return { at: Math.floor(((spanMs - 20 * SECOND) * i) / people), steps, since: null };
    }) as {
      at: number;
      steps: { wait: number; run: () => Promise<Response> }[];
      since: number | null;
    }[];
    const seen = { allowed: 0, mistyped: 0, refused: 0, longestWait: 0 };
    for (;;) {
      const next = arriving
        .filter(person => person.steps.length > 0)
        .sort((a, b) => a.at - b.at)[0];
      if (!next) return seen;
      vi.setSystemTime(start + next.at);
      const { status } = await next.steps[0]!.run();
      next.since ??= next.at;
      if (status === 429) {
        seen.refused++;
        next.at += 5 * SECOND;
        continue;
      }
      if (status === 200) seen.allowed++;
      else seen.mistyped++;
      seen.longestWait = Math.max(seen.longestWait, (next.at - next.since) / SECOND);
      next.since = null;
      next.steps.shift();
      next.at += next.steps[0]?.wait ?? 0;
    }
  };

  it('lets 100 people sign up, enter their code and sign in from one address in two minutes', async () => {
    expect(await classArrives('hundred', 100, 2 * MINUTE, { mistyping: true })).toEqual({
      allowed: 400,
      mistyped: 20,
      refused: 0,
      longestWait: 0,
    });
  }, 120_000);

  it('and 300 people over ten minutes', async () => {
    // All of the ten minutes: from the oldest code still valid to now.
    start = vi.getRealSystemTime() - 10 * MINUTE + 10 * SECOND;
    expect(await classArrives('lecture', 300, 10 * MINUTE, { mistyping: true })).toEqual({
      allowed: 1200,
      mistyped: 60,
      refused: 0,
      longestWait: 0,
    });
  }, 240_000);

  it('and two classes of 100 in the same two minutes', async () => {
    expect(await classArrives('two', 200, 2 * MINUTE, { mistyping: true })).toEqual({
      allowed: 800,
      mistyped: 40,
      refused: 0,
      longestWait: 0,
    });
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
        vi.setSystemTime(start + 3 * MINUTE + 59 * SECOND);
        const first = await statuses(max, () => post(path, ip, { email, ...body }));
        expect(first).not.toContain(429);
        vi.setSystemTime(start + 4 * MINUTE + SECOND);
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
        // One more try opens within half a minute, and all of them after a minute more.
        vi.setSystemTime(start + 4 * MINUTE + 25 * SECOND);
        expect((await post(path, ip, { email, ...body })).status).not.toBe(429);
        vi.setSystemTime(start + 6 * MINUTE);
        expect(await statuses(max, () => post(path, ip, { email, ...body }))).not.toContain(429);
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
      expect(await statuses(5, () => signIn(ip, person))).toEqual(all(200, 5));

    const failed = await statuses(30, i => signIn(ip, emailOf(`sprayed${i}`), 'one-password-1'));
    expect(failed).toEqual(all(401, 30));
    expect((await signIn(ip, emailOf('sprayed30'), 'one-password-1')).status).toBe(429);
    expect((await signIn(ip, email)).status).toBe(429);
    // Wrong codes share the count; another address is untouched.
    expect((await verify(ip, emailOf('sprayed31'), '00000000')).status).toBe(429);
    expect((await signIn(newIp(), email)).status).toBe(200);
    vi.setSystemTime(start + MINUTE + 5 * SECOND);
    expect((await signIn(ip, email)).status).toBe(200);
  }, 60_000);

  it('holds that limit for tries sent at once', async () => {
    const ip = newIp();
    const answers = await Promise.all(
      Array.from({ length: 60 }, (_, i) => signIn(ip, emailOf(`parallel${i}`), 'one-password-1'))
    );
    expect(answers.filter(r => r.status === 401)).toHaveLength(30);
    expect(answers.filter(r => r.status === 429)).toHaveLength(30);
  }, 60_000);

  it('takes 30 right passwords in the same instant, and the rest a second later', async () => {
    const people: string[] = [];
    for (let i = 0; i < 40; i++) people.push(await account(`instant${i}`));
    const ip = newIp();
    const first = await Promise.all(people.map(email => signIn(ip, email)));
    expect(first.filter(r => r.status === 200).length).toBeGreaterThanOrEqual(30);
    const refused = people.filter((_, i) => first[i]!.status === 429);
    vi.setSystemTime(start + SECOND);
    const next = await Promise.all(refused.map(email => signIn(ip, email)));
    expect(next.map(r => r.status)).toEqual(all(200, refused.length));
  }, 60_000);

  it('counts a right password for an unconfirmed email as failed: each one mails a code', async () => {
    const email = emailOf('unconfirmed');
    expect((await signUp(newIp(), email)).status).toBe(200);
    const kept = await counted(LIMITS.failures.kind, async () =>
      expect((await signIn(newIp(), email)).status).toBe(403)
    );
    expect(kept).toBe(1);
  });

  it('counts a wrong password or code as failed, and a right one not', async () => {
    const email = await account('tried');
    const failures = (run: () => Promise<Response>) => counted(LIMITS.failures.kind, run);
    expect(await failures(() => signIn(newIp(), email, 'wrong-password'))).toBe(1);
    expect(await failures(() => signIn(newIp(), email))).toBe(0);
    expect((await askReset(newIp(), email)).status).toBe(200);
    expect(await failures(() => reset(newIp(), email, '00000000'))).toBe(1);
    expect(
      await failures(async () => {
        const res = await reset(newIp(), email);
        expect(res.status).toBe(200);
        return res;
      })
    ).toBe(0);
    expect((await sendCode(newIp(), email)).status).toBe(200);
    expect(await failures(() => verify(newIp(), email, '00000000'))).toBe(1);
    expect(await failures(() => verify(newIp(), email))).toBe(0);
  });

  it('counts no failure for a request refused before its password or code is checked', async () => {
    const email = await account('unchecked');
    await askReset(newIp(), email);
    const failures = (run: () => Promise<Response>) => counted(LIMITS.failures.kind, run);
    const refused = async (status: number, answer: Promise<Response>) => {
      const res = await answer;
      expect(res.status).toBe(status);
      return res;
    };
    expect(await failures(() => refused(400, signIn(newIp(), 'not-an-email')))).toBe(0);
    expect(await failures(() => refused(400, signIn(newIp(), email, 'x'.repeat(200))))).toBe(0);
    expect(await failures(() => refused(400, post('/sign-in/email', newIp(), {})))).toBe(0);
    expect(await failures(() => refused(400, verify(newIp(), 'not-an-email', '1')))).toBe(0);
    expect(await failures(() => refused(400, reset(newIp(), email, undefined, 'short')))).toBe(0);
    // A launch link that is gone.
    const callbackURL = '/lti/link?state=gone';
    expect(
      await failures(() =>
        refused(403, post('/sign-in/email', newIp(), { email, password: PASSWORD, callbackURL }))
      )
    ).toBe(0);
  });

  it('counts a wrong code sent with a password that is too short', async () => {
    // An account the code would move the address off (its code is checked first).
    const email = emailOf('short');
    await prisma.user.create({
      data: {
        email,
        emailVerified: false,
        accounts: {
          create: { provider_id: 'github', account_id: `short-${suite}`, username: suite },
        },
      },
    });
    await askReset(newIp(), email);
    const kept = await counted(LIMITS.failures.kind, async () =>
      expect((await reset(newIp(), email, '00000000', 'short')).status).toBe(400)
    );
    expect(kept).toBe(1);
  });

  it('holds one email to its limit for tries sent at once', async () => {
    const email = await account('one');
    const ip = newIp();
    const answers = await Promise.all(Array.from({ length: 20 }, () => signIn(ip, email, 'wrong')));
    expect(answers.filter(r => r.status !== 429)).toHaveLength(5);
  }, 60_000);

  const fill = async (limit: { kind: string; windowMs: number; max: number }, ip: string) => {
    const { countAttempt } = await import('@classmoji/services/address-code');
    await countAttempt(limit, ip);
    const { count } = await prisma.addressCodeCounter.updateMany({
      where: {
        kind: limit.kind,
        count: 1,
        window_start: new Date(Math.floor(Date.now() / limit.windowMs) * limit.windowMs),
      },
      data: { count: limit.max - 1 },
    });
    expect(count).toBeGreaterThan(0);
  };

  it('caps sign-ups and mails per address over an hour, in room for a lecture of 500', async () => {
    expect(LIMITS.signUps.max).toBeGreaterThanOrEqual(1000);
    expect(LIMITS.mails.max).toBeGreaterThanOrEqual(1000);
    const ip = newIp();
    await fill(LIMITS.signUps, ip);
    await fill(LIMITS.mails, ip);
    expect((await signUp(ip, emailOf('cap1'))).status).toBe(200);
    expect((await signUp(ip, emailOf('cap2'))).status).toBe(429);
    expect((await sendCode(ip, emailOf('cap1'))).status).toBe(200);
    expect((await sendCode(ip, emailOf('cap2'))).status).toBe(429);
    expect((await askReset(ip, emailOf('cap3'))).status).toBe(429);
    expect((await signUp(newIp(), emailOf('cap2'))).status).toBe(200);
  }, 60_000);

  it.each([
    ['a body with nothing in it', {}],
    ['an email that is none', { email: 'x', type: 'email-verification' }],
    ['a password that is too short', { name: 'S', email: 'a@example.test', password: 'x' }],
    [
      'an authorization query that is not signed',
      {
        name: 'S',
        email: 'a@example.test',
        password: PASSWORD,
        type: 'email-verification',
        oauth_query: 'client_id=x&sig=y',
      },
    ],
    [
      'a launch link that is gone',
      { name: 'S', email: 'a@example.test', password: PASSWORD, callbackURL: '/lti/link?state=x' },
    ],
  ])('counts %s toward no hourly cap', async (_name, body) => {
    const run = (path: string) => async () =>
      expect((await post(path, newIp(), body)).status).toBeGreaterThanOrEqual(400);
    expect(await counted(LIMITS.signUps.kind, run('/sign-up/email'))).toBe(0);
    if ('type' in body || Object.keys(body).length === 0)
      expect(await counted(LIMITS.mails.kind, run('/email-otp/send-verification-otp'))).toBe(0);
  });

  it('refuses a request another site set off, and counts nothing for it', async () => {
    const email = await account('crossed');
    const from = (headers: Record<string, string>) => async () => {
      for (const [path, body] of [
        ['/sign-in/email', { email, password: 'wrong-password' }],
        ['/sign-up/email', { name: 'S', email: emailOf('crossing'), password: PASSWORD }],
        ['/email-otp/send-verification-otp', { email, type: 'email-verification' }],
        ['/email-otp/request-password-reset', { email }],
        ['/email-otp/verify-email', { email, otp: '00000000' }],
        ['/email-otp/reset-password', { email, otp: '00000000', password: PASSWORD }],
      ] as const)
        expect([path, (await post(path, newIp(), body, headers)).status]).toEqual([path, 403]);
    };
    for (const kind of ['auth-ip', 'auth-email-ip', 'auth-failed-ip', 'auth-mail-ip']) {
      expect(await counted(kind, from({ origin: 'https://elsewhere.example' }))).toBe(0);
      expect(
        await counted(kind, from({ 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'navigate' }))
      ).toBe(0);
    }
    // No header is a way around the limits.
    const ip = newIp();
    const headers = { 'sec-fetch-site': 'same-origin', 'sec-fetch-mode': 'cors' };
    const seen = await statuses(6, () =>
      post('/sign-in/email', ip, { email, password: 'wrong-password' }, headers)
    );
    expect(seen).toEqual([...all(401, 5), 429]);
  }, 60_000);

  it('gives back all a refused request took, whichever limit refused it', async () => {
    const email = await account('back');
    const taken = async (run: () => Promise<Response>) => {
      const kinds = ['auth-ip', 'auth-email-ip'];
      let status = 0;
      const once = async () => {
        status = (await run()).status;
      };
      const [first, second] = [
        await counted(kinds[0]!, once),
        // A second later, so the refusal is judged again.
        (vi.setSystemTime(Date.now() + SECOND), await counted(kinds[1]!, once)),
      ];
      return [status, first, second];
    };
    const failing = newIp();
    await statuses(30, i => signIn(failing, emailOf(`fail${i}`), 'wrong-password'));
    expect(await taken(() => signIn(failing, email))).toEqual([429, 0, 0]);
    const mailing = newIp();
    await fill(LIMITS.mails, mailing);
    expect((await sendCode(mailing, email)).status).toBe(200);
    expect(await taken(() => sendCode(mailing, emailOf('back2')))).toEqual([429, 0, 0]);
  }, 60_000);

  it('refuses without the database for a second after a refusal', async () => {
    const email = await account('flood');
    const ip = newIp();
    await statuses(6, () => signIn(ip, email, 'wrong-password'));
    const query = vi.spyOn(prisma, '$queryRaw');
    const execute = vi.spyOn(prisma, '$executeRaw');
    expect(await statuses(20, () => signIn(ip, email, 'wrong-password'))).toEqual(all(429, 20));
    expect(query).not.toHaveBeenCalled();
    expect(execute).not.toHaveBeenCalled();
  });

  it('takes 150 a minute in all from one address, on each path', async () => {
    const ip = newIp();
    // One email's refused tries take none of it.
    expect((await statuses(20, () => sendCode(ip, emailOf('many0')))).slice(3)).toEqual(
      all(429, 17)
    );
    const seen = await statuses(147, i => sendCode(ip, emailOf(`many${i + 1}`)));
    expect(seen).toEqual(all(200, 147));
    // Past it nothing is counted per email.
    const rows = () => prisma.addressCodeCounter.count({ where: { kind: 'auth-email-ip' } });
    const already = await rows();
    expect(await statuses(20, i => sendCode(ip, emailOf(`more${i}`)))).toEqual(all(429, 20));
    expect(await rows()).toBe(already);
    expect((await signIn(ip, emailOf('many0'))).status).toBe(401);
  }, 60_000);

  it('stores no email and no address, and counts nothing for a call inside the server', async () => {
    const email = emailOf('stored');
    await prisma.addressCodeCounter.deleteMany({ where: { kind: { in: KINDS } } });
    await signIn(newIp(), email);
    const rows = () => prisma.addressCodeCounter.findMany({ where: { kind: { in: KINDS } } });
    const written = await rows();
    expect(written).toHaveLength(3);
    for (const row of written) expect(row.key).toMatch(/^[0-9a-f]{64}$/);

    await expect(auth.api.signInEmail({ body: { email, password: 'wrong' } })).rejects.toThrow();
    expect(await rows()).toEqual(written);
  });

  it('refuses the request when a count cannot be read or written, and not when one cannot be given back', async () => {
    const email = await account('store');
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const execute = vi.spyOn(prisma, '$executeRaw').mockRejectedValue(new Error('store down'));
    expect((await signIn(newIp(), email)).status).toBe(200);
    execute.mockRestore();
    // The third query of a code send reads the hour's mails.
    const real = prisma.$queryRaw.bind(prisma);
    let queries = 0;
    const query = vi.spyOn(prisma, '$queryRaw').mockImplementation(((...args: unknown[]) => {
      if (++queries === 3) throw new Error('store down');
      return (real as (...a: unknown[]) => unknown)(...args);
    }) as typeof prisma.$queryRaw);
    codes.delete(email);
    expect((await sendCode(newIp(), email)).status).toBe(500);
    expect(codes.has(email)).toBe(false);
    query.mockRejectedValue(new Error('store down'));
    expect((await signIn(newIp(), email)).status).toBe(500);
  });

  it('is off where better-auth’s limiter is (local dev)', async () => {
    ctx.rateLimit.enabled = false;
    try {
      const ip = newIp();
      const seen = await statuses(8, () => signIn(ip, emailOf('dev'), 'wrong-password'));
      expect(seen).toEqual(all(401, 8));
    } finally {
      ctx.rateLimit.enabled = true;
    }
  });
});
