/**
 * The LTI registry's rules on a real database (lti.service.ts):
 *   - platform URLs: https on a public host that is not Classmoji's; a save
 *     reads the keys URL first and writes nothing unless it answers a key set
 *     with an RSA signing key; an edit clears its installs' approval, moves
 *     proven installs' API origin and token URL (a host pattern completed by
 *     the pinned host, none when it no longer fits) in one statement, naming
 *     a bounded number of them, and the stamp caches are kept under, and ends the
 *     platform's launch sessions only for the issuer, auth URL, keys URL or
 *     `multi_tenant`; the kind and `multi_tenant` are frozen once an install
 *     has been proven (deleting it reopens nothing) or while LMS user rows
 *     are keyed by the platform;
 *   - installs: several owners may register one; one owner's repeat is the
 *     same row; refused once proven; the pending caps per owner and per
 *     address; the address stored only as a keyed hash; approval needs the
 *     proof launch and the install and platform switched
 *     on; an owner withdraws only their own install, only before its proof
 *     launch and while it is switched on, with their row;
 *   - course links: approval under the mode rules (classroom mode set once,
 *     a pending sibling with the other mode refuses, `classmoji` refused
 *     while `LTI_CLASSMOJI_ACCOUNTS_READY` is off; refused while the link,
 *     install or platform is off, or while the
 *     classroom is not open), the course's other pending links deleted and
 *     named, the platform row in the same transaction; an owner sees and changes only their own
 *     classroom's links (X vs Y) and only their own installs (A vs B);
 *     unbinding ends the link's confined sessions;
 *   - the owner's gate: the admins-only flag and the classroom's state.
 *
 * Runs only against a local database that is not the shared dev one.
 */

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

// A platform save reads its keys URL; here the answer is set by each test.
const keysAnswer = vi.hoisted(() => ({
  body: { keys: [{ kty: 'RSA', n: 'n', e: 'AQAB', kid: 'k1', use: 'sig' }] } as unknown,
  fail: false,
  calls: [] as string[],
}));
vi.mock('../ltiFetch.ts', async importOriginal => {
  const real = await importOriginal<typeof import('../ltiFetch.ts')>();
  return {
    ...real,
    ltiFetchJson: async (url: string) => {
      keysAnswer.calls.push(url);
      if (keysAnswer.fail) throw new real.LtiFetchError('HTTP_ERROR', 404);
      return keysAnswer.body;
    },
  };
});
const GOOD_KEYS = keysAnswer.body;

const DATABASE_URL = process.env.DATABASE_URL ?? '';
const isLocal = /@(localhost|127\.0\.0\.1)[:/]/.test(DATABASE_URL);
const isSharedDevDb = /\/classmoji(\?|$)/.test(DATABASE_URL);
const RUN = Boolean(DATABASE_URL) && isLocal && !isSharedDevDb;

describe.skipIf(!RUN)('LTI registry (real database)', async () => {
  const { default: getPrisma } = await import('@classmoji/database');
  const lti = await import('../lti.service.ts');
  const db = getPrisma();
  const suite = `lti${Date.now().toString(36)}`;
  const ids = {
    admin: '',
    ownerA: '',
    ownerB: '',
    org: '',
    classX: '',
    classY: '',
    platform: '',
    canvas: '',
  };
  const platformInput = (over: Partial<Parameters<typeof lti.createPlatform>[0]> = {}) => ({
    name: `Test LMS ${suite}`,
    issuer: `https://${suite}.lms.coursera.org`,
    auth_url: `https://${suite}.lms.coursera.org/auth`,
    keys_url: `https://${suite}.lms.coursera.org/jwks`,
    token_url: `https://${suite}.lms.coursera.org/token`,
    api_origin: `https://${suite}.lms.coursera.org`,
    multi_tenant: false,
    kind: 'coursera' as const,
    ...over,
  });
  const audit = (action: string) => ({
    actor_id: ids.admin,
    action,
    target_type: 'lti',
    target_id: null,
    classroom_id: null,
    data: {},
  });

  beforeAll(async () => {
    const user = (tag: string) =>
      db.user.create({ data: { name: tag, email: `${tag}-${suite}@example.test` } });
    ids.admin = (await user('admin')).id;
    ids.ownerA = (await user('owner-a')).id;
    ids.ownerB = (await user('owner-b')).id;
    process.env.PLATFORM_ADMIN_USER_IDS = ids.admin;
    ids.org = (
      await db.gitOrganization.create({
        data: { provider: 'GITHUB', provider_id: suite, login: `org-${suite}` },
      })
    ).id;
    const classroom = async (tag: string) =>
      (
        await db.classroom.create({
          data: {
            slug: `${tag}-${suite}`,
            git_org_id: ids.org,
            name: tag,
            content_namespace: `${tag}-${suite}`,
            content_repo: `content-${tag}-${suite}`,
          },
        })
      ).id;
    ids.classX = await classroom('x');
    ids.classY = await classroom('y');
  });

  afterAll(async () => {
    await db.ltiCourseLink.deleteMany({
      where: { classroom_id: { in: [ids.classX, ids.classY] } },
    });
    await db.ltiInstall.deleteMany({ where: { platform_id: { in: [ids.platform, ids.canvas] } } });
    await db.ltiPlatform.deleteMany({ where: { id: { in: [ids.platform, ids.canvas] } } });
    await db.classroom.deleteMany({ where: { id: { in: [ids.classX, ids.classY] } } });
    await db.gitOrganization.delete({ where: { id: ids.org } });
    await db.platformAuditLog.deleteMany({ where: { actor_id: ids.admin } });
    await db.user.deleteMany({ where: { id: { in: [ids.admin, ids.ownerA, ids.ownerB] } } });
  });

  describe('platform URLs', () => {
    it.each([
      ['http://lms.coursera.org/x'],
      ['https://lms.coursera.org:8443/x'],
      ['https://user:pw@lms.coursera.org/x'],
      ['https://localhost/x'],
      ['https://10.0.0.1/x'],
      ['https://[::1]/x'],
      ['https://metadata.internal/x'],
      ['https://classmoji.io/x'],
      ['https://app.classmoji.io/x'],
    ])('refuses %s', raw => {
      expect(lti.normalizeLtiUrl(raw)).toBeNull();
    });

    it('refuses the webapp host', () => {
      const saved = process.env.WEBAPP_URL;
      process.env.WEBAPP_URL = 'https://webapp.example.org';
      try {
        expect(lti.normalizeLtiUrl('https://webapp.example.org/lti')).toBeNull();
      } finally {
        process.env.WEBAPP_URL = saved;
      }
    });

    it('takes a host pattern as an API origin only on a multi-tenant platform', () => {
      expect(
        lti.normalizeLtiUrl('https://*.instructure.com', { origin: true, pattern: true })
      ).toBe('https://*.instructure.com');
      expect(lti.normalizeLtiUrl('https://*.instructure.com', { origin: true })).toBeNull();
      expect(lti.normalizeLtiUrl('https://*.com', { origin: true, pattern: true })).toBeNull();
    });

    it.each([
      ['issuer', 'Issuer: '],
      ['auth_url', 'Authorization URL: '],
      ['keys_url', 'Keys URL: '],
      ['token_url', 'Token URL: '],
      ['api_origin', 'API origin: '],
    ] as const)('names the field it refuses (%s)', (field, label) => {
      expect(() =>
        lti.checkPlatformInput(platformInput({ [field]: 'http://x.example.com' }))
      ).toThrow(label);
    });

    it('says a host pattern needs a multi-tenant platform', () => {
      const input = platformInput({
        kind: 'canvas',
        api_origin: 'https://*.instructure.com',
      });
      expect(() => lti.checkPlatformInput(input)).toThrow(/Turn on Multi-tenant/);
      expect(lti.checkPlatformInput({ ...input, multi_tenant: true }).api_origin).toBe(
        'https://*.instructure.com'
      );
    });

    it.each([
      ['issuer', 'https://lms.example.com', 'Issuer: '],
      ['keys_url', 'https://notcoursera.org/jwks', 'Keys URL: '],
      ['token_url', 'https://coursera.org.example.com/token', 'Token URL: '],
      ['api_origin', 'https://api.example.com', 'API origin: '],
    ] as const)(
      'keeps a Coursera platform on coursera.org (%s), and a Canvas one free',
      (field, url, label) => {
        const input = platformInput({ [field]: url });
        expect(() => lti.checkPlatformInput(input)).toThrow(`${label}A Coursera`);
        expect(lti.checkPlatformInput({ ...input, kind: 'canvas' })[field]).toBe(url);
        expect(
          lti.checkPlatformInput(platformInput({ issuer: 'https://coursera.org' })).issuer
        ).toBe('https://coursera.org');
      }
    );

    // MUTATION: drop the kind check from `checkPlatformInput` → this fails.
    it('takes Canvas and Coursera only, on create and on edit', async () => {
      const other = platformInput({
        issuer: `https://kind-${suite}.lms.coursera.org`,
        kind: 'other' as never,
      });
      await expect(lti.createPlatform(other)).rejects.toMatchObject({ code: 'invalid_kind' });
      await expect(lti.updatePlatform('any', other)).rejects.toMatchObject({
        code: 'invalid_kind',
      });
      for (const kind of lti.LTI_PLATFORM_KINDS) {
        expect(lti.checkPlatformInput(platformInput({ kind })).kind).toBe(kind);
      }
    });
  });

  it('creates a platform with its platform row, refusing a second one with its issuer', async () => {
    const created = await lti.createPlatform(platformInput(), {
      audit: id => ({ ...audit('lti.platform.create'), target_id: id }),
    });
    ids.platform = created.id;
    const rows = await db.platformAuditLog.findMany({
      where: { actor_id: ids.admin, action: 'lti.platform.create' },
    });
    expect(rows.map(r => r.target_id)).toEqual([created.id]);
    await expect(lti.createPlatform(platformInput({ name: 'again' }))).rejects.toMatchObject({
      code: 'issuer_taken',
    });
    await expect(
      lti.createPlatform(
        platformInput({ issuer: 'https://other.example.com', keys_url: 'http://x.example.com' })
      )
    ).rejects.toMatchObject({ code: 'invalid_url' });
  });

  it('reads the keys URL on save and writes nothing unless it answers an RSA signing key', async () => {
    const issuer = `https://probe-${suite}.lms.coursera.org`;
    const input = platformInput({ issuer, keys_url: `${issuer}/jwks` });
    const answers: [unknown, boolean][] = [
      [{ keys: [] }, false],
      [{ nokeys: true }, false],
      [{ keys: [{ kty: 'EC', crv: 'P-256', x: 'x', y: 'y' }] }, false],
      [{ keys: [{ kty: 'RSA', n: 'n', e: 'AQAB', use: 'enc' }] }, false],
      [{ keys: [{ kty: 'RSA', n: 'n', e: 'AQAB', d: 'private' }] }, false],
      [
        {
          keys: Array.from({ length: 51 }, (_, i) => ({
            kty: 'RSA',
            n: 'n',
            e: 'AQAB',
            kid: `k${i}`,
          })),
        },
        false,
      ],
      [null, true],
    ];
    try {
      for (const [body, fail] of answers) {
        keysAnswer.body = body;
        keysAnswer.fail = fail;
        keysAnswer.calls.length = 0;
        await expect(lti.createPlatform(input)).rejects.toMatchObject({ code: 'keys_unreadable' });
        expect(keysAnswer.calls).toEqual([`${issuer}/jwks`]);
        await expect(
          lti.updatePlatform(ids.platform, platformInput({ keys_url: `${issuer}/jwks` }))
        ).rejects.toMatchObject({ code: 'keys_unreadable' });
      }
    } finally {
      keysAnswer.body = GOOD_KEYS;
      keysAnswer.fail = false;
    }
    expect(await db.ltiPlatform.count({ where: { issuer } })).toBe(0);
    const platform = await db.ltiPlatform.findUniqueOrThrow({ where: { id: ids.platform } });
    expect(platform.keys_url).toBe(`https://${suite}.lms.coursera.org/jwks`);
  });

  describe('installs', () => {
    const register = (userId: string, clientId: string, ip: string | null = '203.0.113.9') =>
      lti.registerInstall(
        { platformId: ids.platform, clientId, deploymentId: 'dep-1', userId, ip },
        { actor: null, classroomId: ids.classX }
      );

    it('lets several owners register one, and an owner repeat returns the same row', async () => {
      const a = await register(ids.ownerA, 'client-1');
      const again = await register(ids.ownerA, 'client-1');
      const b = await register(ids.ownerB, 'client-1');
      expect(a.created).toBe(true);
      expect(again).toMatchObject({ created: false, install: { id: a.install.id } });
      expect(b.install.id).not.toBe(a.install.id);
    });

    it('stores the client address only as a keyed hash', async () => {
      const row = await db.ltiInstall.findFirstOrThrow({
        where: { platform_id: ids.platform, registered_by: ids.ownerA, client_id: 'client-1' },
      });
      expect(row.request_ip).toMatch(/^[0-9a-f]{64}$/);
      expect(row.request_ip).not.toContain('203.0.113.9');
    });

    it('caps pending installs per owner', async () => {
      for (let i = 2; i <= lti.MAX_PENDING_INSTALLS_PER_OWNER; i++) {
        await register(ids.ownerA, `client-${i}`, null);
      }
      await expect(register(ids.ownerA, 'client-over', null)).rejects.toMatchObject({
        code: 'pending_cap_owner',
      });
    });

    it('caps pending installs per client address', async () => {
      const users = [];
      for (let i = 0; i < lti.MAX_PENDING_INSTALLS_PER_IP; i++) {
        users.push(
          (
            await db.user.create({
              data: { name: `ip-${i}`, email: `ip-${i}-${suite}@example.test` },
            })
          ).id
        );
      }
      try {
        // Two already pending from this address (owner A's and B's client-1).
        for (const [i, userId] of users.slice(0, lti.MAX_PENDING_INSTALLS_PER_IP - 2).entries()) {
          await register(userId, `ipc-${i}`, '198.51.100.7');
        }
        await register(ids.ownerB, 'ip-b-1', '198.51.100.7');
        await register(ids.ownerB, 'ip-b-2', '198.51.100.7');
        await expect(register(users.at(-1)!, 'ip-over', '198.51.100.7')).rejects.toMatchObject({
          code: 'pending_cap_ip',
        });
      } finally {
        await db.ltiInstall.deleteMany({ where: { registered_by: { in: users } } });
        await db.user.deleteMany({ where: { id: { in: users } } });
      }
    });

    it('refuses once proven, and approval needs the proof', async () => {
      const a = await db.ltiInstall.findFirstOrThrow({
        where: { platform_id: ids.platform, registered_by: ids.ownerA, client_id: 'client-1' },
      });
      await expect(lti.approveInstall(a.id, ids.admin)).rejects.toMatchObject({
        code: 'install_not_proven',
      });
      await db.ltiInstall.update({ where: { id: a.id }, data: { proven_at: new Date() } });
      await expect(register(ids.ownerB, 'client-1')).rejects.toMatchObject({
        code: 'already_registered',
      });
      await lti.approveInstall(a.id, ids.admin, { audit: audit('lti.install.approve') });
      expect(
        (await db.ltiInstall.findUniqueOrThrow({ where: { id: a.id } })).approved_at
      ).not.toBeNull();
    });

    it('a URL edit clears install approval, a rename none', async () => {
      const approved = () =>
        db.ltiInstall.count({ where: { platform_id: ids.platform, approved_at: { not: null } } });
      expect(await approved()).toBe(1);
      const opened = await db.ltiPlatform.findUniqueOrThrow({ where: { id: ids.platform } });
      const renamed = await lti.updatePlatform(ids.platform, platformInput({ name: 'Renamed' }), {
        seenAt: opened.updated_at.getTime(),
      });
      expect(renamed.changed).toEqual(['name']);
      // A form opened before that edit, or one that names no version: refused, nothing changed.
      for (const seenAt of [opened.updated_at.getTime(), NaN]) {
        await expect(
          lti.updatePlatform(ids.platform, platformInput({ name: 'Stale' }), { seenAt })
        ).rejects.toMatchObject({ code: 'platform_changed' });
      }
      const held = await db.ltiPlatform.findUniqueOrThrow({ where: { id: ids.platform } });
      expect(held.name).toBe('Renamed');
      expect(held.updated_at).toEqual(renamed.updatedAt);
      // An edit that lands while the keys are read: decided again under the lock.
      await expect(
        lti.updatePlatform(ids.platform, platformInput({ name: 'Stale' }), {
          seenAt: held.updated_at.getTime(),
          probeKeys: async () => {
            await db.ltiPlatform.update({
              where: { id: ids.platform },
              data: { name: 'Renamed', updated_at: new Date(Date.now() + 1000) },
            });
          },
        })
      ).rejects.toMatchObject({ code: 'platform_changed' });
      expect(renamed.unapprovedCount).toBe(0);
      expect(await approved()).toBe(1);
      await lti.updatePlatform(
        ids.platform,
        platformInput({ auth_url: `https://${suite}.lms.coursera.org/auth2` })
      );
      expect(await approved()).toBe(0);
    });

    it('freezes the kind once an install is proven', async () => {
      await expect(
        lti.updatePlatform(ids.platform, platformInput({ kind: 'canvas' }))
      ).rejects.toMatchObject({ code: 'kind_frozen' });
    });

    it('freezes multi_tenant once an install is proven', async () => {
      await expect(
        lti.updatePlatform(ids.platform, platformInput({ multi_tenant: true }))
      ).rejects.toMatchObject({ code: 'multi_tenant_frozen' });
      expect(
        (await db.ltiPlatform.findUniqueOrThrow({ where: { id: ids.platform } })).multi_tenant
      ).toBe(false);
    });

    it('keeps the kind and multi_tenant frozen once its only proven install is deleted', async () => {
      const p = await platformWithSession('gone');
      try {
        await db.session.deleteMany({ where: { token: p.token } });
        await db.ltiCourseLink.deleteMany({ where: { platform_id: p.platform.id } });
        const stamp = async () =>
          (await db.ltiPlatform.findUniqueOrThrow({ where: { id: p.platform.id } })).updated_at;
        const before = await stamp();
        await lti.deleteInstall(p.install.id);
        expect(await db.ltiInstall.count({ where: { platform_id: p.platform.id } })).toBe(0);
        // The mark does not move the stamp launches were verified under.
        expect(await stamp()).toEqual(before);
        await expect(
          lti.updatePlatform(p.platform.id, { ...p.input, kind: 'canvas' })
        ).rejects.toMatchObject({ code: 'kind_frozen' });
        await expect(
          lti.updatePlatform(p.platform.id, { ...p.input, multi_tenant: true })
        ).rejects.toMatchObject({ code: 'multi_tenant_frozen' });
      } finally {
        await p.drop();
      }
    });

    it.each(['classroom identity', 'course identity', 'lti account', 'launch block'] as const)(
      'freezes the kind and multi_tenant while the platform holds an LMS user row (%s), with no proven install',
      async row => {
        const host = `rows-${row.replace(/ /g, '')}-${suite}.lms.coursera.org`;
        const input = platformInput({
          name: `rows ${row} ${suite}`,
          issuer: `https://${host}`,
          auth_url: `https://${host}/auth`,
          keys_url: `https://${host}/jwks`,
          token_url: `https://${host}/token`,
          api_origin: `https://${host}`,
        });
        const platform = await lti.createPlatform(input);
        const userKey = `${platform.id}|learner-${suite}`;
        try {
          if (row === 'classroom identity') {
            await db.ltiClassroomIdentity.create({
              data: { classroom_id: ids.classX, user_key: userKey },
            });
          } else if (row === 'course identity') {
            // A course of an install never proven: the identity alone freezes it.
            const install = await db.ltiInstall.create({
              data: {
                platform_id: platform.id,
                client_id: `rows-client-${suite}`,
                deployment_id: `rows-dep-${suite}`,
              },
            });
            const link = await db.ltiCourseLink.create({
              data: {
                install_id: install.id,
                platform_id: platform.id,
                course_key: `rows-${suite}`,
                classroom_id: ids.classY,
                learner_accounts: 'lms_only',
                bound_by: ids.ownerB,
              },
            });
            await db.ltiCourseIdentity.create({
              data: { course_link_id: link.id, user_id: ids.ownerB, user_key: userKey },
            });
          } else if (row === 'lti account') {
            await db.account.create({
              data: { user_id: ids.ownerB, provider_id: 'lti', account_id: userKey },
            });
          } else {
            await db.ltiLaunchBlock.create({
              data: { classroom_id: ids.classX, user_key: userKey },
            });
          }
          expect(await lti.isPlatformFrozen(platform)).toBe(true);
          await expect(
            lti.updatePlatform(platform.id, { ...input, kind: 'canvas' })
          ).rejects.toMatchObject({ code: 'kind_frozen' });
          await expect(
            lti.updatePlatform(platform.id, { ...input, multi_tenant: true })
          ).rejects.toMatchObject({ code: 'multi_tenant_frozen' });
        } finally {
          await db.ltiClassroomIdentity.deleteMany({ where: { user_key: userKey } });
          await db.ltiCourseIdentity.deleteMany({ where: { user_key: userKey } });
          await db.ltiCourseLink.deleteMany({ where: { platform_id: platform.id } });
          await db.ltiInstall.deleteMany({ where: { platform_id: platform.id } });
          await db.account.deleteMany({ where: { provider_id: 'lti', account_id: userKey } });
          await db.ltiLaunchBlock.deleteMany({ where: { user_key: userKey } });
          await db.ltiPlatform.deleteMany({ where: { id: platform.id } });
        }
      }
    );

    it('a platform with no proven install and no LMS user row may change its kind and multi_tenant', async () => {
      const host = `fresh-${suite}.lms.coursera.org`;
      const input = platformInput({
        name: `fresh ${suite}`,
        issuer: `https://${host}`,
        auth_url: `https://${host}/auth`,
        keys_url: `https://${host}/jwks`,
        token_url: `https://${host}/token`,
        api_origin: `https://${host}`,
      });
      const platform = await lti.createPlatform(input);
      try {
        expect(await lti.isPlatformFrozen(platform)).toBe(false);
        await lti.updatePlatform(platform.id, { ...input, kind: 'canvas', multi_tenant: true });
        expect(
          await db.ltiPlatform.findUniqueOrThrow({ where: { id: platform.id } })
        ).toMatchObject({ kind: 'canvas', multi_tenant: true });
      } finally {
        await db.ltiPlatform.deleteMany({ where: { id: platform.id } });
      }
    });

    it('an edit of the API origin or token URL moves proven installs, unapproves them and moves the stamp', async () => {
      const proven = await db.ltiInstall.findFirstOrThrow({
        where: { platform_id: ids.platform, proven_at: { not: null } },
      });
      await db.ltiInstall.update({
        where: { id: proven.id },
        data: {
          api_origin: `https://${suite}.lms.coursera.org`,
          token_url: platformInput().token_url,
        },
      });
      await lti.approveInstall(proven.id, ids.admin);
      const before = await db.ltiPlatform.findUniqueOrThrow({ where: { id: ids.platform } });
      // An unchanged origin and token URL move nothing, and a rename unapproves nothing.
      const same = await lti.updatePlatform(
        ids.platform,
        platformInput({ auth_url: `https://${suite}.lms.coursera.org/auth2`, name: 'Same URLs' })
      );
      expect(same.movedInstalls).toEqual([]);
      expect(same.unapprovedInstalls).toEqual([]);

      const stampBefore = lti.platformStamp(
        await db.ltiPlatform.findUniqueOrThrow({ where: { id: ids.platform } })
      );
      const result = await lti.updatePlatform(
        ids.platform,
        platformInput({
          auth_url: `https://${suite}.lms.coursera.org/auth2`,
          api_origin: `https://www.${suite}.lms.coursera.org`,
          token_url: `https://${suite}.lms.coursera.org/token2`,
        }),
        {
          audit: r => ({
            ...audit('lti.platform.update'),
            data: { moved: r.movedInstalls, unapproved: r.unapprovedInstalls },
          }),
        }
      );
      expect(result).toEqual({
        changed: ['name', 'token_url', 'api_origin'],
        updatedAt: expect.any(Date),
        movedCount: 1,
        movedInstalls: [proven.id],
        unapprovedCount: 1,
        unapprovedInstalls: [proven.id],
        endedSessionUsers: 0,
      });
      const after = await db.ltiInstall.findUniqueOrThrow({ where: { id: proven.id } });
      expect(after).toMatchObject({
        api_origin: `https://www.${suite}.lms.coursera.org`,
        token_url: `https://${suite}.lms.coursera.org/token2`,
        approved_at: null,
        approved_by: null,
      });
      const platform = await db.ltiPlatform.findUniqueOrThrow({ where: { id: ids.platform } });
      expect(lti.platformStamp(platform)).toBeGreaterThan(stampBefore);
      expect(lti.platformStamp(platform)).toBeGreaterThan(lti.platformStamp(before));
      // A pending install keeps no copy of its own until its proof launch.
      const pending = await db.ltiInstall.findMany({
        where: { platform_id: ids.platform, proven_at: null },
        select: { api_origin: true },
      });
      expect(pending.every(p => p.api_origin === null)).toBe(true);
      const [row] = await db.platformAuditLog.findMany({
        where: { actor_id: ids.admin, action: 'lti.platform.update' },
      });
      expect(row.data).toEqual({ moved: [proven.id], unapproved: [proven.id] });
    });

    it('a host pattern is completed by the install’s pinned host; none when it no longer fits', async () => {
      const canvas = await lti.createPlatform(
        platformInput({
          name: `Canvas ${suite}`,
          issuer: `https://canvas-${suite}.example.com`,
          multi_tenant: true,
          api_origin: `https://*.canvas-${suite}.example.com`,
          kind: 'canvas',
        })
      );
      ids.canvas = canvas.id;
      const tenant = await db.ltiInstall.create({
        data: {
          platform_id: canvas.id,
          client_id: 'canvas-client',
          deployment_id: 'canvas-dep',
          registered_by: ids.ownerA,
          proven_at: new Date(),
          api_origin: `https://school.canvas-${suite}.example.com`,
          proof_launch: { host: `school.canvas-${suite}.example.com` },
        },
      });
      const edit = (over: Partial<Parameters<typeof lti.createPlatform>[0]>) =>
        lti.updatePlatform(
          canvas.id,
          platformInput({
            name: `Canvas ${suite}`,
            issuer: `https://canvas-${suite}.example.com`,
            multi_tenant: true,
            api_origin: `https://*.canvas-${suite}.example.com`,
            kind: 'canvas',
            ...over,
          })
        );
      expect(
        (await edit({ token_url: `https://canvas-${suite}.example.com/t2` })).movedInstalls
      ).toEqual([tenant.id]);
      expect(await db.ltiInstall.findUniqueOrThrow({ where: { id: tenant.id } })).toMatchObject({
        api_origin: `https://school.canvas-${suite}.example.com`,
        token_url: `https://canvas-${suite}.example.com/t2`,
      });
      const moved = await edit({
        token_url: `https://canvas-${suite}.example.com/t2`,
        api_origin: `https://*.elsewhere-${suite}.example.com`,
      });
      expect(moved.movedInstalls).toEqual([tenant.id]);
      expect(
        (await db.ltiInstall.findUniqueOrThrow({ where: { id: tenant.id } })).api_origin
      ).toBeNull();
    });

    it('ends the platform’s launch sessions for an issuer, auth URL or keys URL edit only', async () => {
      const proven = await db.ltiInstall.findFirstOrThrow({
        where: { platform_id: ids.platform, proven_at: { not: null } },
      });
      const link = await db.ltiCourseLink.create({
        data: {
          install_id: proven.id,
          platform_id: ids.platform,
          course_key: `edit-${suite}`,
          classroom_id: ids.classX,
          learner_accounts: 'lms_only',
          bound_by: ids.ownerA,
        },
      });
      const token = `edit-session-${suite}`;
      await db.session.create({
        data: {
          id: `edit-session-${suite}`,
          user_id: ids.ownerB,
          token,
          expires_at: new Date(Date.now() + 60 * 60 * 1000),
          lti_classroom_id: ids.classX,
          lti_course_link_id: link.id,
        },
      });
      const epoch = async () =>
        (await db.user.findUniqueOrThrow({ where: { id: ids.ownerB } })).session_epoch;
      const asInput = async (over: Partial<Parameters<typeof lti.createPlatform>[0]>) => {
        const row = await db.ltiPlatform.findUniqueOrThrow({ where: { id: ids.platform } });
        return {
          name: row.name,
          issuer: row.issuer,
          auth_url: row.auth_url,
          keys_url: row.keys_url,
          token_url: row.token_url,
          api_origin: row.api_origin,
          multi_tenant: row.multi_tenant,
          kind: row.kind,
          ...over,
        };
      };
      try {
        const before = await epoch();
        const kept = await lti.updatePlatform(
          ids.platform,
          await asInput({
            token_url: `https://${suite}.lms.coursera.org/token3`,
            api_origin: `https://${suite}.lms.coursera.org`,
          })
        );
        expect(kept.endedSessionUsers).toBe(0);
        expect(await db.session.count({ where: { token } })).toBe(1);
        expect(await epoch()).toBe(before);
        const ended = await lti.updatePlatform(
          ids.platform,
          await asInput({ keys_url: `https://${suite}.lms.coursera.org/jwks2` })
        );
        expect(ended.endedSessionUsers).toBe(1);
        expect(await db.session.count({ where: { token } })).toBe(0);
        expect(await epoch()).toBe(before + 1);
      } finally {
        await db.session.deleteMany({ where: { token } });
        await db.ltiCourseLink.delete({ where: { id: link.id } });
      }
    });

    /**
     * A platform of its own with a proven, approved install, a course link into
     * class X and one launch session under it (owner B's). `drop` removes them.
     */
    async function platformWithSession(label: string) {
      const host = `${label}-${suite}.lms.coursera.org`;
      const input = platformInput({
        name: `${label} ${suite}`,
        issuer: `https://${host}`,
        auth_url: `https://${host}/auth`,
        keys_url: `https://${host}/jwks`,
        token_url: `https://${host}/token`,
        api_origin: `https://${host}`,
      });
      const platform = await lti.createPlatform(input);
      const install = await db.ltiInstall.create({
        data: {
          platform_id: platform.id,
          client_id: `${label}-client`,
          deployment_id: 'dep',
          registered_by: ids.ownerA,
          proven_at: new Date(),
          approved_at: new Date(),
          api_origin: input.api_origin,
          token_url: input.token_url,
        },
      });
      const link = await db.ltiCourseLink.create({
        data: {
          install_id: install.id,
          platform_id: platform.id,
          course_key: `${label}-${suite}`,
          classroom_id: ids.classX,
          learner_accounts: 'lms_only',
          bound_by: ids.ownerA,
        },
      });
      const token = `${label}-session-${suite}`;
      await db.session.create({
        data: {
          id: token,
          user_id: ids.ownerB,
          token,
          expires_at: new Date(Date.now() + 60 * 60 * 1000),
          lti_classroom_id: ids.classX,
          lti_course_link_id: link.id,
        },
      });
      const drop = async () => {
        await db.session.deleteMany({ where: { token } });
        await db.ltiCourseLink.deleteMany({ where: { platform_id: platform.id } });
        await db.ltiInstall.deleteMany({ where: { platform_id: platform.id } });
        await db.ltiPlatform.deleteMany({ where: { id: platform.id } });
      };
      return { platform, install, input, host, token, drop };
    }

    it('says what stops a row’s launches from above it, the platform first', () => {
      const off = { disabled_at: new Date() };
      const on = { disabled_at: null };
      const approved = { ...on, approved_at: new Date() };
      expect(lti.ltiLaunchStop({ platform: on })).toBeNull();
      expect(lti.ltiLaunchStop({ platform: on, install: approved })).toBeNull();
      expect(lti.ltiLaunchStop({ platform: off, install: { ...approved, ...off } })).toBe(
        'platform_off'
      );
      expect(lti.ltiLaunchStop({ platform: on, install: { ...approved, ...off } })).toBe(
        'install_off'
      );
      expect(lti.ltiLaunchStop({ platform: on, install: { ...on, approved_at: null } })).toBe(
        'install_not_approved'
      );
    });

    it.each([
      ['issuer', (host: string) => ({ issuer: `https://${host}/v2` })],
      ['auth URL', (host: string) => ({ auth_url: `https://${host}/auth2` })],
    ] as const)('an edit of the %s ends the platform’s launch sessions', async (label, edit) => {
      const p = await platformWithSession(label === 'issuer' ? 'iss' : 'authurl');
      try {
        const before = (await db.user.findUniqueOrThrow({ where: { id: ids.ownerB } }))
          .session_epoch;
        const result = await lti.updatePlatform(p.platform.id, { ...p.input, ...edit(p.host) });
        expect(result).toMatchObject({ endedSessionUsers: 1 });
        expect(await db.session.count({ where: { token: p.token } })).toBe(0);
        expect((await db.user.findUniqueOrThrow({ where: { id: ids.ownerB } })).session_epoch).toBe(
          before + 1
        );
      } finally {
        await p.drop();
      }
    });

    it('a multi_tenant edit before any proven install clears approval and ends launch sessions', async () => {
      const p = await platformWithSession('tenancy');
      try {
        await db.ltiInstall.update({ where: { id: p.install.id }, data: { proven_at: null } });
        const result = await lti.updatePlatform(p.platform.id, { ...p.input, multi_tenant: true });
        expect(result).toMatchObject({
          endedSessionUsers: 1,
          unapprovedCount: 1,
        });
        expect(await db.session.count({ where: { token: p.token } })).toBe(0);
        expect(
          (await db.ltiInstall.findUniqueOrThrow({ where: { id: p.install.id } })).approved_at
        ).toBeNull();
      } finally {
        await p.drop();
      }
    });

    it('decides from the platform as it stands under the lock, not as read before the probe', async () => {
      const p = await platformWithSession('relock');
      try {
        // An edit lands while this one probes the keys URL: it moves the keys
        // URL elsewhere. This edit puts back the one it first read, so it ends
        // the sessions opened under the other.
        const result = await lti.updatePlatform(
          p.platform.id,
          { ...p.input, name: `relocked ${suite}` },
          {
            probeKeys: async () => {
              await db.ltiPlatform.update({
                where: { id: p.platform.id },
                data: { keys_url: `https://${p.host}/elsewhere` },
              });
            },
          }
        );
        expect(result).toMatchObject({ endedSessionUsers: 1, unapprovedCount: 1 });
        expect(await db.session.count({ where: { token: p.token } })).toBe(0);
        // An install proven while the edit probes freezes the kind it changes.
        const pending = await db.ltiInstall.create({
          data: {
            platform_id: p.platform.id,
            client_id: 'relock-pending',
            deployment_id: 'dep',
            registered_by: ids.ownerA,
          },
        });
        await db.ltiInstall.deleteMany({
          where: { platform_id: p.platform.id, id: { not: pending.id } },
        });
        await expect(
          lti.updatePlatform(
            p.platform.id,
            { ...p.input, kind: 'canvas' },
            {
              probeKeys: async () => {
                await db.ltiInstall.update({
                  where: { id: pending.id },
                  data: { proven_at: new Date() },
                });
              },
            }
          )
        ).rejects.toMatchObject({ code: 'kind_frozen' });
        expect(
          (await db.ltiPlatform.findUniqueOrThrow({ where: { id: p.platform.id } })).kind
        ).toBe('coursera');
      } finally {
        await p.drop();
      }
    });

    it('moves many installs in one edit and names a bounded number of them', async () => {
      const many = await lti.createPlatform(
        platformInput({ name: `Many ${suite}`, issuer: `https://many-${suite}.coursera.org` })
      );
      const count = lti.PLATFORM_EDIT_AUDIT_IDS + 2;
      await db.ltiInstall.createMany({
        data: Array.from({ length: count }, (_, i) => ({
          platform_id: many.id,
          client_id: `many-${i}`,
          deployment_id: 'dep',
          registered_by: ids.ownerA,
          proven_at: new Date(),
          approved_at: new Date(),
          api_origin: `https://${suite}.lms.coursera.org`,
          token_url: platformInput().token_url,
        })),
      });
      try {
        const result = await lti.updatePlatform(
          many.id,
          platformInput({
            name: `Many ${suite}`,
            issuer: `https://many-${suite}.coursera.org`,
            token_url: `https://${suite}.lms.coursera.org/token-many`,
          })
        );
        expect(result).toMatchObject({ movedCount: count, unapprovedCount: count });
        expect(result.movedInstalls).toHaveLength(lti.PLATFORM_EDIT_AUDIT_IDS);
        expect(result.unapprovedInstalls).toHaveLength(lti.PLATFORM_EDIT_AUDIT_IDS);
        expect(
          await db.ltiInstall.count({
            where: {
              platform_id: many.id,
              token_url: `https://${suite}.lms.coursera.org/token-many`,
              approved_at: null,
            },
          })
        ).toBe(count);
      } finally {
        await db.ltiInstall.deleteMany({ where: { platform_id: many.id } });
        await db.ltiPlatform.delete({ where: { id: many.id } });
      }
    });

    it('approval refuses an install or platform that is switched off', async () => {
      const proven = await db.ltiInstall.findFirstOrThrow({
        where: { platform_id: ids.platform, proven_at: { not: null } },
      });
      await lti.setInstallDisabled(proven.id, true);
      await expect(lti.approveInstall(proven.id, ids.admin)).rejects.toMatchObject({
        code: 'install_disabled',
      });
      await lti.setInstallDisabled(proven.id, false);
      await lti.setPlatformDisabled(ids.platform, true);
      await expect(lti.approveInstall(proven.id, ids.admin)).rejects.toMatchObject({
        code: 'platform_disabled',
      });
      await lti.setPlatformDisabled(ids.platform, false);
      expect(
        (await db.ltiInstall.findUniqueOrThrow({ where: { id: proven.id } })).approved_at
      ).toBeNull();
    });

    it('an owner withdraws only their own install, only before its proof launch, with their row', async () => {
      const mine = await register(ids.ownerB, 'withdraw-me');
      const actor = { userId: ids.ownerB, role: 'OWNER' as const, tool: 'test:withdraw' };
      // Owner A cannot withdraw B's.
      await expect(
        lti.withdrawInstall({
          installId: mine.install.id,
          userId: ids.ownerA,
          classroomId: ids.classX,
          actor: null,
        })
      ).rejects.toMatchObject({ code: 'not_found' });
      // A proven one is not withdrawn.
      const proven = await db.ltiInstall.findFirstOrThrow({
        where: { platform_id: ids.platform, proven_at: { not: null } },
      });
      await expect(
        lti.withdrawInstall({
          installId: proven.id,
          userId: proven.registered_by!,
          classroomId: ids.classX,
          actor: null,
        })
      ).rejects.toMatchObject({ code: 'install_proven' });
      expect(await db.ltiInstall.findUnique({ where: { id: proven.id } })).not.toBeNull();
      // One a platform admin switched off stays, with its switch-off, and no row.
      await lti.setInstallDisabled(mine.install.id, true);
      await expect(
        lti.withdrawInstall({
          installId: mine.install.id,
          userId: ids.ownerB,
          classroomId: ids.classY,
          actor,
        })
      ).rejects.toMatchObject({ code: 'install_disabled' });
      expect(
        (await db.ltiInstall.findUniqueOrThrow({ where: { id: mine.install.id } })).disabled_at
      ).not.toBeNull();
      expect(await db.auditLog.count({ where: { resource_id: mine.install.id } })).toBe(0);
      await lti.setInstallDisabled(mine.install.id, false);

      const result = await lti.withdrawInstall({
        installId: mine.install.id,
        userId: ids.ownerB,
        classroomId: ids.classY,
        actor,
      });
      expect(result).toMatchObject({ withdrawn: true, audit: { written: 1 } });
      expect(await db.ltiInstall.findUnique({ where: { id: mine.install.id } })).toBeNull();
      const rows = await db.auditLog.findMany({
        where: { resource_id: mine.install.id, classroom_id: ids.classY },
      });
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        user_id: ids.ownerB,
        action: 'DELETE',
        resource_type: 'LTI_CONNECTION',
      });
      expect(rows[0].data).toMatchObject({ tool: 'test:withdraw', kind: 'install' });
      await expect(
        lti.withdrawInstall({
          installId: mine.install.id,
          userId: ids.ownerB,
          classroomId: ids.classY,
          actor,
        })
      ).rejects.toMatchObject({ code: 'not_found' });
      await db.auditLog.deleteMany({ where: { resource_id: mine.install.id } });
    });

    it('an owner sees only their own installs (A vs B)', async () => {
      const seenByB = await lti.connectionsForOwner({
        userId: ids.ownerB,
        classroomId: ids.classY,
      });
      expect(seenByB.installs.length).toBeGreaterThan(0);
      const bRows = await db.ltiInstall.findMany({ where: { registered_by: ids.ownerB } });
      expect(seenByB.installs.map(i => i.id).sort()).toEqual(bRows.map(r => r.id).sort());
      expect(JSON.stringify(seenByB)).not.toMatch(/request_ip|proof_launch|bind_launch/);
    });
  });

  describe('a Canvas install’s registered address', () => {
    let canvasId = '';
    beforeAll(async () => {
      canvasId = (
        await lti.createPlatform(
          platformInput({
            name: `Hosted Canvas ${suite}`,
            issuer: `https://hosted-${suite}.example.com`,
            multi_tenant: true,
            api_origin: `https://*.hosted-${suite}.example.com`,
            kind: 'canvas',
          })
        )
      ).id;
    });
    afterAll(async () => {
      await db.ltiInstall.deleteMany({ where: { platform_id: canvasId } });
      await db.ltiPlatform.deleteMany({ where: { id: canvasId } });
    });

    const registerCanvas = (canvasHost: string | null | undefined, clientId = 'c-host') =>
      lti.registerInstall(
        {
          platformId: canvasId,
          clientId,
          deploymentId: 'd-host',
          canvasHost,
          userId: ids.ownerB,
          ip: null,
        },
        { actor: null, classroomId: ids.classX }
      );

    it.each([
      ['canvas.school.edu', 'canvas.school.edu'],
      ['  Canvas.School.EDU  ', 'canvas.school.edu'],
      ['https://canvas.school.edu', 'canvas.school.edu'],
      ['https://canvas.school.edu/', 'canvas.school.edu'],
      ['school.instructure.com', 'school.instructure.com'],
    ])('normalises %j to %j', (typed, host) => {
      expect(lti.normalizeCanvasHost(typed)).toBe(host);
    });

    it.each([
      'http://canvas.school.edu',
      'https://canvas.school.edu/courses/1',
      'canvas.school.edu/courses',
      'canvas.school.edu:8443',
      'https://canvas.school.edu?x=1',
      'user@canvas.school.edu',
      'canvas',
      'localhost',
      '10.0.0.1',
      'canvas.school.123',
      'canvas school.edu',
      '-canvas.school.edu',
      `${'a'.repeat(250)}.edu`,
      '*.instructure.com',
    ])('refuses %j', typed => {
      expect(lti.normalizeCanvasHost(typed)).toBeNull();
    });

    it('needs a valid address for a Canvas platform, and none for another kind', async () => {
      await expect(registerCanvas(undefined)).rejects.toMatchObject({
        code: 'canvas_host_required',
      });
      await expect(registerCanvas('   ')).rejects.toMatchObject({ code: 'canvas_host_required' });
      await expect(registerCanvas('canvas.school.edu/courses/1')).rejects.toMatchObject({
        code: 'canvas_host_invalid',
      });
      await expect(
        lti.registerInstall(
          {
            platformId: ids.platform,
            clientId: 'not-canvas',
            deploymentId: 'd',
            canvasHost: 'canvas.school.edu',
            userId: ids.ownerB,
            ip: null,
          },
          { actor: null, classroomId: ids.classX }
        )
      ).rejects.toMatchObject({ code: 'canvas_host_not_canvas' });
      expect(await db.ltiInstall.count({ where: { platform_id: canvasId } })).toBe(0);
    });

    it('stores the normalised address, records only that one was given, and never changes it in place', async () => {
      const actor = { userId: ids.ownerB, role: 'OWNER' as const, tool: 'test:register' };
      const made = await lti.registerInstall(
        {
          platformId: canvasId,
          clientId: 'c-host',
          deploymentId: 'd-host',
          canvasHost: 'HTTPS://Canvas.School.edu/',
          userId: ids.ownerB,
          ip: null,
        },
        { actor, classroomId: ids.classX }
      );
      expect(made).toMatchObject({ created: true, audit: { written: 1 } });
      expect(made.install.canvas_host).toBe('canvas.school.edu');
      const rows = await db.auditLog.findMany({
        where: { resource_id: made.install.id, action: 'CREATE' },
      });
      expect(rows).toHaveLength(1);
      expect(rows[0].data).toMatchObject({ tool: 'test:register', canvas_host_set: true });
      expect(JSON.stringify(rows[0].data)).not.toContain('school');
      // The same registration again answers the same row; another address is refused.
      expect(await registerCanvas('canvas.school.edu')).toMatchObject({ created: false });
      await expect(registerCanvas('other.school.edu')).rejects.toMatchObject({
        code: 'canvas_host_differs',
      });
      const still = await db.ltiInstall.findUniqueOrThrow({ where: { id: made.install.id } });
      expect(still.canvas_host).toBe('canvas.school.edu');
    });

    // MUTATION: drop the address check on the racing path → the loser gets the winner's row.
    it('refuses another address on the racing path too', async () => {
      const racer = await db.user.create({
        data: { name: 'racer', email: `racer-${suite}@example.test` },
      });
      const register = (canvasHost: string, registry: typeof db = db) =>
        lti.registerInstall(
          {
            platformId: canvasId,
            clientId: 'c-race',
            deploymentId: 'd-race',
            canvasHost,
            userId: racer.id,
            ip: null,
          },
          { actor: null, classroomId: ids.classX },
          registry
        );
      try {
        const won = await register('canvas.race.edu');
        // The loser read no row of its own, then lost the insert to the winner.
        let hidden = false;
        const installs = new Proxy(db.ltiInstall, {
          get(target, prop) {
            const value = Reflect.get(target, prop);
            if (prop !== 'findFirst') {
              return typeof value === 'function' ? value.bind(target) : value;
            }
            return async (args: { where?: { registered_by?: string } }) => {
              if (!hidden && args?.where?.registered_by) {
                hidden = true;
                return null;
              }
              return target.findFirst(args as never);
            };
          },
        });
        const raced = new Proxy(db, {
          get: (target, prop) => (prop === 'ltiInstall' ? installs : Reflect.get(target, prop)),
        });
        await expect(register('other.race.edu', raced as typeof db)).rejects.toMatchObject({
          code: 'canvas_host_differs',
        });
        expect(hidden).toBe(true);
        expect(
          (await db.ltiInstall.findUniqueOrThrow({ where: { id: won.install.id } })).canvas_host
        ).toBe('canvas.race.edu');
      } finally {
        await db.ltiInstall.deleteMany({ where: { registered_by: racer.id } });
        await db.user.delete({ where: { id: racer.id } });
      }
    });

    it.each([
      ['registered with no address', { canvas_host: null }, 'canvas_host_unset'],
      [
        'turned off by a platform admin',
        { canvas_host: 'old.school.edu', disabled_at: new Date() },
        'canvas_host_turned_off',
      ],
      [
        'turned off, with no address',
        { canvas_host: null, disabled_at: new Date() },
        'canvas_host_turned_off',
      ],
    ])('gives the owner a step they can take for an install %s', async (_label, row, code) => {
      const clientId = `c-step-${code}-${row.canvas_host ?? 'none'}`;
      await db.ltiInstall.create({
        data: {
          platform_id: canvasId,
          client_id: clientId,
          deployment_id: 'd-host',
          registered_by: ids.ownerB,
          ...row,
        },
      });
      await expect(registerCanvas('canvas.school.edu', clientId)).rejects.toMatchObject({ code });
    });

    it('uses the registered address for the API origin on a Canvas platform only', () => {
      const pattern = 'https://*.instructure.com';
      const install = { canvas_host: 'canvas.school.edu' };
      expect(
        lti.provenApiOrigin(
          { api_origin: pattern, kind: 'canvas' },
          install,
          'school.instructure.com'
        )
      ).toBe('https://canvas.school.edu');
      expect(
        lti.provenApiOrigin(
          { api_origin: pattern, kind: 'coursera' },
          install,
          'school.instructure.com'
        )
      ).toBe('https://school.instructure.com');
      expect(
        lti.provenApiOrigin({ api_origin: pattern, kind: 'coursera' }, install, null)
      ).toBeNull();
    });

    it('marks, for its owner, a Canvas install waiting for its first launch with no address', async () => {
      const row = (client_id: string, extra: Record<string, unknown>) =>
        db.ltiInstall.create({
          data: {
            platform_id: canvasId,
            client_id,
            deployment_id: 'd-mark',
            registered_by: ids.ownerA,
            ...extra,
          },
        });
      const none = await row('c-mark-none', { canvas_host: null });
      const typed = await row('c-mark-typed', { canvas_host: 'canvas.mark.edu' });
      const off = await row('c-mark-off', { canvas_host: null, disabled_at: new Date() });
      const view = await lti.connectionsForOwner({ userId: ids.ownerA, classroomId: ids.classX });
      const flag = (id: string) => view.installs.find(i => i.id === id)?.needs_canvas_host;
      expect(flag(none.id)).toBe(true);
      expect(flag(typed.id)).toBe(false);
      expect(flag(off.id)).toBe(false);
      // Rows of other platform kinds are never marked.
      expect(
        view.installs.filter(i => i.platform.kind !== 'canvas').every(i => !i.needs_canvas_host)
      ).toBe(true);
    });

    it('keeps a proven install on its registered address as its API origin across a platform edit', async () => {
      const proven = await db.ltiInstall.create({
        data: {
          platform_id: canvasId,
          client_id: 'c-vanity',
          deployment_id: 'd-vanity',
          registered_by: ids.ownerA,
          canvas_host: 'canvas.vanity.edu',
          proven_at: new Date(),
          tenant: 'canvas.vanity.edu',
          api_origin: 'https://canvas.vanity.edu',
          proof_launch: { host: 'canvas.vanity.edu' },
        },
      });
      await lti.updatePlatform(
        canvasId,
        platformInput({
          name: `Hosted Canvas ${suite}`,
          issuer: `https://hosted-${suite}.example.com`,
          multi_tenant: true,
          api_origin: `https://*.hosted-${suite}.example.com`,
          kind: 'canvas',
          token_url: `https://hosted-${suite}.example.com/t2`,
        })
      );
      expect(await db.ltiInstall.findUniqueOrThrow({ where: { id: proven.id } })).toMatchObject({
        api_origin: 'https://canvas.vanity.edu',
        token_url: `https://hosted-${suite}.example.com/t2`,
      });
    });
  });

  describe('course links', () => {
    let install: string;
    const link = (
      classroom_id: string,
      course_key: string,
      mode: 'lms_only' | 'classmoji' = 'lms_only'
    ) =>
      db.ltiCourseLink.create({
        data: {
          install_id: install,
          platform_id: ids.platform,
          course_key,
          classroom_id,
          bound_by: ids.ownerA,
          learner_accounts: mode,
        },
      });

    beforeAll(async () => {
      const row = await db.ltiInstall.findFirstOrThrow({
        where: { platform_id: ids.platform, proven_at: { not: null } },
      });
      await db.ltiInstall.update({ where: { id: row.id }, data: { approved_at: null } });
      install = row.id;
    });

    /** Runs `hold` in a transaction kept open until the returned release is called. */
    const heldOpen = (
      hold: (tx: Parameters<Parameters<typeof db.$transaction>[0]>[0]) => Promise<unknown>
    ) => {
      let release!: () => void;
      const released = new Promise<void>(resolve => (release = resolve));
      let ready!: () => void;
      const held = new Promise<void>(resolve => (ready = resolve));
      const done = db.$transaction(
        async tx => {
          await hold(tx);
          ready();
          await released;
        },
        { timeout: 20_000 }
      );
      return { held, release, done };
    };
    const settledLater = async <T>(work: Promise<T>) => {
      const outcome = work.then(
        value => ({ value }),
        (error: { code?: string }) => ({ code: error.code })
      );
      // Still waiting on the held rows after a moment.
      const early = await Promise.race([
        outcome,
        new Promise(resolve => setTimeout(() => resolve('waiting'), 300)),
      ]);
      return { early, outcome };
    };

    // MUTATION: check the install and its platform outside the approval's
    // transaction → the approval goes through under the switched-off platform.
    it('an approval waits for a platform edit in flight and reads it', async () => {
      const spare = await db.ltiInstall.create({
        data: {
          platform_id: ids.platform,
          client_id: `race-${suite}`,
          deployment_id: `race-${suite}`,
          registered_by: ids.ownerB,
          proven_at: new Date(),
        },
      });
      try {
        const edit = heldOpen(async tx => {
          await tx.$queryRaw`SELECT id FROM lti_platforms WHERE id = ${ids.platform} FOR UPDATE`;
          await tx.ltiPlatform.update({
            where: { id: ids.platform },
            data: { disabled_at: new Date() },
          });
        });
        await edit.held;
        const { early, outcome } = await settledLater(lti.approveInstall(spare.id, ids.admin));
        expect(early).toBe('waiting');
        edit.release();
        await edit.done;
        expect(await outcome).toEqual({ code: 'platform_disabled' });
        expect(
          (await db.ltiInstall.findUniqueOrThrow({ where: { id: spare.id } })).approved_at
        ).toBeNull();
      } finally {
        await db.ltiPlatform.update({ where: { id: ids.platform }, data: { disabled_at: null } });
        await db.ltiInstall.delete({ where: { id: spare.id } });
      }
    });

    // MUTATION: check approved_at outside the reject's transaction → an
    // approval committing meanwhile is deleted as a pending link.
    it('a reject waits for an approval in flight and refuses the approved link', async () => {
      const l = await link(ids.classY, 'course-race');
      try {
        const approval = heldOpen(async tx => {
          await tx.$queryRaw`SELECT id FROM lti_course_links WHERE id = ${l.id} FOR UPDATE`;
          await tx.ltiCourseLink.update({
            where: { id: l.id },
            data: { approved_at: new Date() },
          });
        });
        await approval.held;
        const { early, outcome } = await settledLater(lti.rejectCourseLink(l.id));
        expect(early).toBe('waiting');
        approval.release();
        await approval.done;
        expect(await outcome).toEqual({ code: 'already_approved' });
        expect(await db.ltiCourseLink.count({ where: { id: l.id } })).toBe(1);
      } finally {
        await db.ltiCourseLink.deleteMany({ where: { id: l.id } });
      }
    });

    it('refuses approval while the install is not approved', async () => {
      const l = await link(ids.classX, 'course-0');
      await expect(lti.approveCourseLink(l.id, ids.admin)).rejects.toMatchObject({
        code: 'install_not_approved',
      });
      await db.ltiCourseLink.delete({ where: { id: l.id } });
      await lti.approveInstall(install, ids.admin);
    });

    it('refuses approval while the link, install or platform is off, or with the classroom not open', async () => {
      const l = await link(ids.classY, 'course-refusals');
      const refusal = () =>
        lti.approveCourseLink(l.id, ids.admin).then(
          () => 'approved',
          (e: { code: string }) => e.code
        );
      try {
        await lti.setCourseLinkDisabled(l.id, true);
        expect(await refusal()).toBe('link_disabled');
        await lti.setCourseLinkDisabled(l.id, false);

        await lti.setInstallDisabled(install, true);
        expect(await refusal()).toBe('install_disabled');
        await lti.setInstallDisabled(install, false);

        await lti.setPlatformDisabled(ids.platform, true);
        expect(await refusal()).toBe('platform_disabled');
        await lti.setPlatformDisabled(ids.platform, false);

        for (const state of [
          { status: 'LOCKED' as const },
          { is_archived: true },
          { is_example: true },
        ]) {
          await db.classroom.update({ where: { id: ids.classY }, data: state });
          expect(await refusal()).toBe('classroom_not_open');
          await db.classroom.update({
            where: { id: ids.classY },
            data: { status: 'ACTIVE', is_archived: false, is_example: false },
          });
        }
        expect(
          (await db.ltiCourseLink.findUniqueOrThrow({ where: { id: l.id } })).approved_at
        ).toBeNull();
        expect(
          (await db.classroom.findUniqueOrThrow({ where: { id: ids.classY } })).lti_learner_accounts
        ).toBeNull();
      } finally {
        await db.ltiCourseLink.delete({ where: { id: l.id } });
      }
    });

    it('refuses classmoji mode while accounts mode is not ready', async () => {
      const l = await link(ids.classY, 'course-cm', 'classmoji');
      await expect(lti.approveCourseLink(l.id, ids.admin)).rejects.toMatchObject({
        code: 'mode_not_ready',
      });
      await db.ltiCourseLink.delete({ where: { id: l.id } });
    });

    it('approves classmoji mode once it is ready: the classroom takes that mode', async () => {
      const before = await db.classroom.findUniqueOrThrow({ where: { id: ids.classY } });
      const platform = await db.ltiPlatform.findUniqueOrThrow({ where: { id: ids.platform } });
      const l = await link(ids.classY, 'course-cm-ready', 'classmoji');
      lti.setClassmojiAccountsReadyForTests(true);
      try {
        if (platform.kind !== 'canvas') {
          // Canvas platforms only.
          await expect(lti.approveCourseLink(l.id, ids.admin)).rejects.toMatchObject({
            code: 'mode_not_canvas',
          });
          await db.ltiPlatform.update({ where: { id: ids.platform }, data: { kind: 'canvas' } });
        }
        const result = await lti.approveCourseLink(l.id, ids.admin);
        expect(result).toMatchObject({ mode: 'classmoji' });
        const classroom = await db.classroom.findUniqueOrThrow({ where: { id: ids.classY } });
        expect(classroom.lti_learner_accounts).toBe('classmoji');
      } finally {
        lti.setClassmojiAccountsReadyForTests(null);
        // Put the platform and classroom back as the later tests expect them.
        await db.ltiPlatform.update({ where: { id: ids.platform }, data: { kind: platform.kind } });
        await db.ltiCourseLink.delete({ where: { id: l.id } });
        await db.classroom.update({
          where: { id: ids.classY },
          data: { lti_learner_accounts: before.lti_learner_accounts },
        });
      }
    });

    it('refuses while a pending sibling requests the other mode', async () => {
      const a = await link(ids.classY, 'course-s1', 'lms_only');
      const b = await link(ids.classY, 'course-s2', 'classmoji');
      await expect(lti.approveCourseLink(a.id, ids.admin)).rejects.toMatchObject({
        code: 'mode_conflict',
      });
      await db.ltiCourseLink.deleteMany({ where: { id: { in: [a.id, b.id] } } });
    });

    it('approves: sets the mode once, deletes the course’s other pending links, writes its row', async () => {
      const winner = await link(ids.classX, 'course-1');
      const beforeOther = lti.courseRequestsSeen([winner]);
      const other = await link(ids.classY, 'course-1');
      const seen = lti.courseRequestsSeen([winner, other]);
      // A request the admin did not see, or one bound again since: refused, nothing changed.
      for (const stale of [beforeOther, '']) {
        await expect(
          lti.approveCourseLink(winner.id, ids.admin, { seen: stale })
        ).rejects.toMatchObject({ code: 'requests_changed' });
      }
      const moved = await db.ltiCourseLink.update({
        where: { id: winner.id },
        data: { bind_launch: { name: 'Another launch' }, updated_at: new Date(Date.now() + 1000) },
      });
      await expect(lti.approveCourseLink(winner.id, ids.admin, { seen })).rejects.toMatchObject({
        code: 'requests_changed',
      });
      expect(await db.ltiCourseLink.count({ where: { id: { in: [winner.id, other.id] } } })).toBe(
        2
      );
      const result = await lti.approveCourseLink(winner.id, ids.admin, {
        seen: lti.courseRequestsSeen([moved, other]),
        audit: r => {
          expect(r.removedLinks).toEqual([{ id: other.id, classroom_id: ids.classY }]);
          return {
            ...audit('lti.course_link.approve'),
            data: { mode: r.mode, removed: r.removedPending },
          };
        },
      });
      expect(result).toMatchObject({ mode: 'lms_only', removedPending: 1 });
      const [row0] = await db.platformAuditLog.findMany({
        where: { actor_id: ids.admin, action: 'lti.course_link.approve' },
      });
      expect(row0.data).toMatchObject({ removed: 1 });
      expect(await db.ltiCourseLink.findUnique({ where: { id: other.id } })).toBeNull();
      const classroom = await db.classroom.findUniqueOrThrow({ where: { id: ids.classX } });
      expect(classroom.lti_learner_accounts).toBe('lms_only');
      const rows = await db.platformAuditLog.findMany({
        where: { actor_id: ids.admin, action: 'lti.course_link.approve' },
      });
      expect(rows).toHaveLength(1);
      // The approved course takes no second approved link.
      const late = await link(ids.classY, 'course-1');
      await expect(lti.approveCourseLink(late.id, ids.admin)).rejects.toMatchObject({
        code: 'course_bound',
      });
      await db.ltiCourseLink.delete({ where: { id: late.id } });
    });

    it('an owner of Y neither sees nor changes X’s links (X vs Y)', async () => {
      const x = await db.ltiCourseLink.findFirstOrThrow({ where: { classroom_id: ids.classX } });
      const seen = await lti.connectionsForOwner({ userId: ids.ownerB, classroomId: ids.classY });
      expect(seen.courseLinks.map(l => l.id)).not.toContain(x.id);
      expect(seen.permissions).toBe(lti.LTI_PERMISSIONS);
      await expect(
        lti.setCourseLinkEmbedded({
          linkId: x.id,
          classroomId: ids.classY,
          embedded: false,
          actor: null,
        })
      ).rejects.toMatchObject({ code: 'not_found', foreign: true });
      await expect(
        lti.unbindCourseLink({ linkId: x.id, classroomId: ids.classY, actor: null })
      ).rejects.toMatchObject({ code: 'not_found' });
      expect(await db.ltiCourseLink.findUnique({ where: { id: x.id } })).not.toBeNull();
    });

    it('embedded changes only when it differs; unbind deletes the link and ends its sessions', async () => {
      const x = await db.ltiCourseLink.findFirstOrThrow({ where: { classroom_id: ids.classX } });
      expect(
        await lti.setCourseLinkEmbedded({
          linkId: x.id,
          classroomId: ids.classX,
          embedded: true,
          actor: null,
        })
      ).toMatchObject({ changed: false });
      expect(
        await lti.setCourseLinkEmbedded({
          linkId: x.id,
          classroomId: ids.classX,
          embedded: false,
          actor: null,
        })
      ).toMatchObject({ changed: true });

      const learner = await db.user.create({
        data: { name: 'learner', email: `learner-${suite}@example.test` },
      });
      try {
        await db.session.create({
          data: {
            id: `s-${suite}`,
            token: `t-${suite}`,
            user_id: learner.id,
            expires_at: new Date(Date.now() + 3600_000),
            lti_course_link_id: x.id,
            lti_classroom_id: ids.classX,
          },
        });
        const result = await lti.unbindCourseLink({
          linkId: x.id,
          classroomId: ids.classX,
          actor: null,
        });
        expect(result).toMatchObject({ endedSessions: 1 });
        expect(await db.session.count({ where: { user_id: learner.id } })).toBe(0);
        expect((await db.user.findUniqueOrThrow({ where: { id: learner.id } })).session_epoch).toBe(
          1
        );
        expect(await db.ltiCourseLink.findUnique({ where: { id: x.id } })).toBeNull();
      } finally {
        await db.user.delete({ where: { id: learner.id } });
      }
    });

    it('switching a link, its install or its platform off ends their confined sessions only', async () => {
      const l = await link(ids.classX, 'course-off');
      const [learner, bystander] = await Promise.all(
        ['off-learner', 'off-bystander'].map(name =>
          db.user.create({ data: { name, email: `${name}-${suite}@example.test` } })
        )
      );
      let n = 0;
      const confined = () =>
        db.session.create({
          data: {
            id: `s-off-${suite}-${++n}`,
            token: `t-off-${suite}-${n}`,
            user_id: learner.id,
            expires_at: new Date(Date.now() + 3600_000),
            lti_course_link_id: l.id,
            lti_classroom_id: ids.classX,
          },
        });
      const epoch = async (id: string) =>
        (await db.user.findUniqueOrThrow({ where: { id } })).session_epoch;
      const live = (id: string) => db.session.count({ where: { user_id: id } });
      try {
        await db.session.create({
          data: {
            id: `s-off-${suite}-plain`,
            token: `t-off-${suite}-plain`,
            user_id: bystander.id,
            expires_at: new Date(Date.now() + 3600_000),
          },
        });

        await confined();
        await lti.setCourseLinkDisabled(l.id, true, { audit: audit('lti.course_link.disable') });
        expect([await live(learner.id), await epoch(learner.id)]).toEqual([0, 1]);
        await lti.setCourseLinkDisabled(l.id, false);

        await confined();
        await lti.setInstallDisabled(install, true, { audit: audit('lti.install.disable') });
        expect([await live(learner.id), await epoch(learner.id)]).toEqual([0, 2]);
        await confined();
        await lti.setInstallDisabled(install, false);
        expect([await live(learner.id), await epoch(learner.id)]).toEqual([1, 2]);

        await lti.setPlatformDisabled(ids.platform, true, { audit: audit('lti.platform.disable') });
        expect([await live(learner.id), await epoch(learner.id)]).toEqual([0, 3]);
        await lti.setPlatformDisabled(ids.platform, false);

        expect([await live(bystander.id), await epoch(bystander.id)]).toEqual([1, 0]);
        for (const action of [
          'lti.course_link.disable',
          'lti.install.disable',
          'lti.platform.disable',
        ]) {
          expect(await db.platformAuditLog.count({ where: { action, actor_id: ids.admin } })).toBe(
            1
          );
        }
      } finally {
        await db.user.deleteMany({ where: { id: { in: [learner.id, bystander.id] } } });
        await db.ltiCourseLink.delete({ where: { id: l.id } });
      }
    });

    it('endLaunchSessions ends what its scope names and nothing else', async () => {
      const { endLaunchSessions } = await import('../sessionEpoch.ts');
      const lx = await link(ids.classX, 'scope-x');
      const ly = await link(ids.classY, 'scope-y');
      const [mine, theirs] = await Promise.all(
        ['scope-mine', 'scope-theirs'].map(name =>
          db.user.create({ data: { name, email: `${name}-${suite}@example.test` } })
        )
      );
      const session = (
        key: string,
        userId: string,
        l: { id: string; classroom_id: string } | null
      ) =>
        db.session.create({
          data: {
            id: `s-scope-${suite}-${key}`,
            token: `t-scope-${suite}-${key}`,
            user_id: userId,
            expires_at: new Date(Date.now() + 3600_000),
            lti_course_link_id: l?.id ?? null,
            lti_classroom_id: l?.classroom_id ?? null,
          },
        });
      const left = async () =>
        (
          await db.session.findMany({
            where: { user_id: { in: [mine.id, theirs.id] } },
            select: { id: true },
            orderBy: { id: 'asc' },
          })
        ).map(row => row.id.replace(`s-scope-${suite}-`, ''));
      try {
        await session('mine-x', mine.id, lx);
        await session('mine-x2', mine.id, lx);
        await session('mine-y', mine.id, ly);
        await session('theirs-x', theirs.id, lx);
        await session('mine-plain', mine.id, null);

        // One user in one classroom: not their other class, not another user there.
        // It counts the sessions it ended and the users it bumped.
        expect(await endLaunchSessions({ classroomId: ids.classX, userId: mine.id })).toEqual([
          { sessions: 2, users: 1 },
        ]);
        expect(await left()).toEqual(['mine-plain', 'mine-y', 'theirs-x']);
        // One session, by id or by token.
        const one = [{ sessions: 1, users: 1 }];
        expect(await endLaunchSessions({ sessionId: `s-scope-${suite}-theirs-x` })).toEqual(one);
        expect(await endLaunchSessions({ token: `t-scope-${suite}-mine-y` })).toEqual(one);
        expect(await left()).toEqual(['mine-plain']);
        // A session that is not a launch session is left alone, by id or token.
        const none = [{ sessions: 0, users: 0 }];
        expect(await endLaunchSessions({ sessionId: `s-scope-${suite}-mine-plain` })).toEqual(none);
        expect(await endLaunchSessions({ token: `t-scope-${suite}-mine-plain` })).toEqual(none);
        expect(await left()).toEqual(['mine-plain']);
        expect((await db.user.findUniqueOrThrow({ where: { id: mine.id } })).session_epoch).toBe(2);
        expect((await db.user.findUniqueOrThrow({ where: { id: theirs.id } })).session_epoch).toBe(
          1
        );
      } finally {
        await db.user.deleteMany({ where: { id: { in: [mine.id, theirs.id] } } });
        await db.ltiCourseLink.deleteMany({ where: { id: { in: [lx.id, ly.id] } } });
      }
    });

    it('deletes an install only without course links, with its row; never cascades', async () => {
      const l = await link(ids.classX, 'course-del');
      await expect(
        lti.deleteInstall(install, { audit: audit('lti.install.delete') })
      ).rejects.toMatchObject({ code: 'install_has_links' });
      expect(await db.ltiInstall.findUnique({ where: { id: install } })).not.toBeNull();
      expect(await db.ltiCourseLink.findUnique({ where: { id: l.id } })).not.toBeNull();
      await db.ltiCourseLink.delete({ where: { id: l.id } });

      const spare = await db.ltiInstall.create({
        data: {
          platform_id: ids.platform,
          client_id: 'client-del',
          deployment_id: 'dep-del',
          registered_by: ids.ownerA,
        },
      });
      await lti.deleteInstall(spare.id, {
        audit: { ...audit('lti.install.delete'), target_id: spare.id },
      });
      expect(await db.ltiInstall.findUnique({ where: { id: spare.id } })).toBeNull();
      const rows = await db.platformAuditLog.findMany({
        where: { action: 'lti.install.delete', target_id: spare.id },
      });
      expect(rows).toHaveLength(1);
      await expect(lti.deleteInstall(spare.id)).rejects.toMatchObject({ code: 'not_found' });
    });
  });

  describe('the owner’s gate', () => {
    const open = { status: 'ACTIVE', is_archived: false, is_example: false };
    const accepted = { has_accepted_invite: true };
    it('is for platform admins only while the flag is on', () => {
      expect(lti.ltiSetupRefusal(ids.admin, open, accepted)).toBeNull();
      expect(lti.ltiSetupRefusal(ids.ownerA, open, accepted)).toBe('not_available');
    });
    it('is for an accepted owner only', () => {
      expect(lti.ltiSetupRefusal(ids.admin, open, { has_accepted_invite: false })).toBe(
        'not_accepted'
      );
      expect(lti.ltiSetupRefusal(ids.admin, open, null)).toBe('not_accepted');
    });
    it.each([
      [{ ...open, status: 'LOCKED' }],
      [{ ...open, is_archived: true }],
      [{ ...open, is_example: true }],
    ])('refuses a classroom that is not open: %o', classroom => {
      expect(lti.ltiSetupRefusal(ids.admin, classroom, accepted)).toBe('classroom_not_open');
    });
  });

  describe('rate counters', () => {
    it('a hit over the limit is not counted, so a released hit leaves room for the next', async () => {
      const launch = await import('../ltiLaunch.service.ts');
      const key = `counter-${Date.now()}-${Math.random()}`;
      // One window throughout: the middle of the current minute.
      const minute = Date.now() - (Date.now() % 60_000);
      const now = vi.spyOn(Date, 'now').mockReturnValue(minute + 30_000);
      // course_sync_request allows one a minute: A is let through, B is over.
      const a = await launch.countHit('course_sync_request', key);
      const b = await launch.countHit('course_sync_request', key);
      expect([a.within, b.within]).toEqual([true, false]);
      const stored = await db.ltiCounter.findFirst({
        where: { kind: 'course_sync_request', key },
        select: { count: true },
      });
      expect(stored?.count).toBe(1);
      // A's start failed: its hit is taken back, and the next request goes through.
      await launch.releaseLimit('course_sync_request', key, a.windowStart);
      const c = await launch.countHit('course_sync_request', key);
      expect(c.within).toBe(true);
      now.mockRestore();
      await db.ltiCounter.deleteMany({ where: { kind: 'course_sync_request', key } });
    });
  });
});
