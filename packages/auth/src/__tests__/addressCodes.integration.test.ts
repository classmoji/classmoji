/**
 * better-auth's email-OTP codes and the paths that could write an address,
 * through the REAL `auth.handler` against a REAL Postgres (the mailer stood
 * in, each code captured):
 *
 *   - codes are 8 digits, stored as the address-code keyed HMAC
 *     (`betterAuthOtpHash`), never the code or a plain hash of it;
 *   - five tries: after five wrong ones the right code fails too;
 *   - a reset code is 8 digits as well;
 *   - `/update-user` refuses any `email` key, `""` included (better-auth's own
 *     check stops only a truthy one);
 *   - `/change-email` stays off (`user.changeEmail` unset), and
 *     `/email-otp/request-email-change`, `/email-otp/change-email` and
 *     `/admin/update-user` answer 404;
 *   - `/email-otp/verify-email` marks only the holder of the verified address,
 *     and changes no address;
 *   - `GET /verify-email` honours no token Classmoji makes: a verification
 *     request mails a code, never a link, and the values Classmoji hands out
 *     (codes, support link tokens, a JWT under any other key) are refused;
 *   - a Github or Gitlab sign-in or link never rewrites a user's address
 *     (no `overrideUserInfoOnSignIn`, no `updateUserInfoOnLink`).
 *
 * SAFETY: fixtures are namespaced with a fresh uuid and deleted in afterAll.
 * Skipped unless DATABASE_URL names a LOCAL, non-shared database.
 */

import { createHash, createHmac, randomUUID } from 'node:crypto';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

process.env.WEBAPP_URL = 'http://localhost:3000';
process.env.BETTER_AUTH_SECRET = 'address-codes-auth-test-secret-32-chars!!';

const mail = vi.hoisted(() => ({
  sendAuthOtp: vi.fn(async (_email: string, _otp: string, _type: string) => {}),
}));
vi.mock('@classmoji/services/auth-email', async importOriginal => ({
  ...(await importOriginal<object>()),
  sendAuthOtp: mail.sendAuthOtp,
}));

const DATABASE_URL = process.env.DATABASE_URL ?? '';
const isLocal = /@(localhost|127\.0\.0\.1)[:/]/.test(DATABASE_URL);
const isSharedDevDb = /\/classmoji(\?|$)/.test(DATABASE_URL);
const RUN = Boolean(DATABASE_URL) && isLocal && !isSharedDevDb;

const BASE = 'http://localhost:3000/api/auth';
const keyed = (data: string) =>
  createHmac(
    'sha256',
    createHmac('sha256', process.env.BETTER_AUTH_SECRET!).update('classmoji:address-code').digest()
  )
    .update(data)
    .digest('hex');

describe.skipIf(!RUN)('better-auth codes and the address paths', async () => {
  const getPrisma = (await import('@classmoji/database')).default;
  const { auth, ADDRESS_NOT_UPDATABLE_MESSAGE, BEFORE_HOOK_RULES } = await import('../server.ts');
  const prisma = getPrisma();
  const suite = randomUUID().slice(0, 8);
  const email = `otp-${suite}@example.test`;
  const userIds: string[] = [];

  const post = (path: string, body: unknown) =>
    auth.handler(
      new Request(`${BASE}${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: 'http://localhost:3000' },
        body: JSON.stringify(body),
      })
    );
  const lastOtp = () => mail.sendAuthOtp.mock.calls.at(-1)?.[1] ?? '';

  afterAll(async () => {
    await prisma.verification.deleteMany({ where: { identifier: { contains: email } } });
    await prisma.session.deleteMany({ where: { user_id: { in: userIds } } });
    await prisma.user.deleteMany({ where: { id: { in: userIds } } });
  });

  beforeEach(() => mail.sendAuthOtp.mockClear());

  it('mails an 8-digit code, stored as the keyed HMAC; five tries, then the right code fails', async () => {
    const user = await prisma.user.create({ data: { email, emailVerified: false, name: 'O' } });
    userIds.push(user.id);

    expect(
      (await post('/email-otp/send-verification-otp', { email, type: 'email-verification' })).status
    ).toBe(200);
    const otp = lastOtp();
    expect(otp).toMatch(/^\d{8}$/);
    expect(mail.sendAuthOtp).toHaveBeenCalledWith(email, otp, 'email-verification');

    const [row] = await prisma.verification.findMany({
      where: { identifier: { contains: email } },
    });
    expect(row.value).toBe(`${keyed(otp)}:0`);
    expect(row.value).not.toContain(otp);
    expect(row.value).not.toContain(createHash('sha256').update(otp).digest('hex'));

    const wrong = otp === '00000000' ? '00000001' : '00000000';
    for (let i = 0; i < 5; i++) {
      expect((await post('/email-otp/verify-email', { email, otp: wrong })).status).toBe(400);
    }
    expect((await post('/email-otp/verify-email', { email, otp })).status).toBe(403);
    expect((await prisma.user.findUniqueOrThrow({ where: { id: user.id } })).emailVerified).toBe(
      false
    );

    // A fresh code, right the first time, verifies the address.
    await prisma.verification.deleteMany({ where: { identifier: { contains: email } } });
    await post('/email-otp/send-verification-otp', { email, type: 'email-verification' });
    expect((await post('/email-otp/verify-email', { email, otp: lastOtp() })).status).toBe(200);
    expect((await prisma.user.findUniqueOrThrow({ where: { id: user.id } })).emailVerified).toBe(
      true
    );
  });

  it('mails an 8-digit reset code for the reset purpose', async () => {
    expect((await post('/email-otp/request-password-reset', { email })).status).toBe(200);
    expect(mail.sendAuthOtp).toHaveBeenCalledWith(
      email,
      expect.stringMatching(/^\d{8}$/),
      'forget-password'
    );
  });

  it.each([[''], ['someone-else@example.test'], [null], [0]])(
    '/update-user refuses an email key (%j) before anything else',
    async value => {
      const res = await post('/update-user', { name: 'X', email: value });
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ message: ADDRESS_NOT_UPDATABLE_MESSAGE });
    }
  );

  it('the rule refuses any email key, and leaves a body without one alone', async () => {
    const rule = BEFORE_HOOK_RULES.find(r => r.name === 'update-user-no-address')!;
    await expect(
      rule.run({ path: '/update-user', body: { email: '' } } as never)
    ).rejects.toMatchObject({
      statusCode: 400,
    });
    await expect(
      rule.run({ path: '/update-user', body: { name: 'X' } } as never)
    ).resolves.toBeUndefined();
  });

  it('/change-email stays off: user.changeEmail is not enabled', async () => {
    expect(
      (auth.options as { user?: { changeEmail?: { enabled?: boolean } } }).user?.changeEmail
        ?.enabled
    ).not.toBe(true);
  });

  it.each([
    ['/email-otp/request-email-change'],
    ['/email-otp/change-email'],
    ['/admin/update-user'],
  ])('answers POST %s with 404', async path => {
    expect(auth.options.disabledPaths).toContain(path);
    expect(
      (
        await post(path, {
          email: 'x@example.test',
          newEmail: 'y@example.test',
          otp: '1',
          userId: 'u',
          data: {},
        })
      ).status
    ).toBe(404);
  });

  it('/email-otp/verify-email marks only the holder of the address, and changes no address', async () => {
    const holderEmail = `holder-${suite}@example.test`;
    const otherEmail = `bystander-${suite}@example.test`;
    const holder = await prisma.user.create({ data: { email: holderEmail, emailVerified: false } });
    const other = await prisma.user.create({ data: { email: otherEmail, emailVerified: false } });
    userIds.push(holder.id, other.id);
    const before = JSON.stringify(await prisma.user.findUniqueOrThrow({ where: { id: other.id } }));

    expect(
      (
        await post('/email-otp/send-verification-otp', {
          email: holderEmail,
          type: 'email-verification',
        })
      ).status
    ).toBe(200);
    expect(
      (await post('/email-otp/verify-email', { email: holderEmail, otp: lastOtp() })).status
    ).toBe(200);

    const after = await prisma.user.findUniqueOrThrow({ where: { id: holder.id } });
    expect(after.email).toBe(holderEmail);
    expect(after.emailVerified).toBe(true);
    expect(JSON.stringify(await prisma.user.findUniqueOrThrow({ where: { id: other.id } }))).toBe(
      before
    );
    await prisma.verification.deleteMany({ where: { identifier: { contains: holderEmail } } });
  });

  it('GET /verify-email honours no token Classmoji makes', async () => {
    const target = `link-${suite}@example.test`;
    const user = await prisma.user.create({ data: { email: target, emailVerified: false } });
    userIds.push(user.id);

    // A verification request mails an 8-digit code, never a link carrying a token.
    expect((await post('/send-verification-email', { email: target })).status).toBe(200);
    expect(mail.sendAuthOtp).toHaveBeenCalledTimes(1);
    for (const [, otp, type] of mail.sendAuthOtp.mock.calls) {
      expect(otp).toMatch(/^\d{8}$/);
      expect(type).toBe('email-verification');
    }

    // An HS256 verification token for the address, valid in every way but its
    // key (under better-auth's own secret it would verify the address).
    const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64url');
    const head = `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64({
      email: target,
      exp: Math.floor(Date.now() / 1000) + 600,
    })}`;
    const otherKeyJwt = `${head}.${createHmac('sha256', keyed('another key')).update(head).digest('base64url')}`;
    for (const token of [
      lastOtp(),
      randomUUID(),
      createHash('sha256').update('support link').digest('base64url'),
      otherKeyJwt,
    ]) {
      const res = await auth.handler(
        new Request(`${BASE}/verify-email?token=${encodeURIComponent(token)}`, { method: 'GET' })
      );
      // better-auth's own refusal (no callbackURL: 401 invalid token), not a disabled path.
      expect(res.status).toBe(401);
      const location = res.headers.get('location') ?? '';
      expect(location.includes('error') || res.status >= 400).toBe(true);
    }
    const after = await prisma.user.findUniqueOrThrow({ where: { id: user.id } });
    expect(after.email).toBe(target);
    expect(after.emailVerified).toBe(false);
    await prisma.verification.deleteMany({ where: { identifier: { contains: target } } });
  });

  it("a Github or Gitlab sign-in or link never rewrites a user's address", () => {
    const options = auth.options as {
      socialProviders?: Record<string, { overrideUserInfoOnSignIn?: boolean } | undefined>;
      account?: { accountLinking?: { updateUserInfoOnLink?: boolean } };
    };
    for (const provider of Object.values(options.socialProviders ?? {})) {
      expect(provider?.overrideUserInfoOnSignIn).not.toBe(true);
    }
    expect(options.account?.accountLinking?.updateUserInfoOnLink).not.toBe(true);
  });
});
