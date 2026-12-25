/**
 * Address codes and the support confirmation link (addressCode.service.ts)
 * against a REAL Postgres, with the mailer stood in (each email captured):
 *
 *   - codes: 8 digits from the crypto source; stored only as the keyed HMAC;
 *     each purpose's email wording; a code for another user, purpose, address
 *     or browser fails; only a wrong check is a try, and a right code uses
 *     none (four wrong, then the right one passes its peek and its consume);
 *     the fifth wrong try kills it; parallel wrong tries never pass five;
 *     used, expired or dead codes fail; `peek` leaves a code usable;
 *   - limits: sends per address and per user, wrong tries per user, tries per
 *     IP; a lab's worth of registrations from one IP stays under the ceiling;
 *   - better-auth's hash is the same keyed HMAC;
 *   - the support link: refusals, sent only to the new address, stored only as
 *     the HMAC, works once, expires, never for another user or address, every
 *     refusal checked again on confirm, and what a confirm does (verified
 *     address, burned codes, the platform row, the old address's notice, the
 *     invite claim), leaving sessions, the epoch and the password alone.
 *
 * SAFETY: fixtures are namespaced with a fresh uuid and deleted in afterAll.
 * Skipped unless DATABASE_URL names a LOCAL, non-shared database.
 */
import { createHash, createHmac, randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

process.env.BETTER_AUTH_SECRET = 'address-code-test-secret-at-least-32-chars';
process.env.WEBAPP_URL = 'https://app.example.test';

const sent = vi.hoisted(() => [] as { to: string; subject: string; html: string }[]);
vi.mock('@trigger.dev/sdk', async importOriginal => ({
  ...(await importOriginal<object>()),
  tasks: {
    trigger: vi.fn(async (_id: string, payload: { to: string; subject: string; html: string }) => {
      sent.push(payload);
      return { id: 'run_1' };
    }),
  },
}));
const randomIntCalls = vi.hoisted(() => ({ count: 0 }));
vi.mock('node:crypto', async importOriginal => {
  const real = await importOriginal<typeof import('node:crypto')>();
  return {
    ...real,
    randomInt: (...args: Parameters<typeof real.randomInt>) => {
      randomIntCalls.count += 1;
      return (real.randomInt as (...a: unknown[]) => unknown)(...args);
    },
  };
});

const DATABASE_URL = process.env.DATABASE_URL ?? '';
const isLocal = /@(localhost|127\.0\.0\.1)[:/]/.test(DATABASE_URL);
const isSharedDevDb = /\/classmoji(\?|$)/.test(DATABASE_URL);
const RUN = Boolean(DATABASE_URL) && isLocal && !isSharedDevDb;

const getPrisma = (await import('@classmoji/database')).default;
const svc = await import('../addressCode.service.ts');
const mail = await import('../authEmail.service.ts');

/** The email's text, entities decoded. */
const text = (html: string) =>
  html
    .replace(/<[^>]+>/g, ' ')
    .replace(/&#39;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
    .replace(/\s+/g, ' ');
const codeIn = (html: string) => html.match(/letter-spacing:6px;">(\d+)</)?.[1] ?? '';
const lastMail = () => sent[sent.length - 1];

/** The derivation the service documents, written out. */
const testKey = () =>
  createHmac('sha256', process.env.BETTER_AUTH_SECRET!).update('classmoji:address-code').digest();
const keyed = (data: string) => createHmac('sha256', testKey()).update(data).digest('hex');

describe.skipIf(!RUN)('address codes (integration)', () => {
  const suite = randomUUID().slice(0, 8);
  const prisma = getPrisma();
  const userIds: string[] = [];
  let orgId: string;
  let classroomId: string;
  const B1 = svc.newBrowserBinding();
  const B2 = svc.newBrowserBinding();

  const addr = (label: string) => `ac-${suite}-${label}@example.test`;
  const makeUser = async (label: string, data: Record<string, unknown> = {}) => {
    const user = await prisma.user.create({
      data: { email: addr(label), emailVerified: true, name: label, ...data },
    });
    userIds.push(user.id);
    return user.id;
  };
  const rowsOf = (userId: string) =>
    prisma.verification.findMany({
      where: {
        OR: [
          { identifier: { startsWith: `address-code:` } },
          { identifier: { startsWith: `lti:address-code:` } },
        ],
        AND: { identifier: { contains: `:${userId}:` } },
      },
    });

  beforeAll(async () => {
    const org = await prisma.gitOrganization.create({
      data: { provider: 'GITHUB', provider_id: `ac-${suite}`, login: `ac-org-${suite}` },
    });
    orgId = org.id;
    const classroom = await prisma.classroom.create({
      data: {
        slug: `ac-${suite}`,
        git_org_id: orgId,
        name: `AC ${suite}`,
        content_namespace: `ac-${suite}`,
        content_repo: `content-ac-${suite}`,
      },
    });
    classroomId = classroom.id;
  });

  afterAll(async () => {
    await prisma.verification.deleteMany({
      where: { OR: userIds.map(id => ({ identifier: { contains: `:${id}:` } })) },
    });
    await prisma.platformAuditLog.deleteMany({ where: { target_id: { in: userIds } } });
    await prisma.auditLog.deleteMany({ where: { classroom_id: classroomId } });
    await prisma.classroomMembership.deleteMany({ where: { classroom_id: classroomId } });
    await prisma.classroomInvite.deleteMany({ where: { classroom_id: classroomId } });
    await prisma.classroom.deleteMany({ where: { id: classroomId } });
    await prisma.gitOrganization.deleteMany({ where: { id: orgId } });
    await prisma.session.deleteMany({ where: { user_id: { in: userIds } } });
    await prisma.account.deleteMany({ where: { user_id: { in: userIds } } });
    await prisma.user.deleteMany({ where: { id: { in: userIds } } });
  });

  beforeEach(() => {
    sent.length = 0;
  });

  describe('codes', () => {
    it('are 8 digits from the crypto source, each fresh', () => {
      randomIntCalls.count = 0;
      const codes = Array.from({ length: 200 }, () => svc.newAddressCode());
      for (const code of codes) expect(code).toMatch(/^\d{8}$/);
      expect(new Set(codes).size).toBeGreaterThan(195);
      expect(randomIntCalls.count).toBe(200);
    });

    it('are stored only as the keyed HMAC, under an identifier naming no address', async () => {
      const u = await makeUser('stored');
      await svc.sendAddressCode({
        purpose: 'sign-up',
        userId: u,
        address: addr('stored-new'),
        binding: B1,
      });
      const code = codeIn(lastMail().html);
      expect(code).toMatch(/^\d{8}$/);
      const [row] = await rowsOf(u);
      expect(row.identifier.startsWith(`address-code:sign-up:${u}:`)).toBe(true);
      expect(row.identifier).not.toContain('example.test');
      expect(row.value).toMatch(/^[0-9a-f]{64}$/);
      expect(row.value).not.toContain(code);
      expect(row.value).not.toBe(createHash('sha256').update(code).digest('hex'));
      expect(row.value).not.toBe(
        createHash('sha256')
          .update(JSON.stringify(['code', 'sign-up', u, addr('stored-new'), '', B1, code]))
          .digest('hex')
      );
      // It is the HMAC under the derived key.
      expect(row.value).toBe(
        keyed(JSON.stringify(['code', 'sign-up', u, addr('stored-new'), '', B1, code]))
      );
    });

    it.each([
      ['sign-up', 'This code finishes setting up your Classmoji account.'],
      ['change-new', 'This code confirms this address for your Classmoji account.'],
    ] as const)(
      '%s: its email says what it does, then "Never share it."',
      async (purpose, words) => {
        const u = await makeUser(`wording-${purpose}`);
        await svc.sendAddressCode({
          purpose,
          userId: u,
          address: addr(`w-${purpose}`),
          binding: B1,
        });
        expect(sent).toHaveLength(1);
        expect(lastMail().to).toBe(addr(`w-${purpose}`));
        expect(text(lastMail().html)).toContain(`${words} Never share it.`);
        expect(text(lastMail().html)).not.toMatch(/LMS/);
      }
    );

    // MUTATION: keep the row, or the counts, when the email cannot be queued → this fails.
    it('leaves no code row and spends no send when its email cannot be queued', async () => {
      const u = await makeUser('code-unsent');
      const address = addr('code-unsent');
      const { tasks } = await import('@trigger.dev/sdk');
      for (let i = 0; i < svc.ADDRESS_CODE_LIMITS.sendsPerAddress.max; i++) {
        vi.mocked(tasks.trigger).mockRejectedValueOnce(new Error('queue down'));
        await expect(
          svc.sendAddressCode({ purpose: 'sign-up', userId: u, address, binding: B1 })
        ).rejects.toThrow('queue down');
        expect(await rowsOf(u)).toHaveLength(0);
      }
      // The failed sends counted nothing toward the address's limit.
      expect(
        await svc.sendAddressCode({ purpose: 'sign-up', userId: u, address, binding: B1 })
      ).toEqual({ sent: true });
      expect(await rowsOf(u)).toHaveLength(1);
    });

    it('change-current: sent to the current address, naming the new one in full', async () => {
      const u = await makeUser('wording-cc');
      await svc.sendAddressCode({
        purpose: 'change-current',
        userId: u,
        address: addr('wording-cc'),
        newAddress: 'Brand.New@Elsewhere.Example',
        binding: B1,
      });
      expect(lastMail().to).toBe(addr('wording-cc'));
      expect(text(lastMail().html)).toContain(
        'This code changes your Classmoji address to brand.new@elsewhere.example. Never share it.'
      );
      expect(text(lastMail().html)).not.toMatch(/LMS/);
    });

    it('link: under the LTI prefix, naming the classroom, with the LMS wording', async () => {
      const u = await makeUser('wording-link');
      await svc.sendAddressCode({
        purpose: 'link',
        userId: u,
        address: addr('wording-link'),
        binding: B1,
        classroomName: 'CS 52 <Fall>',
        lmsIdentity: { name: 'Ada <b>', email: 'ada@lms.example' },
      });
      expect(text(lastMail().html)).toContain(
        "This code links your Classmoji account to the LMS login of “Ada <b>” (ada@lms.example). If that isn't you, don't use it. Never share it."
      );
      expect(text(lastMail().html)).toContain('CS 52 <Fall>');
      expect(lastMail().html).not.toMatch(/<Fall>|<b>/);
      const [row] = await rowsOf(u);
      expect(row.identifier.startsWith(`lti:address-code:link:${u}:`)).toBe(true);
      const code = codeIn(lastMail().html);
      expect(
        await svc.checkAddressCode({
          purpose: 'link',
          userId: u,
          address: addr('wording-link'),
          binding: B1,
          code,
          mode: 'consume',
        })
      ).toEqual({ ok: true });
    });

    it('the reset email says "Never share it" and never the link wording', () => {
      const html = text(mail.resetPasswordHtml('12345678'));
      expect(html).toContain('Never share it.');
      expect(html).not.toMatch(/LMS|links your Classmoji account/);
      const verify = text(mail.verifyAddressHtml('12345678'));
      expect(verify).toContain(
        'This code confirms this address for your Classmoji account. Never share it.'
      );
      expect(verify).not.toMatch(/LMS/);
    });

    it('fail for another user, purpose, address or browser; the right one still passes', async () => {
      const u = await makeUser('mismatch');
      const v = await makeUser('mismatch-other');
      const address = addr('mismatch-new');
      await svc.sendAddressCode({ purpose: 'change-new', userId: u, address, binding: B1 });
      const code = codeIn(lastMail().html);
      const base = {
        purpose: 'change-new' as const,
        userId: u,
        address,
        binding: B1,
        code,
        mode: 'peek' as const,
      };
      expect(await svc.checkAddressCode({ ...base, userId: v })).toEqual({
        ok: false,
        reason: 'wrong',
      });
      expect(await svc.checkAddressCode({ ...base, purpose: 'sign-up' })).toEqual({
        ok: false,
        reason: 'wrong',
      });
      expect(await svc.checkAddressCode({ ...base, purpose: 'link' })).toEqual({
        ok: false,
        reason: 'wrong',
      });
      expect(await svc.checkAddressCode({ ...base, address: addr('mismatch-else') })).toEqual({
        ok: false,
        reason: 'wrong',
      });
      expect(await svc.checkAddressCode({ ...base, binding: B2 })).toEqual({
        ok: false,
        reason: 'wrong',
      });
      expect(await svc.checkAddressCode({ ...base, binding: null })).toEqual({
        ok: false,
        reason: 'wrong',
      });
      expect(await svc.checkAddressCode({ ...base, mode: 'consume' })).toEqual({ ok: true });
    });

    it('change-current is keyed by the new address: a code for A does not pass for B', async () => {
      const u = await makeUser('cc-key');
      await svc.sendAddressCode({
        purpose: 'change-current',
        userId: u,
        address: addr('cc-key'),
        newAddress: addr('a'),
        binding: B1,
      });
      const code = codeIn(lastMail().html);
      const base = {
        purpose: 'change-current' as const,
        userId: u,
        address: addr('cc-key'),
        binding: B1,
        code,
      };
      expect(
        await svc.checkAddressCode({ ...base, newAddress: addr('b'), mode: 'consume' })
      ).toEqual({ ok: false, reason: 'wrong' });
      expect(
        await svc.checkAddressCode({ ...base, newAddress: addr('a'), mode: 'consume' })
      ).toEqual({ ok: true });
    });

    it('parallel wrong tries never pass five; the sixth try finds none, a right code included', async () => {
      const u = await makeUser('parallel');
      const address = addr('parallel-new');
      await svc.sendAddressCode({ purpose: 'sign-up', userId: u, address, binding: B1 });
      const code = codeIn(lastMail().html);
      const wrong = code === '00000000' ? '00000001' : '00000000';
      const answers = await Promise.all(
        Array.from({ length: 12 }, () =>
          svc.checkAddressCode({
            purpose: 'sign-up',
            userId: u,
            address,
            binding: B1,
            code: wrong,
            mode: 'consume',
          })
        )
      );
      expect(answers.every(a => !a.ok)).toBe(true);
      const [row] = await rowsOf(u);
      expect(row.attempts).toBe(5);
      expect(
        await svc.checkAddressCode({
          purpose: 'sign-up',
          userId: u,
          address,
          binding: B1,
          code,
          mode: 'consume',
        })
      ).toEqual({ ok: false, reason: 'wrong' });
      expect((await rowsOf(u))[0].attempts).toBe(5);
    });

    it('a used or expired code fails; a peek leaves it usable', async () => {
      const u = await makeUser('used');
      const address = addr('used-new');
      await svc.sendAddressCode({ purpose: 'sign-up', userId: u, address, binding: B1 });
      const code = codeIn(lastMail().html);
      const base = { purpose: 'sign-up' as const, userId: u, address, binding: B1, code };
      expect(await svc.checkAddressCode({ ...base, mode: 'peek' })).toEqual({ ok: true });
      expect(await svc.checkAddressCode({ ...base, mode: 'peek' })).toEqual({ ok: true });
      expect(await svc.checkAddressCode({ ...base, mode: 'consume' })).toEqual({ ok: true });
      expect(await svc.checkAddressCode({ ...base, mode: 'consume' })).toEqual({
        ok: false,
        reason: 'wrong',
      });
      expect(await svc.checkAddressCode({ ...base, mode: 'peek' })).toEqual({
        ok: false,
        reason: 'wrong',
      });

      await svc.sendAddressCode({ purpose: 'sign-up', userId: u, address, binding: B1 });
      const fresh = codeIn(lastMail().html);
      await prisma.verification.updateMany({
        where: { identifier: { startsWith: `address-code:sign-up:${u}:` } },
        data: { expires_at: new Date(Date.now() - 1000) },
      });
      expect(await svc.checkAddressCode({ ...base, code: fresh, mode: 'consume' })).toEqual({
        ok: false,
        reason: 'wrong',
      });
    });

    it('a right code uses no try: any number of right peeks leave it usable', async () => {
      const u = await makeUser('peek-tries');
      const address = addr('peek-tries-new');
      await svc.sendAddressCode({ purpose: 'sign-up', userId: u, address, binding: B1 });
      const code = codeIn(lastMail().html);
      const base = { purpose: 'sign-up' as const, userId: u, address, binding: B1, code };
      for (let i = 0; i < svc.ADDRESS_CODE_MAX_TRIES * 2; i++) {
        expect(await svc.checkAddressCode({ ...base, mode: 'peek' })).toEqual({ ok: true });
      }
      expect((await rowsOf(u))[0].attempts).toBe(0);
      expect(await svc.checkAddressCode({ ...base, mode: 'consume' })).toEqual({ ok: true });
    });

    it('after four wrong tries a right code still passes, and saves (peek, then consume)', async () => {
      const u = await makeUser('four-wrong');
      const address = addr('four-wrong-new');
      await svc.sendAddressCode({ purpose: 'sign-up', userId: u, address, binding: B1 });
      const code = codeIn(lastMail().html);
      const wrong = code === '00000000' ? '00000001' : '00000000';
      const base = { purpose: 'sign-up' as const, userId: u, address, binding: B1 };
      for (let i = 0; i < svc.ADDRESS_CODE_MAX_TRIES - 1; i++) {
        expect(await svc.checkAddressCode({ ...base, code: wrong, mode: 'peek' })).toEqual({
          ok: false,
          reason: 'wrong',
        });
      }
      // Registration's verify step, then its save: the right code passes both.
      expect(await svc.checkAddressCode({ ...base, code, mode: 'peek' })).toEqual({ ok: true });
      expect((await rowsOf(u))[0].attempts).toBe(svc.ADDRESS_CODE_MAX_TRIES - 1);
      expect(await svc.checkAddressCode({ ...base, code, mode: 'consume' })).toEqual({ ok: true });
    });

    it('the fifth wrong try kills the code: the right one then fails, peek or consume', async () => {
      const u = await makeUser('fifth-wrong');
      const address = addr('fifth-wrong-new');
      await svc.sendAddressCode({ purpose: 'sign-up', userId: u, address, binding: B1 });
      const code = codeIn(lastMail().html);
      const wrong = code === '00000000' ? '00000001' : '00000000';
      const base = { purpose: 'sign-up' as const, userId: u, address, binding: B1 };
      // A right peek in between uses none of the five.
      expect(await svc.checkAddressCode({ ...base, code, mode: 'peek' })).toEqual({ ok: true });
      for (let i = 0; i < svc.ADDRESS_CODE_MAX_TRIES; i++) {
        expect(await svc.checkAddressCode({ ...base, code: wrong, mode: 'peek' })).toEqual({
          ok: false,
          reason: 'wrong',
        });
      }
      expect((await rowsOf(u))[0].attempts).toBe(svc.ADDRESS_CODE_MAX_TRIES);
      for (const mode of ['peek', 'consume'] as const) {
        expect(await svc.checkAddressCode({ ...base, code, mode })).toEqual({
          ok: false,
          reason: 'wrong',
        });
      }
    });

    it('parallel wrong peeks never pass five, and a right peek among them uses none', async () => {
      const u = await makeUser('parallel-peek');
      const address = addr('parallel-peek-new');
      await svc.sendAddressCode({ purpose: 'sign-up', userId: u, address, binding: B1 });
      const code = codeIn(lastMail().html);
      const wrong = code === '00000000' ? '00000001' : '00000000';
      const base = { purpose: 'sign-up' as const, userId: u, address, binding: B1 };
      // Four wrong and eight right peeks at once: only the four count.
      const mixed = await Promise.all([
        ...Array.from({ length: 4 }, () =>
          svc.checkAddressCode({ ...base, code: wrong, mode: 'peek' })
        ),
        ...Array.from({ length: 8 }, () => svc.checkAddressCode({ ...base, code, mode: 'peek' })),
      ]);
      expect(mixed.map(a => a.ok)).toEqual([...Array(4).fill(false), ...Array(8).fill(true)]);
      expect((await rowsOf(u))[0].attempts).toBe(svc.ADDRESS_CODE_MAX_TRIES - 1);
      // Then twelve wrong ones at once: the count stops at five.
      const answers = await Promise.all(
        Array.from({ length: 12 }, () =>
          svc.checkAddressCode({ ...base, code: wrong, mode: 'peek' })
        )
      );
      expect(answers.every(a => !a.ok)).toBe(true);
      expect((await rowsOf(u))[0].attempts).toBe(svc.ADDRESS_CODE_MAX_TRIES);
      expect(await svc.checkAddressCode({ ...base, code, mode: 'consume' })).toEqual({
        ok: false,
        reason: 'wrong',
      });
    });

    it('a code lives ten minutes', async () => {
      const u = await makeUser('ttl');
      const before = Date.now();
      await svc.sendAddressCode({
        purpose: 'sign-up',
        userId: u,
        address: addr('ttl'),
        binding: B1,
      });
      const row = await prisma.verification.findFirstOrThrow({
        where: { identifier: { startsWith: `address-code:sign-up:${u}:` } },
      });
      const lifetime = row.expires_at.getTime() - before;
      expect(lifetime).toBeGreaterThan(10 * 60 * 1000 - 5000);
      expect(lifetime).toBeLessThanOrEqual(10 * 60 * 1000 + 5000);
    });

    it('a new send replaces the earlier code of that purpose and addresses', async () => {
      const u = await makeUser('replace');
      const address = addr('replace-new');
      await svc.sendAddressCode({ purpose: 'sign-up', userId: u, address, binding: B1 });
      const first = codeIn(lastMail().html);
      await svc.sendAddressCode({ purpose: 'sign-up', userId: u, address, binding: B1 });
      const second = codeIn(lastMail().html);
      expect(await rowsOf(u)).toHaveLength(1);
      const base = {
        purpose: 'sign-up' as const,
        userId: u,
        address,
        binding: B1,
        mode: 'peek' as const,
      };
      if (first !== second) {
        expect(await svc.checkAddressCode({ ...base, code: first })).toEqual({
          ok: false,
          reason: 'wrong',
        });
      }
      expect(await svc.checkAddressCode({ ...base, code: second })).toEqual({ ok: true });
    });
  });

  describe('limits', () => {
    it('three sends per address and purpose, then refused', async () => {
      const u = await makeUser('lim-address');
      const address = addr('lim-address-new');
      for (let i = 0; i < 3; i++) {
        expect(
          await svc.sendAddressCode({ purpose: 'sign-up', userId: u, address, binding: B1 })
        ).toEqual({ sent: true });
      }
      expect(
        await svc.sendAddressCode({ purpose: 'sign-up', userId: u, address, binding: B1 })
      ).toEqual({
        sent: false,
        reason: 'address_limit',
        error: svc.ADDRESS_CODE_SEND_LIMIT_MESSAGE,
      });
      expect(sent).toHaveLength(3);
      // Another purpose for the same address has its own count.
      expect(
        await svc.sendAddressCode({ purpose: 'change-new', userId: u, address, binding: B1 })
      ).toEqual({ sent: true });
    });

    it('ten sends per user a day, then refused', async () => {
      const u = await makeUser('lim-user');
      for (let i = 0; i < 10; i++) {
        expect(
          await svc.sendAddressCode({
            purpose: 'sign-up',
            userId: u,
            address: addr(`lim-user-${i}`),
            binding: B1,
          })
        ).toEqual({ sent: true });
      }
      expect(
        await svc.sendAddressCode({
          purpose: 'sign-up',
          userId: u,
          address: addr('lim-user-10'),
          binding: B1,
        })
      ).toMatchObject({ sent: false, reason: 'user_limit' });
      expect(sent).toHaveLength(10);
    });

    it('twenty wrong tries per user an hour, then every try refused, a right code included', async () => {
      const u = await makeUser('lim-wrong');
      const address = addr('lim-wrong-new');
      for (let i = 0; i < 20; i++) {
        expect(
          await svc.checkAddressCode({
            purpose: 'sign-up',
            userId: u,
            address,
            binding: B1,
            code: '1',
            mode: 'peek',
          })
        ).toEqual({ ok: false, reason: 'wrong' });
      }
      await svc.sendAddressCode({ purpose: 'sign-up', userId: u, address, binding: B1 });
      const code = codeIn(lastMail().html);
      expect(
        await svc.checkAddressCode({
          purpose: 'sign-up',
          userId: u,
          address,
          binding: B1,
          code,
          mode: 'consume',
        })
      ).toEqual({ ok: false, reason: 'too_many_tries' });
    });

    it('500 tries per IP an hour, counted before each check runs', async () => {
      const u = await makeUser('lim-ip');
      const ip = `203.0.113.${Math.floor(Math.random() * 200)}-${suite}`;
      const hour = 60 * 60 * 1000;
      await prisma.addressCodeCounter.create({
        data: {
          kind: 'try-ip',
          key: keyed(JSON.stringify(['try-ip', ip])),
          window_start: new Date(Math.floor(Date.now() / hour) * hour),
          count: 499,
        },
      });
      const try1 = await svc.checkAddressCode({
        purpose: 'sign-up',
        userId: u,
        address: addr('x'),
        binding: B1,
        code: '1',
        ip,
        mode: 'peek',
      });
      expect(try1).toEqual({ ok: false, reason: 'wrong' });
      const try2 = await svc.checkAddressCode({
        purpose: 'sign-up',
        userId: u,
        address: addr('x'),
        binding: B1,
        code: '1',
        ip,
        mode: 'peek',
      });
      expect(try2).toEqual({ ok: false, reason: 'too_many_tries' });
      // The support link's tries count toward the same ceiling.
      expect(await svc.describeSupportChange({ userId: u, token: 'x'.repeat(43), ip })).toEqual({
        ok: false,
        reason: 'too_many_tries',
      });
      await prisma.addressCodeCounter.deleteMany({
        where: { key: keyed(JSON.stringify(['try-ip', ip])) },
      });
    });

    it("a lab's worth of registrations from one IP stays under the ceiling", async () => {
      const ip = `198.51.100.7-${suite}`;
      const lab = await Promise.all(
        Array.from({ length: 60 }, (_, i) => makeUser(`lab-${i}`, { emailVerified: false }))
      );
      for (const [i, u] of lab.entries()) {
        const binding = svc.newBrowserBinding();
        const address = addr(`lab-${i}-school`);
        expect(
          await svc.sendAddressCode({ purpose: 'sign-up', userId: u, address, binding })
        ).toEqual({ sent: true });
        const code = codeIn(lastMail().html);
        const base = { purpose: 'sign-up' as const, userId: u, address, binding, code, ip };
        expect(await svc.checkAddressCode({ ...base, mode: 'peek' })).toEqual({ ok: true });
        expect(await svc.checkAddressCode({ ...base, mode: 'consume' })).toEqual({ ok: true });
      }
      const counter = await prisma.addressCodeCounter.findFirst({
        where: { kind: 'try-ip', key: keyed(JSON.stringify(['try-ip', ip])) },
      });
      expect(counter?.count).toBe(120);
      expect(counter!.count).toBeLessThan(svc.ADDRESS_CODE_LIMITS.triesPerIp.max);
      await prisma.addressCodeCounter.deleteMany({
        where: { key: keyed(JSON.stringify(['try-ip', ip])) },
      });
    }, 60_000);

    it('a send goes out when old counters cannot be pruned', async () => {
      const u = await makeUser('prune');
      const prune = vi
        .spyOn(prisma.addressCodeCounter, 'deleteMany')
        .mockRejectedValue(new Error('store down'));
      const send = await svc.sendAddressCode({
        purpose: 'sign-up',
        userId: u,
        address: addr('prune'),
        binding: B1,
      });
      expect(prune).toHaveBeenCalled();
      prune.mockRestore();
      expect(send).toEqual({ sent: true });
    });

    it('counter keys name no address, user or IP', async () => {
      const rows = await prisma.addressCodeCounter.findMany({ take: 200 });
      for (const row of rows) {
        expect(row.key).toMatch(/^[0-9a-f]{64}$/);
        expect(row.key).not.toContain(suite);
      }
    });
  });

  describe('the key, the binding cookie and better-auth', () => {
    it("better-auth's hash is the keyed HMAC of the code, not a plain hash", async () => {
      const hash = await svc.betterAuthOtpHash('12345678');
      expect(hash).toBe(keyed('12345678'));
      expect(hash).not.toBe(createHash('sha256').update('12345678').digest('hex'));
    });

    it('throws without BETTER_AUTH_SECRET outside development and test', async () => {
      const env = { secret: process.env.BETTER_AUTH_SECRET, node: process.env.NODE_ENV };
      try {
        delete process.env.BETTER_AUTH_SECRET;
        process.env.NODE_ENV = 'production';
        await expect(svc.betterAuthOtpHash('1')).rejects.toThrow(/BETTER_AUTH_SECRET/);
        process.env.NODE_ENV = 'test';
        await expect(svc.betterAuthOtpHash('1')).resolves.toMatch(/^[0-9a-f]{64}$/);
      } finally {
        process.env.BETTER_AUTH_SECRET = env.secret;
        process.env.NODE_ENV = env.node;
      }
    });

    it('the cookie: __Host- and Secure over https, plain on local http, read back by name', () => {
      const cookie = svc.browserBindingCookie(B1);
      expect(cookie).toBe(
        `__Host-classmoji.address_code=${B1}; Path=/; Max-Age=600; HttpOnly; SameSite=Lax; Secure`
      );
      const request = new Request('https://app.example.test/', {
        headers: { cookie: `other=1; __Host-classmoji.address_code=${B1}` },
      });
      expect(svc.readBrowserBinding(request)).toBe(B1);
      expect(
        svc.readBrowserBinding(
          new Request('https://x/', { headers: { cookie: '__Host-classmoji.address_code=short' } })
        )
      ).toBeNull();
      expect(svc.bindingForSend(request)).toEqual({ binding: B1, setCookie: cookie });
      expect(svc.bindingForSend(new Request('https://x/')).binding).toMatch(/^[A-Za-z0-9_-]{43}$/);

      const url = process.env.WEBAPP_URL;
      process.env.WEBAPP_URL = 'http://localhost:3000';
      try {
        expect(svc.browserBindingCookie(B1)).toBe(
          `classmoji.address_code=${B1}; Path=/; Max-Age=600; HttpOnly; SameSite=Lax`
        );
      } finally {
        process.env.WEBAPP_URL = url;
      }
    });
  });

  describe('the support confirmation link', () => {
    const issue = async (userId: string, newAddress: string) => {
      await svc.issueSupportChange({ userId, newAddress });
      const m = lastMail();
      const href = (m.html.match(/href="([^"]+)"/)?.[1] ?? '').replace(/&amp;/g, '&');
      const fragment = new URLSearchParams(href.split('#')[1] ?? '');
      return { mail: m, href, userId: fragment.get('u')!, token: fragment.get('t')! };
    };

    it('refuses a launch-only account, staff powers, a taken or invalid address, an unknown user', async () => {
      const launch = await makeUser('sc-launch', { lti_created_at: new Date() });
      const owner = await makeUser('sc-owner');
      await prisma.classroomMembership.create({
        data: {
          classroom_id: classroomId,
          user_id: owner,
          role: 'ASSISTANT',
          has_accepted_invite: false,
        },
      });
      const plain = await makeUser('sc-plain');
      const refuse = (userId: string, newAddress: string) =>
        svc.issueSupportChange({ userId, newAddress }).then(
          () => 'issued',
          (e: InstanceType<typeof svc.SupportChangeError>) => e.code
        );
      expect(await refuse(launch, addr('sc-free-1'))).toBe('launch_only');
      expect(await refuse(owner, addr('sc-free-2'))).toBe('staff_powers');
      expect(await refuse(plain, addr('sc-owner').toUpperCase())).toBe('address_taken');
      expect(await refuse(plain, 'not an address')).toBe('invalid_address');
      expect(await refuse(randomUUID(), addr('sc-free-3'))).toBe('not_found');
      const admins = process.env.PLATFORM_ADMIN_USER_IDS;
      process.env.PLATFORM_ADMIN_USER_IDS = plain;
      try {
        expect(await refuse(plain, addr('sc-free-4'))).toBe('staff_powers');
      } finally {
        process.env.PLATFORM_ADMIN_USER_IDS = admins;
      }
      expect(sent).toHaveLength(0);
      expect(await rowsOf(plain)).toHaveLength(0);
    });

    it('counts staff in an archived classroom and an admin role as staff powers, not staff in an example classroom', async () => {
      const made: string[] = [];
      const classroomWith = async (label: string, data: Record<string, unknown>) => {
        const c = await prisma.classroom.create({
          data: {
            slug: `ac-${label}-${suite}`,
            git_org_id: orgId,
            name: `AC ${label} ${suite}`,
            content_namespace: `ac-${label}-${suite}`,
            content_repo: `content-ac-${label}-${suite}`,
            ...data,
          },
        });
        made.push(c.id);
        return c.id;
      };
      try {
        const archived = await classroomWith('arch', { is_archived: true });
        const example = await classroomWith('ex', { is_example: true });
        const archivedStaff = await makeUser('sc-archived-staff');
        const exampleOwner = await makeUser('sc-example-owner');
        const roleAdmin = await makeUser('sc-role-admin', { role: 'user,Admin' });
        await prisma.classroomMembership.createMany({
          data: [
            {
              classroom_id: archived,
              user_id: archivedStaff,
              role: 'TEACHER',
              has_accepted_invite: true,
            },
            {
              classroom_id: example,
              user_id: exampleOwner,
              role: 'OWNER',
              has_accepted_invite: true,
            },
          ],
        });
        const refuse = (userId: string, newAddress: string) =>
          svc.issueSupportChange({ userId, newAddress }).then(
            () => 'issued',
            (e: InstanceType<typeof svc.SupportChangeError>) => e.code
          );
        expect(await refuse(archivedStaff, addr('sc-free-arch'))).toBe('staff_powers');
        expect(await refuse(roleAdmin, addr('sc-free-role'))).toBe('staff_powers');
        expect(await refuse(exampleOwner, addr('sc-free-ex'))).toBe('issued');
      } finally {
        await prisma.classroomMembership.deleteMany({ where: { classroom_id: { in: made } } });
        await prisma.classroom.deleteMany({ where: { id: { in: made } } });
      }
    }, 30_000);

    it('leaves no link row when its email cannot be queued, and keeps none of the earlier one', async () => {
      const u = await makeUser('sc-unsent');
      await issue(u, addr('sc-unsent-1'));
      expect(await rowsOf(u)).toHaveLength(1);
      const { tasks } = await import('@trigger.dev/sdk');
      vi.mocked(tasks.trigger).mockRejectedValueOnce(new Error('queue down'));
      await expect(
        svc.issueSupportChange({ userId: u, newAddress: addr('sc-unsent-2') })
      ).rejects.toThrow('queue down');
      expect(await rowsOf(u)).toHaveLength(0);
    });

    it('refuses a link whose user id holds a prefix wildcard, counting no try on anyone', async () => {
      const u = await makeUser('sc-wild');
      const link = await issue(u, addr('sc-wild-new'));
      for (const wild of ['%', '_', u.slice(0, -1) + '_', '\\']) {
        for (let i = 0; i < svc.ADDRESS_CODE_MAX_TRIES; i++) {
          expect(await svc.describeSupportChange({ userId: wild, token: link.token })).toEqual({
            ok: false,
            reason: 'invalid',
          });
        }
      }
      expect(await svc.describeSupportChange({ userId: u, token: link.token })).toEqual({
        ok: true,
        newAddress: addr('sc-wild-new'),
      });
    });

    it('neither opening the link nor wrong tokens for its user use it up', async () => {
      const u = await makeUser('sc-opens');
      const link = await issue(u, addr('sc-opens-new'));
      for (let i = 0; i <= svc.ADDRESS_CODE_MAX_TRIES; i++) {
        expect(await svc.describeSupportChange({ userId: u, token: link.token })).toEqual({
          ok: true,
          newAddress: addr('sc-opens-new'),
        });
      }
      expect(await svc.confirmSupportChange({ userId: u, token: link.token })).toMatchObject({
        ok: true,
      });

      const v = await makeUser('sc-guessed');
      const guessed = await issue(v, addr('sc-guessed-new'));
      // Someone who knows only the user id, trying tokens on both checks.
      for (let i = 0; i < svc.ADDRESS_CODE_MAX_TRIES * 2; i++) {
        expect(await svc.describeSupportChange({ userId: v, token: 'x'.repeat(43) })).toEqual({
          ok: false,
          reason: 'invalid',
        });
        expect(await svc.confirmSupportChange({ userId: v, token: 'z'.repeat(43) })).toEqual({
          ok: false,
          reason: 'invalid',
        });
      }
      const [row] = await rowsOf(v);
      expect(row.attempts).toBe(0);
      expect(await svc.describeSupportChange({ userId: v, token: guessed.token })).toEqual({
        ok: true,
        newAddress: addr('sc-guessed-new'),
      });
      expect(await svc.confirmSupportChange({ userId: v, token: guessed.token })).toEqual({
        ok: true,
        newAddress: addr('sc-guessed-new'),
      });
    });

    it('writes its audit row in the change: a refused row leaves the account and the link as they were', async () => {
      const u = await makeUser('sc-audit-fail');
      const link = await issue(u, addr('sc-audit-fail-new'));
      const name = `it_refuse_confirm_${suite}`.replace(/[^a-z0-9_]/gi, '_');
      await prisma.$executeRawUnsafe(`
        CREATE OR REPLACE FUNCTION ${name}() RETURNS trigger AS $$
        BEGIN RAISE EXCEPTION 'audit write refused'; END $$ LANGUAGE plpgsql`);
      await prisma.$executeRawUnsafe(`
        CREATE TRIGGER ${name} BEFORE INSERT ON platform_audit_logs
        FOR EACH ROW WHEN (NEW.target_id = '${u}')
        EXECUTE FUNCTION ${name}()`);
      try {
        await expect(svc.confirmSupportChange({ userId: u, token: link.token })).rejects.toThrow();
      } finally {
        await prisma.$executeRawUnsafe(`DROP TRIGGER IF EXISTS ${name} ON platform_audit_logs`);
        await prisma.$executeRawUnsafe(`DROP FUNCTION IF EXISTS ${name}()`);
      }
      expect((await prisma.user.findUniqueOrThrow({ where: { id: u } })).email).toBe(
        addr('sc-audit-fail')
      );
      expect(await svc.confirmSupportChange({ userId: u, token: link.token })).toEqual({
        ok: true,
        newAddress: addr('sc-audit-fail-new'),
      });
      expect(await prisma.platformAuditLog.count({ where: { target_id: u } })).toBe(1);
    });

    it('is sent only to the new address, with its wording, the token stored only as the HMAC', async () => {
      const u = await makeUser('sc-send');
      const link = await issue(u, addr('sc-send-new'));
      expect(sent).toHaveLength(1);
      expect(link.mail.to).toBe(addr('sc-send-new'));
      const body = text(link.mail.html);
      expect(body).toContain(
        "This link confirms this address for your Classmoji account, at Classmoji support's request. If you didn't ask Classmoji support for this, ignore it."
      );
      expect(body).toContain('Confirm this address');
      // The token and the user travel in the fragment only.
      expect(link.href.startsWith('https://app.example.test/confirm-address#u=')).toBe(true);
      expect(link.href.split('#')[0]).toBe('https://app.example.test/confirm-address');
      expect(link.userId).toBe(u);
      expect(link.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
      const [row] = await rowsOf(u);
      expect(row.identifier.startsWith(`address-code:support-change:${u}:`)).toBe(true);
      expect(row.value).not.toContain(link.token);
      expect(row.value.split('|')[0]).toBe(
        keyed(JSON.stringify(['support-change', u, addr('sc-send-new'), link.token]))
      );
      expect(row.expires_at.getTime() - Date.now()).toBeGreaterThan(23.9 * 3600 * 1000);
    });

    it('describing it (the page opening) changes nothing on the account', async () => {
      const u = await makeUser('sc-describe');
      const link = await issue(u, addr('sc-describe-new'));
      const before = await prisma.user.findUniqueOrThrow({ where: { id: u } });
      expect(await svc.describeSupportChange({ userId: u, token: link.token })).toEqual({
        ok: true,
        newAddress: addr('sc-describe-new'),
      });
      expect(JSON.stringify(await prisma.user.findUniqueOrThrow({ where: { id: u } }))).toBe(
        JSON.stringify(before)
      );
      expect(await svc.describeSupportChange({ userId: u, token: 'y'.repeat(43) })).toEqual({
        ok: false,
        reason: 'invalid',
      });
    });

    it('confirming stores the address verified, burns other codes, writes the row, mails the old address', async () => {
      const u = await makeUser('sc-confirm', { emailVerified: false });
      await prisma.session.create({
        data: {
          user_id: u,
          token: `tok-${suite}-confirm`,
          expires_at: new Date(Date.now() + 3600_000),
        },
      });
      await prisma.account.create({
        data: { user_id: u, provider_id: 'credential', account_id: u, password: 'hash-stays' },
      });
      await prisma.classroomInvite.create({
        data: {
          school_email: addr('sc-confirm-new'),
          student_name: 'S',
          classroom_id: classroomId,
        },
      });
      // Pending codes of every kind, to be burned.
      await svc.sendAddressCode({
        purpose: 'sign-up',
        userId: u,
        address: addr('sc-other'),
        binding: B1,
      });
      await svc.sendAddressCode({
        purpose: 'link',
        userId: u,
        address: addr('sc-confirm'),
        binding: B1,
        classroomName: 'C',
        lmsIdentity: { name: 'Ada', email: null },
      });
      const link = await issue(u, addr('sc-confirm-new'));
      expect(await rowsOf(u)).toHaveLength(3);
      const before = await prisma.user.findUniqueOrThrow({ where: { id: u } });
      sent.length = 0;

      expect(await svc.confirmSupportChange({ userId: u, token: link.token })).toEqual({
        ok: true,
        newAddress: addr('sc-confirm-new'),
      });
      const after = await prisma.user.findUniqueOrThrow({ where: { id: u } });
      expect(after.email).toBe(addr('sc-confirm-new'));
      expect(after.emailVerified).toBe(true);
      expect(after.session_epoch).toBe(before.session_epoch);
      expect(await rowsOf(u)).toHaveLength(0);
      // No session ends; the password stays.
      expect(await prisma.session.count({ where: { user_id: u } })).toBe(1);
      expect(
        (await prisma.account.findFirst({ where: { user_id: u, provider_id: 'credential' } }))
          ?.password
      ).toBe('hash-stays');
      // The user's own platform row, ids only.
      const rows = await prisma.platformAuditLog.findMany({ where: { target_id: u } });
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        actor_id: u,
        action: 'address.support_change.confirm',
        target_type: 'user',
        target_id: u,
        classroom_id: null,
        data: { tool: 'web:address.support_change_confirm' },
      });
      expect(JSON.stringify(rows[0].data)).not.toContain('example.test');
      // The old address gets the support notice.
      expect(sent).toHaveLength(1);
      expect(sent[0].to).toBe(addr('sc-confirm'));
      expect(text(sent[0].html)).toContain(
        "Classmoji support changed this account's address. If you didn't ask, reply to support."
      );
      // The invite for the new address is claimed.
      expect(
        await prisma.classroomMembership.count({
          where: { user_id: u, classroom_id: classroomId, role: 'STUDENT' },
        })
      ).toBe(1);

      // A second confirm changes nothing.
      expect(await svc.confirmSupportChange({ userId: u, token: link.token })).toEqual({
        ok: false,
        reason: 'invalid',
      });
      expect(await prisma.platformAuditLog.count({ where: { target_id: u } })).toBe(1);
    });

    it('fails after 24 hours', async () => {
      const u = await makeUser('sc-expired');
      const link = await issue(u, addr('sc-expired-new'));
      await prisma.verification.updateMany({
        where: { identifier: { startsWith: `address-code:support-change:${u}:` } },
        data: { expires_at: new Date(Date.now() - 1000) },
      });
      expect(await svc.confirmSupportChange({ userId: u, token: link.token })).toEqual({
        ok: false,
        reason: 'invalid',
      });
      expect((await prisma.user.findUniqueOrThrow({ where: { id: u } })).email).toBe(
        addr('sc-expired')
      );
    });

    it('never works for another user or another address; a change-new code cannot confirm it', async () => {
      const u = await makeUser('sc-other-user');
      const v = await makeUser('sc-other-user-b');
      const link = await issue(u, addr('sc-ou-new'));
      await issue(v, addr('sc-ou-new-b'));
      expect(await svc.confirmSupportChange({ userId: v, token: link.token })).toEqual({
        ok: false,
        reason: 'invalid',
      });
      expect((await prisma.user.findUniqueOrThrow({ where: { id: v } })).email).toBe(
        addr('sc-other-user-b')
      );

      // The row's address swapped for another: the token no longer passes.
      const [row] = await rowsOf(u);
      await prisma.verification.update({
        where: { id: row.id },
        data: { value: `${row.value.split('|')[0]}|${addr('sc-swapped')}` },
      });
      expect(await svc.confirmSupportChange({ userId: u, token: link.token })).toEqual({
        ok: false,
        reason: 'invalid',
      });

      // A change-new code for the same address is not a link.
      const w = await makeUser('sc-code');
      const wl = await issue(w, addr('sc-code-new'));
      await svc.sendAddressCode({
        purpose: 'change-new',
        userId: w,
        address: addr('sc-code-new'),
        binding: B1,
      });
      const code = codeIn(lastMail().html);
      expect(await svc.confirmSupportChange({ userId: w, token: code })).toEqual({
        ok: false,
        reason: 'invalid',
      });
      expect((await prisma.user.findUniqueOrThrow({ where: { id: w } })).email).toBe(
        addr('sc-code')
      );
      // The link itself still works.
      expect(await svc.confirmSupportChange({ userId: w, token: wl.token })).toMatchObject({
        ok: true,
      });
    });

    it('a newer link replaces the older one', async () => {
      const u = await makeUser('sc-newer');
      const first = await issue(u, addr('sc-newer-1'));
      const second = await issue(u, addr('sc-newer-2'));
      expect(await svc.confirmSupportChange({ userId: u, token: first.token })).toEqual({
        ok: false,
        reason: 'invalid',
      });
      expect(await svc.confirmSupportChange({ userId: u, token: second.token })).toEqual({
        ok: true,
        newAddress: addr('sc-newer-2'),
      });
    });

    it('staff powers gained after the send refuse the confirm, and nothing changes', async () => {
      const u = await makeUser('sc-gained');
      const link = await issue(u, addr('sc-gained-new'));
      await prisma.classroomMembership.create({
        data: { classroom_id: classroomId, user_id: u, role: 'TEACHER', has_accepted_invite: true },
      });
      expect(await svc.confirmSupportChange({ userId: u, token: link.token })).toEqual({
        ok: false,
        reason: 'staff_powers',
      });
      const user = await prisma.user.findUniqueOrThrow({ where: { id: u } });
      expect(user.email).toBe(addr('sc-gained'));
      expect(await prisma.platformAuditLog.count({ where: { target_id: u } })).toBe(0);
      // MUTATION: commit the refusal with the link used → this fails.
      // The link is not spent: once the refusal is gone, it confirms.
      expect(await svc.describeSupportChange({ userId: u, token: link.token })).toMatchObject({
        ok: true,
      });
      await prisma.classroomMembership.deleteMany({ where: { user_id: u } });
      expect(await svc.confirmSupportChange({ userId: u, token: link.token })).toEqual({
        ok: true,
        newAddress: addr('sc-gained-new'),
      });
    });

    it('the address taken by another account after the send refuses the confirm, and nothing changes', async () => {
      const u = await makeUser('sc-taken');
      const link = await issue(u, addr('sc-taken-new'));
      await makeUser('sc-taker', { email: addr('sc-taken-new').toUpperCase() });
      sent.length = 0;
      expect(await svc.confirmSupportChange({ userId: u, token: link.token })).toEqual({
        ok: false,
        reason: 'address_taken',
      });
      expect((await prisma.user.findUniqueOrThrow({ where: { id: u } })).email).toBe(
        addr('sc-taken')
      );
      expect(sent).toHaveLength(0);
      expect(await svc.describeSupportChange({ userId: u, token: link.token })).toMatchObject({
        ok: true,
      });
    });

    it('a launch-only account refuses the confirm', async () => {
      const u = await makeUser('sc-launch-later');
      const link = await issue(u, addr('sc-ll-new'));
      await prisma.user.update({ where: { id: u }, data: { lti_created_at: new Date() } });
      expect(await svc.confirmSupportChange({ userId: u, token: link.token })).toEqual({
        ok: false,
        reason: 'launch_only',
      });
      expect((await prisma.user.findUniqueOrThrow({ where: { id: u } })).email).toBe(
        addr('sc-launch-later')
      );
    });
  });

  describe('sliding limits', () => {
    const MINUTE = 60_000;
    const limit = { kind: `auth-test-${suite}`, max: 10, windowMs: MINUTE };
    /** How many of `times` attempts get through. */
    const through = async (key: string, times: number) => {
      let allowed = 0;
      for (let i = 0; i < times; i++) if (await svc.countAttempt(limit, key)) allowed++;
      return allowed;
    };
    let start: number;
    beforeEach(() => {
      start = Math.floor(Date.now() / MINUTE) * MINUTE;
      vi.useFakeTimers({ toFake: ['Date'], now: start });
    });
    afterEach(async () => {
      vi.useRealTimers();
      vi.restoreAllMocks();
      await prisma.addressCodeCounter.deleteMany({ where: { kind: limit.kind } });
    });

    it('weigh the window before by the share of it still within the last windowMs', async () => {
      expect(await through('a', 12)).toBe(10);
      vi.setSystemTime(start + MINUTE);
      expect(await svc.hasRoom(limit, 'a')).toBe(false);
      expect(await through('a', 5)).toBe(0);
      vi.setSystemTime(start + 1.5 * MINUTE);
      expect(await svc.hasRoom(limit, 'a')).toBe(true);
      expect(await through('a', 12)).toBe(5);
      vi.setSystemTime(start + 3 * MINUTE);
      expect(await through('a', 12)).toBe(10);
      expect(await through('b', 1)).toBe(1);
    });

    it('let no more than max through at once, and take a hit given back as never made', async () => {
      const hits = await Promise.all(
        Array.from({ length: 40 }, () => svc.countAttempt(limit, 'c'))
      );
      const taken = hits.filter(hit => hit !== null);
      expect(taken).toHaveLength(10);
      await taken[0]!();
      expect(await through('c', 3)).toBe(1);
    });

    it('repeat a refusal for a second', async () => {
      expect(svc.refusedJustNow(limit, 'd')).toBe(false);
      await through('d', 11);
      expect(svc.refusedJustNow(limit, 'd')).toBe(true);
      expect(svc.refusedJustNow(limit, 'e')).toBe(false);
      vi.setSystemTime(start + 1000);
      expect(svc.refusedJustNow(limit, 'd')).toBe(false);
    });

    it('are pruned after two hours, and a prune that fails refuses nothing', async () => {
      const row = (hoursAgo: number) => ({
        kind: limit.kind,
        key: `h${hoursAgo}`,
        window_start: new Date(start - hoursAgo * 60 * MINUTE),
        count: 1,
      });
      await prisma.addressCodeCounter.createMany({ data: [row(1), row(2), row(3)] });
      vi.spyOn(Math, 'random').mockReturnValue(0);
      expect(await through('f', 1)).toBe(1);
      const keys = (
        await prisma.addressCodeCounter.findMany({
          where: { kind: limit.kind, key: { startsWith: 'h' } },
          orderBy: { key: 'asc' },
        })
      ).map(({ key }) => key);
      expect(keys).toEqual(['h1', 'h2']);
      vi.spyOn(prisma.addressCodeCounter, 'deleteMany').mockRejectedValueOnce(new Error('down'));
      expect(await through('g', 1)).toBe(1);
    });
  });
});
