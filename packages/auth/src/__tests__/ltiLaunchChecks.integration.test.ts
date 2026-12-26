/**
 * The login and launch steps (`/lti/login`, `/lti/launch`) on a real
 * database, against fake platforms: each check of the launch step failing on
 * its own (none stores a ticket), the fixed `redirect_uri`, the rate limits,
 * expired nonces and LTI rows deleted on insert, and no LMS email stored
 * outside a ticket or a screen state.
 *
 * Runs only against a local database that is not the shared dev one:
 *   DATABASE_URL=postgresql://…@localhost:5432/<scratch> npx vitest run src/__tests__/ltiLaunchChecks.integration.test.ts
 */

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { generateKeyPair } from 'jose';
import { LTI_STEP_PATHS } from '../lti/paths.ts';
import {
  Jar,
  LTI,
  makeHarness,
  ROLE,
  RUN,
  TEST_USER,
  WEBAPP,
  type FakeInstall,
  type FakePlatform,
} from './ltiHarness.ts';

const keysByUrl = vi.hoisted(() => new Map<string, unknown>());
vi.mock('@classmoji/services/lti-fetch', async importOriginal => ({
  ...(await importOriginal<typeof import('@classmoji/services/lti-fetch')>()),
  ltiFetchJson: vi.fn(async (url: string) => {
    const keys = keysByUrl.get(url);
    if (!keys) throw new Error('unreachable');
    return keys;
  }),
}));

describe.skipIf(!RUN)('LTI login and launch checks (real database)', async () => {
  const h = makeHarness(keysByUrl);
  const { db, launch: ltiLaunch, handlers, server } = await h.m();
  const { lti } = await import('../lti/plugin.ts');

  let owner: { id: string };
  let platform: FakePlatform;
  let install: FakeInstall;
  let classroom: { id: string; slug: string };

  beforeAll(async () => {
    owner = await h.createUser('Checks owner');
    classroom = await h.createClassroom(owner.id);
    platform = await h.createPlatform();
    install = await h.createInstall(platform, { registeredBy: owner.id });
    await h.createLink(install, classroom.id, { courseKey: 'course-1', boundBy: owner.id });
  });

  afterAll(() => h.cleanup());

  const leadsToContinue = (response: Response) =>
    (response.headers.get('location') ?? '').startsWith('/api/auth/lti/continue');
  const noticeOf = (response: Response) => response.headers.get('location');
  const ticketCookieSet = (response: Response) =>
    response.headers
      .getSetCookie()
      .some(c => c.startsWith('classmoji.lti_ticket.') && !/max-age=0/i.test(c));

  describe('the login step', () => {
    it('always names the fixed launch URL as redirect_uri, whatever the request names', async () => {
      const jar = new Jar();
      const { location } = await h.login(jar, install, {
        redirect_uri: 'https://evil.example/steal',
        target_link_uri: 'https://evil.example/steal',
      });
      expect(location!.searchParams.getAll('redirect_uri')).toEqual([`${WEBAPP}/lti/launch`]);
      expect(location!.searchParams.get('response_mode')).toBe('form_post');
      expect(location!.searchParams.get('prompt')).toBe('none');
      expect(location!.searchParams.get('scope')).toBe('openid');
      expect(location!.searchParams.get('client_id')).toBe(install.clientId);
    });

    it('keeps at most five login states, the oldest expired first', async () => {
      const jar = new Jar();
      for (let i = 0; i < 7; i++) await h.login(jar, install);
      const states = jar
        .header()
        .split('; ')
        .filter(c => c.startsWith('classmoji.lti_state.'));
      expect(states).toHaveLength(5);
    });

    it('refuses an unknown issuer or client, a switched-off platform or install, a missing hint', async () => {
      const unknownIss = await handlers.handleLtiLogin(
        new Request(
          `${WEBAPP}/lti/login?iss=${encodeURIComponent('https://nobody.example')}&login_hint=h&client_id=c`
        )
      );
      expect(noticeOf(unknownIss)).toBe('/lti/notice?reason=not_set_up');
      const { response: unknownClient } = await h.login(new Jar(), {
        ...install,
        clientId: 'no-such-client',
      });
      expect(noticeOf(unknownClient)).toBe('/lti/notice?reason=not_set_up');
      const noHint = await handlers.handleLtiLogin(
        new Request(
          `${WEBAPP}/lti/login?iss=${encodeURIComponent(platform.issuer)}&client_id=${install.clientId}`
        )
      );
      expect(noticeOf(noHint)).toBe('/lti/notice?reason=refused');

      const off = await h.createPlatform();
      const offInstall = await h.createInstall(off, { registeredBy: owner.id });
      await db.ltiInstall.update({
        where: { id: offInstall.id },
        data: { disabled_at: new Date() },
      });
      expect(noticeOf((await h.login(new Jar(), offInstall)).response)).toBe(
        '/lti/notice?reason=not_set_up'
      );
      await db.ltiInstall.update({ where: { id: offInstall.id }, data: { disabled_at: null } });
      await db.ltiPlatform.update({ where: { id: off.id }, data: { disabled_at: new Date() } });
      expect(noticeOf((await h.login(new Jar(), offInstall)).response)).toBe(
        '/lti/notice?reason=not_set_up'
      );
    });
  });

  describe('the login step: the page that initiates it', () => {
    const SCHOOL = 'https://school-a.instructure.com';
    let canvas: FakePlatform;
    let canvasInstall: FakeInstall;
    let coursera: FakeInstall;

    beforeAll(async () => {
      canvas = await h.createPlatform({
        kind: 'canvas',
        multiTenant: true,
        apiOrigin: 'https://*.instructure.com',
      });
      canvasInstall = await h.createInstall(canvas, {
        registeredBy: owner.id,
        tenant: 'school-a.instructure.com',
      });
      coursera = await h.createInstall(await h.createPlatform({ kind: 'coursera' }), {
        registeredBy: owner.id,
      });
    });

    /** A login initiation as a browser sends it: a GET link, or a form POST with its `Origin`. */
    function initiate(
      target: FakeInstall,
      how: { method: 'GET' } | { method: 'POST'; origin?: string | null }
    ) {
      const params = new URLSearchParams({
        iss: target.platform.issuer,
        login_hint: 'the-hint',
        lti_message_hint: 'the-message-hint',
        client_id: target.clientId,
      });
      if (how.method === 'GET') {
        return handlers.handleLtiLogin(new Request(`${WEBAPP}/lti/login?${params}`));
      }
      const headers: Record<string, string> = {
        'content-type': 'application/x-www-form-urlencoded',
      };
      if (how.origin != null) headers.origin = how.origin;
      return handlers.handleLtiLogin(
        new Request(`${WEBAPP}/lti/login`, { method: 'POST', headers, body: params.toString() })
      );
    }

    /** Sent on to the platform's auth URL with a login state cookie. */
    const startsLogin = (response: Response) =>
      response.status === 302 &&
      new URL(response.headers.get('location')!).pathname === '/auth' &&
      response.headers.getSetCookie().some(c => c.startsWith('classmoji.lti_state.'));

    /** Refused before any state cookie; `reason` is the notice. */
    function expectRefused(response: Response, reason = 'refused') {
      expect(response.status).toBe(303);
      expect(noticeOf(response)).toBe(`/lti/notice?reason=${reason}`);
      expect(response.headers.getSetCookie()).toEqual([]);
    }

    it('takes a POST from the pinned Canvas tenant and from Coursera, framed or not', async () => {
      const framed = await handlers.handleLtiLogin(
        new Request(`${WEBAPP}/lti/login`, {
          method: 'POST',
          headers: {
            'content-type': 'application/x-www-form-urlencoded',
            origin: SCHOOL,
            'sec-fetch-dest': 'iframe',
          },
          body: new URLSearchParams({
            iss: canvas.issuer,
            login_hint: 'h',
            client_id: canvasInstall.clientId,
          }).toString(),
        })
      );
      expect(startsLogin(framed)).toBe(true);
      expect(startsLogin(await initiate(canvasInstall, { method: 'POST', origin: SCHOOL }))).toBe(
        true
      );
      expect(
        startsLogin(
          await initiate(coursera, { method: 'POST', origin: 'https://www.coursera.org' })
        )
      ).toBe(true);
    });

    it('says, for Canvas, a POST from an address no install names came from another address', async () => {
      for (const origin of ['https://elsewhere.example', 'https://school-b.instructure.com']) {
        const response = await initiate(canvasInstall, { method: 'POST', origin });
        expectRefused(response, 'other_address');
      }
    });

    it('shows a refusal in the frame of the address that sent it, when the platform holds that address', async () => {
      const inFrame = (target: FakeInstall, origin: string) =>
        handlers.handleLtiLogin(
          new Request(`${WEBAPP}/lti/login`, {
            method: 'POST',
            headers: {
              'content-type': 'application/x-www-form-urlencoded',
              origin,
              'sec-fetch-dest': 'iframe',
            },
            body: new URLSearchParams({
              iss: target.platform.issuer,
              login_hint: 'h',
              client_id: target.clientId,
            }).toString(),
          })
        );
      const p = await h.createPlatform({
        kind: 'canvas',
        multiTenant: true,
        apiOrigin: 'https://*.instructure.com',
      });
      const i = await h.createInstall(p, {
        registeredBy: owner.id,
        tenant: 'canvas.school.example',
      });
      await db.ltiInstall.update({
        where: { id: i.id },
        data: { api_origin: 'https://canvas.school.example' },
      });
      // Another school's install of the same client: its address is never named.
      await h.createInstall(p, {
        registeredBy: owner.id,
        clientId: i.clientId,
        tenant: 'canvas.other-school.example',
      });
      const home = 'https://canvas.school.example';
      const shown = async (response: Response, text: string, sources: string) => {
        expect(response.status).toBe(200);
        const html = await response.text();
        expect(html).toContain(text);
        expect(html).not.toMatch(/<form|<button|<a |canvas\.(other-)?school/);
        expect(response.headers.get('content-security-policy')).toMatch(
          new RegExp(`frame-ancestors ${sources}(;|$)`)
        );
        expect(response.headers.getSetCookie()).toEqual([]);
      };
      const off = { disabled_at: new Date() };
      const on = { disabled_at: null };

      await db.ltiPlatform.update({ where: { id: p.id }, data: off });
      await shown(await inFrame(i, home), 'Not connected', home);
      await db.ltiPlatform.update({ where: { id: p.id }, data: on });
      const ofClient = { client_id: i.clientId };
      await db.ltiInstall.updateMany({ where: ofClient, data: off });
      await shown(await inFrame(i, home), 'Not connected', home);
      await db.ltiInstall.updateMany({ where: ofClient, data: on });

      // The platform's own pattern covers the school's other Canvas address.
      const alias = 'https://school.instructure.com';
      await shown(await inFrame(i, alias), 'Canvas address', alias);
      // Another site frames nothing, and is told no address.
      expectRefused(await inFrame(i, 'https://elsewhere.example'), 'other_address');
      expectRefused(await inFrame({ ...i, clientId: 'no-such' }, home), 'not_set_up');
    });

    it.each([
      ['a GET link', { method: 'GET' as const }],
      ['a POST with a null origin', { method: 'POST' as const, origin: 'null' }],
      ['a POST with no origin', { method: 'POST' as const, origin: null }],
      ['a POST naming a path', { method: 'POST' as const, origin: `${SCHOOL}/courses/1` }],
      ['a POST over http', { method: 'POST' as const, origin: 'http://school-a.instructure.com' }],
    ])('refuses, for Canvas, %s', async (_label, how) => {
      expectRefused(await initiate(canvasInstall, how));
    });

    it.each([
      ['a GET link', { method: 'GET' as const }],
      [
        'a POST from another site',
        { method: 'POST' as const, origin: 'https://elsewhere.example' },
      ],
      ['a POST with no origin', { method: 'POST' as const, origin: null }],
      [
        'a POST from its plugin host',
        { method: 'POST' as const, origin: 'https://d10o6em2qtnr4q.cloudfront.net' },
      ],
    ])('refuses, for Coursera, %s', async (_label, how) => {
      expectRefused(await initiate(coursera, how));
    });

    it('takes, for Coursera, a POST with Origin null unconfirmed (ltiConfirm.integration.test.ts)', async () => {
      expect(startsLogin(await initiate(coursera, { method: 'POST', origin: 'null' }))).toBe(true);
    });

    it('logs the refusal under its own code, with no hint', async () => {
      const info = vi.spyOn(console, 'info').mockImplementation(() => {});
      try {
        await initiate(canvasInstall, { method: 'POST', origin: 'https://elsewhere.example' });
        const lines = info.mock.calls.map(call => call.join(' '));
        expect(lines).toContain('[lti] launch refused: initiation_origin');
        expect(lines.join('\n')).not.toMatch(/the-hint|the-message-hint/);
      } finally {
        info.mockRestore();
      }
    });

    it('takes, for a Canvas client awaiting its proof launch, the address its owner registered, exactly', async () => {
      // A school on its own address, on the hosted platform's pattern.
      const vanity = await h.createInstall(canvas, {
        registeredBy: owner.id,
        proven: false,
        canvasHost: 'canvas.school.example',
      });
      expect(
        startsLogin(
          await initiate(vanity, { method: 'POST', origin: 'https://canvas.school.example' })
        )
      ).toBe(true);
      for (const origin of [
        // A host the platform's pattern covers is not the address registered.
        'https://new-school.instructure.com',
        'https://elsewhere.example',
        'https://canvas.school.example:8443',
        'https://sub.canvas.school.example',
        'http://canvas.school.example',
        'null',
      ]) {
        expectRefused(
          await initiate(vanity, { method: 'POST', origin }),
          origin.startsWith('https://') ? 'other_address' : 'refused'
        );
      }
      expectRefused(await initiate(vanity, { method: 'GET' }));

      // A pending install registered with no address takes no initiation at all,
      // and says to register it again with one.
      const none = await h.createInstall(canvas, {
        registeredBy: owner.id,
        proven: false,
        canvasHost: null,
      });
      expectRefused(
        await initiate(none, { method: 'POST', origin: 'https://school.instructure.com' }),
        'register_again'
      );

      // A single-tenant Canvas: its registered address too.
      const fixed = await h.createPlatform({
        kind: 'canvas',
        apiOrigin: 'https://canvas.school.example',
      });
      const fixedAwaiting = await h.createInstall(fixed, {
        registeredBy: owner.id,
        proven: false,
        canvasHost: 'canvas.school.example',
      });
      expect(
        startsLogin(
          await initiate(fixedAwaiting, { method: 'POST', origin: 'https://canvas.school.example' })
        )
      ).toBe(true);
      expectRefused(
        await initiate(fixedAwaiting, { method: 'POST', origin: 'https://other.school.example' }),
        'other_address'
      );
    });

    it('keeps a Canvas client with a pinned tenant to that tenant while another deployment awaits its proof', async () => {
      const pending = await h.createInstall(canvas, {
        registeredBy: owner.id,
        clientId: canvasInstall.clientId,
        proven: false,
        canvasHost: 'school-b.instructure.com',
      });
      expectRefused(
        await initiate(pending, { method: 'POST', origin: 'https://school-b.instructure.com' }),
        'other_address'
      );
      expect(startsLogin(await initiate(pending, { method: 'POST', origin: SCHOOL }))).toBe(true);
    });
  });

  describe('the launch step: a Canvas token and its login_hint', () => {
    let canvasInstall: FakeInstall;

    beforeAll(async () => {
      const canvas = await h.createPlatform({ kind: 'canvas' });
      canvasInstall = await h.createInstall(canvas, { registeredBy: owner.id });
      await h.createLink(canvasInstall, classroom.id, { courseKey: 'course-1', boundBy: owner.id });
    });

    // Canvas sends a merged user's past id as the login_hint and their
    // current one in the token.
    it.each([
      ['its LTI 1.1 user id is the login_hint', { legacyUserId: 'hint', lti1p1UserId: 'hint' }],
      [
        'its LTI 1.1 user id differs from the login_hint (a merged user)',
        { legacyUserId: 'current-id', lti1p1UserId: 'current-id' },
      ],
      ['it carries no LTI 1.1 user id', { legacyUserId: null }],
      [
        'Student View: the Test Student',
        { legacyUserId: 'hint', roles: [ROLE('Learner'), TEST_USER] },
      ],
    ])('lets a launch through when %s', async (_label, options) => {
      const jar = new Jar();
      const { state, nonce } = await h.login(jar, canvasInstall);
      const response = await h.post(jar, state, await h.idToken(canvasInstall, nonce, options));
      expect(leadsToContinue(response)).toBe(true);
      expect(await db.ltiUsedNonce.count({ where: { nonce } })).toBe(1);
    });
  });

  describe('the launch step: each check failing on its own', () => {
    it('a launch passing every check stores a ticket (the control)', async () => {
      const jar = new Jar();
      const { state, nonce } = await h.login(jar, install);
      const response = await h.post(jar, state, await h.idToken(install, nonce));
      expect(leadsToContinue(response)).toBe(true);
      expect(ticketCookieSet(response)).toBe(true);
    });

    /** Logs in, posts a token signed for `options`, and expects a refusal with no ticket. */
    async function refusedWith(
      options: Parameters<typeof h.idToken>[2],
      notice: string,
      target: FakeInstall = install
    ) {
      const jar = new Jar();
      const { state, nonce } = await h.login(jar, target);
      const response = await h.post(jar, state, await h.idToken(target, nonce, options));
      expect(noticeOf(response)).toBe(`/lti/notice?reason=${notice}`);
      expect(ticketCookieSet(response)).toBe(false);
      // The login state cookie is spent.
      expect(jar.header()).not.toContain(`lti_state.${state}`);
    }

    it.each([
      ['another audience', { aud: 'someone-else' }, 'refused'],
      ['an azp other than ours', { azp: 'someone-else' }, 'refused'],
      ['another nonce', { nonce: 'not-the-login-nonce' }, 'refused'],
      ['an old iat', { iat: Math.floor(Date.now() / 1000) - 11 * 60 }, 'expired'],
      [
        'an expired token',
        { iat: Math.floor(Date.now() / 1000) - 300, exp: Math.floor(Date.now() / 1000) - 120 },
        'expired',
      ],
      ['another version', { version: '1.1.0' }, 'refused'],
      // Read as a deep linking request, whose Learner is refused on its own path.
      ['another message type', { messageType: 'LtiDeepLinkingRequest' }, 'deep_link_learner'],
      ['another target link URI', { targetLinkUri: 'https://evil.example/lti/launch' }, 'refused'],
      ['no sub', { omit: ['sub'] }, 'refused'],
      ['no context', { omit: [`${LTI}context`] }, 'refused'],
      ['no deployment', { omit: [`${LTI}deployment_id`] }, 'refused'],
      ['a Canvas product family on an other platform', { productFamily: 'canvas' }, 'refused'],
      ['an unknown deployment', { deploymentId: 'no-such-deployment' }, 'not_set_up'],
    ] as const)('refuses %s', async (_label, options, notice) => {
      await refusedWith(options as Parameters<typeof h.idToken>[2], notice);
    });

    it('refuses an audience that names another besides ours', async () => {
      await refusedWith(
        { aud: [install.clientId, 'someone-else'], azp: install.clientId },
        'refused'
      );
    });

    it('refuses a token signed by another key', async () => {
      const other = (await generateKeyPair('RS256')).privateKey;
      await refusedWith({ key: other }, 'refused');
    });

    it('refuses without a state, with another browser’s state, a forged or an expired one', async () => {
      const jar = new Jar();
      const { state, nonce } = await h.login(jar, install);
      const token = await h.idToken(install, nonce);
      // No state at all, or one of the wrong shape.
      expect(noticeOf(await h.post(new Jar(), '', token))).toBe('/lti/notice?reason=expired');
      expect(noticeOf(await h.post(new Jar(), 'short', token))).toBe('/lti/notice?reason=expired');
      // Another browser (no cookie for this state).
      expect(noticeOf(await h.post(new Jar(), state, token))).toBe('/lti/notice?reason=expired');
      // A cookie whose MAC fails.
      const forged = new Jar();
      forged.set(`classmoji.lti_state.${state}`, 'eyJzIjoiYSJ9.AAAA');
      expect(noticeOf(await h.post(forged, state, token))).toBe('/lti/notice?reason=expired');
      // A cookie that does not decode.
      const malformed = new Jar();
      malformed.set(`classmoji.lti_state.${state}`, '%E0%A4%A');
      expect(noticeOf(await h.post(malformed, state, token))).toBe('/lti/notice?reason=expired');
      // A correctly signed state that has expired.
      const stale = new Jar();
      const value = ltiLaunch.signValue({
        s: state,
        n: nonce,
        p: platform.id,
        c: install.clientId,
        e: Date.now() - 1000,
      });
      stale.set(`classmoji.lti_state.${state}`, encodeURIComponent(value));
      expect(noticeOf(await h.post(stale, state, token))).toBe('/lti/notice?reason=expired');
      // A signed state for another state id.
      const swapped = new Jar();
      const otherValue = ltiLaunch.signValue({
        s: 'X'.repeat(32),
        n: nonce,
        p: platform.id,
        c: install.clientId,
        e: Date.now() + 60_000,
      });
      swapped.set(`classmoji.lti_state.${state}`, encodeURIComponent(otherValue));
      expect(noticeOf(await h.post(swapped, state, token))).toBe('/lti/notice?reason=expired');
    });

    it('refuses a body over 64 KB, by its length or as it streams, and a non-form body', async () => {
      const jar = new Jar();
      const { state } = await h.login(jar, install);
      const big = `state=${state}&id_token=${'x'.repeat(70 * 1024)}`;
      const declared = await handlers.handleLtiLaunch(
        new Request(`${WEBAPP}/lti/launch`, {
          method: 'POST',
          headers: {
            cookie: jar.header(),
            'content-type': 'application/x-www-form-urlencoded',
            'content-length': String(big.length),
          },
          body: big,
        })
      );
      expect(noticeOf(declared)).toBe('/lti/notice?reason=refused');
      const streamed = await handlers.handleLtiLaunch(
        new Request(`${WEBAPP}/lti/launch`, {
          method: 'POST',
          headers: { cookie: jar.header(), 'content-type': 'application/x-www-form-urlencoded' },
          body: new ReadableStream({
            start(controller) {
              for (let i = 0; i < 70; i++)
                controller.enqueue(new TextEncoder().encode('x'.repeat(1024)));
              controller.close();
            },
          }),
          // @ts-expect-error Node's fetch needs it for a stream body.
          duplex: 'half',
        })
      );
      expect(noticeOf(streamed)).toBe('/lti/notice?reason=refused');
      const json = await handlers.handleLtiLaunch(
        new Request(`${WEBAPP}/lti/launch`, {
          method: 'POST',
          headers: { cookie: jar.header(), 'content-type': 'application/json' },
          body: JSON.stringify({ state }),
        })
      );
      expect(noticeOf(json)).toBe('/lti/notice?reason=refused');
      const get = await handlers.handleLtiLaunch(new Request(`${WEBAPP}/lti/launch`));
      expect(noticeOf(get)).toBe('/lti/notice?reason=refused');
    });

    it('refuses the platform’s error answer and a post without a token', async () => {
      const jar = new Jar();
      const { state } = await h.login(jar, install);
      const error = await handlers.handleLtiLaunch(
        new Request(`${WEBAPP}/lti/launch`, {
          method: 'POST',
          headers: { cookie: jar.header(), 'content-type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({ error: 'login_required', state }).toString(),
        })
      );
      expect(noticeOf(error)).toBe('/lti/notice?reason=refused');
      const jar2 = new Jar();
      const login2 = await h.login(jar2, install);
      const noToken = await handlers.handleLtiLaunch(
        new Request(`${WEBAPP}/lti/launch`, {
          method: 'POST',
          headers: { cookie: jar2.header(), 'content-type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({ state: login2.state }).toString(),
        })
      );
      expect(noticeOf(noToken)).toBe('/lti/notice?reason=refused');
    });

    it('records each nonce once: the same token in a second login state is refused', async () => {
      const jar = new Jar();
      const first = await h.login(jar, install);
      const token = await h.idToken(install, first.nonce);
      expect(leadsToContinue(await h.post(jar, first.state, token))).toBe(true);
      // A second login state carrying the same nonce (as a replaying platform would hold it).
      const replay = new Jar();
      const value = ltiLaunch.signValue({
        s: first.state,
        n: first.nonce,
        p: platform.id,
        c: install.clientId,
        e: Date.now() + 60_000,
      });
      replay.set(`classmoji.lti_state.${first.state}`, encodeURIComponent(value));
      expect(noticeOf(await h.post(replay, first.state, token))).toBe('/lti/notice?reason=refused');
    });

    it('refuses a launch once the platform is switched off, and takes one once it is on again', async () => {
      const p = await h.createPlatform();
      const i = await h.createInstall(p, { registeredBy: owner.id });
      const jar = new Jar();
      const login = await h.login(jar, i);
      await db.ltiPlatform.update({ where: { id: p.id }, data: { disabled_at: new Date() } });
      expect(noticeOf(await h.post(jar, login.state, await h.idToken(i, login.nonce)))).toBe(
        '/lti/notice?reason=not_set_up'
      );
      await db.ltiPlatform.update({
        where: { id: p.id },
        data: { disabled_at: null },
      });
      await h.createLink(i, classroom.id, { courseKey: 'on-again', boundBy: owner.id });
      const jar2 = new Jar();
      const login2 = await h.login(jar2, i);
      const response = await h.post(
        jar2,
        login2.state,
        await h.idToken(i, login2.nonce, { contextId: 'on-again' })
      );
      expect(leadsToContinue(response)).toBe(true);
    });

    it('on a multi-tenant platform, refuses a launch from a tenant other than the pinned one', async () => {
      const p = await h.createPlatform({ multiTenant: true });
      const i = await h.createInstall(p, { registeredBy: owner.id, tenant: 'tenant-a' });
      await h.createLink(i, classroom.id, { courseKey: 'mt-course', boundBy: owner.id });
      await refusedWith({ guid: 'tenant-b', contextId: 'mt-course' }, 'not_set_up', i);
      await refusedWith({ contextId: 'mt-course' }, 'refused', i);
      const jar = new Jar();
      const { state, nonce } = await h.login(jar, i);
      const ok = await h.post(
        jar,
        state,
        await h.idToken(i, nonce, { guid: 'tenant-a', contextId: 'mt-course' })
      );
      expect(leadsToContinue(ok)).toBe(true);
    });
  });

  describe('rate limits', () => {
    /** Fills a limit's current and next windows, so the next hit is over. */
    async function fill(kind: 'login_ip' | 'launch_ip' | 'launch_install', key: string) {
      const { windowSeconds, max } = ltiLaunch.LTI_LIMITS[kind];
      const now = Date.now();
      const start = now - (now % (windowSeconds * 1000));
      for (const at of [start, start + windowSeconds * 1000]) {
        await db.$executeRaw`
          INSERT INTO lti_counters (id, kind, key, window_start, count)
          VALUES (${crypto.randomUUID()}, ${kind}, ${key}, ${new Date(at)}, ${max})
          ON CONFLICT (kind, key, window_start) DO UPDATE SET count = ${max}`;
      }
    }

    // MUTATION: answer 429 with only a Location header → the LMS shows a blank page.
    const busy = (response: Response) =>
      response.status === 303 && response.headers.get('location') === '/lti/notice?reason=busy';

    it('per IP on login and on launch, before anything is verified', async () => {
      const ip = `203.0.113.${Math.floor(Math.random() * 200) + 1}`;
      await fill('login_ip', ltiLaunch.ltiHmac('ip', ip));
      const { response } = await h.login(new Jar(), install, {}, { 'x-forwarded-for': ip });
      expect(busy(response)).toBe(true);

      const ip2 = `198.51.100.${Math.floor(Math.random() * 200) + 1}`;
      await fill('launch_ip', ltiLaunch.ltiHmac('ip', ip2));
      const jar = new Jar();
      const { state, nonce } = await h.login(jar, install);
      const launched = await h.post(jar, state, await h.idToken(install, nonce), {
        'x-forwarded-for': ip2,
      });
      expect(busy(launched)).toBe(true);
      expect(ticketCookieSet(launched)).toBe(false);
    });

    it('per install, after verification', async () => {
      const p = await h.createPlatform();
      const i = await h.createInstall(p, { registeredBy: owner.id });
      await fill(
        'launch_install',
        ltiLaunch.ltiHmac('install', `${p.id}|${i.clientId}|${i.deploymentId}`)
      );
      const jar = new Jar();
      const { state, nonce } = await h.login(jar, i);
      const launched = await h.post(
        jar,
        state,
        await h.idToken(i, nonce, { roles: [ROLE('Instructor')] })
      );
      expect(busy(launched)).toBe(true);
      expect(ticketCookieSet(launched)).toBe(false);
    });
  });

  describe('the steps after the launch, by address', () => {
    // Every path taken off better-auth's limiter, with its endpoint's method.
    const STEPS = LTI_STEP_PATHS.map(path => {
      const endpoint = Object.values(lti().endpoints).find(e => e.path === path)!;
      return [endpoint.options.method as string, path as string] as const;
    });
    let limiter: { enabled: boolean };

    // better-auth's own limiter is on in production only.
    beforeAll(async () => {
      limiter = (await server.auth.$context).rateLimit;
      limiter.enabled = true;
    });
    afterAll(() => {
      limiter.enabled = false;
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    /** A well-formed state id, and a browser holding a well-formed ticket cookie: no state is stored. */
    const BINDING = 'b'.repeat(43);
    const NO_STATE = ltiLaunch.bindingMark(BINDING).padEnd(32, 'n');
    const TICKET_COOKIE = `classmoji.lti_ticket.${ltiLaunch.bindingMark(BINDING)}`;
    const bound = () => {
      const jar = new Jar();
      jar.set(TICKET_COOKIE, BINDING);
      return jar;
    };
    /** One request to a step; `state` null sends no state id. */
    const step = (
      method: string,
      path: string,
      ip: string,
      {
        jar = bound(),
        state = NO_STATE,
        headers = {},
      }: { jar?: Jar; state?: string | null; headers?: Record<string, string> } = {}
    ) => {
      const query =
        method === 'GET' && state !== null
          ? `?${new URLSearchParams({ [path === '/lti/continue' ? 'ticket' : 'state']: state })}`
          : '';
      return server.auth.handler(
        new Request(`${WEBAPP}/api/auth${path}${query}`, {
          method,
          headers: {
            cookie: jar.header(),
            origin: WEBAPP,
            'x-forwarded-for': ip,
            ...(method === 'POST' ? { 'content-type': 'application/json' } : {}),
            ...headers,
          },
          ...(method === 'POST'
            ? { body: JSON.stringify({ state: state ?? '', choice: 'join' }) }
            : {}),
        })
      );
    };
    /** Where a step's answer sends the browser: its Location, or its JSON `redirect`. */
    const sentTo = async (response: Response) =>
      response.headers.get('location') ??
      ((await response.json()) as { redirect?: string }).redirect ??
      null;
    const address = () =>
      `10.${[0, 0, 0].map(() => Math.floor(Math.random() * 250) + 1).join('.')}`;

    // MUTATION: leave a step on better-auth's limiter → refused from the 101st on.
    it.each(STEPS)(
      '%s %s lets 600 a minute through from one address, minute after minute',
      async (method, path) => {
        const ip = address();
        const minute = 60_000;
        const start = Math.ceil(Date.now() / minute) * minute;
        vi.useFakeTimers({ toFake: ['Date'] });
        const answers: Record<string, number> = {};
        for (let n = 0; n < 1200; n++) {
          vi.setSystemTime(start + n * 100);
          const response = await step(method, path, ip);
          const to = response.status === 429 ? '429' : String(await sentTo(response));
          answers[to] = (answers[to] ?? 0) + 1;
        }
        // Each was counted and reached its step, which had no state to read.
        expect(answers).toEqual({ '/lti/notice?reason=expired': 1200 });
        const counted = await db.ltiCounter.aggregate({
          where: { kind: 'step_ip', key: ltiLaunch.ltiHmac('ip', `${path}|${ip}`) },
          _sum: { count: true },
        });
        expect(counted._sum.count).toBe(1200);
      },
      120_000
    );

    /** Fills the step's current and next windows for `ip`. */
    async function fillStep(path: string, ip: string) {
      const { windowSeconds, max } = ltiLaunch.LTI_LIMITS.step_ip;
      const start = Math.floor(Date.now() / (windowSeconds * 1000)) * windowSeconds * 1000;
      await db.ltiCounter.createMany({
        data: [start, start + windowSeconds * 1000].map(at => ({
          kind: 'step_ip',
          key: ltiLaunch.ltiHmac('ip', `${path}|${ip}`),
          window_start: new Date(at),
          count: max,
        })),
      });
    }

    it.each(STEPS)('%s %s over its limit answers the busy notice', async (method, path) => {
      const ip = address();
      await fillStep(path, ip);
      const response = await step(method, path, ip);
      expect(response.status).not.toBe(429);
      expect(await sentTo(response)).toBe('/lti/notice?reason=busy');
      // Counted per step and per address.
      const other = STEPS.find(([, p]) => p !== path)!;
      expect(await sentTo(await step(other[0], other[1], ip))).toBe('/lti/notice?reason=expired');
      expect(await sentTo(await step(method, path, address()))).toBe('/lti/notice?reason=expired');
    });

    it('a launch refused as busy keeps its ticket, framed and not', async () => {
      const p = await h.createPlatform({ kind: 'canvas' });
      const i = await h.createInstall(p, {
        registeredBy: owner.id,
        canvasHost: 'school.instructure.com',
      });
      await h.createLink(i, classroom.id, { courseKey: 'busy-course', boundBy: owner.id });
      const jar = new Jar();
      const { state, nonce } = await h.login(jar, i);
      const launched = await h.post(
        jar,
        state,
        await h.idToken(i, nonce, { contextId: 'busy-course', sub: `busy-${h.suffix}` })
      );
      expect(leadsToContinue(launched)).toBe(true);
      const ticket = new URL(launched.headers.get('location')!, WEBAPP).searchParams.get('ticket');
      const ip = address();
      await fillStep('/lti/continue', ip);

      const top = await step('GET', '/lti/continue', ip, { jar, state: ticket });
      expect(top.headers.get('location')).toBe('/lti/notice?reason=busy');

      const framed = await step('GET', '/lti/continue', ip, {
        jar,
        state: ticket,
        headers: { 'sec-fetch-dest': 'iframe', 'sec-fetch-site': 'same-origin' },
      });
      expect(framed.headers.get('location')).toBeNull();
      expect(framed.headers.get('content-type')).toMatch(/text\/html/);
      expect(framed.headers.get('content-security-policy')).toMatch(/frame-ancestors https:/);
      expect(await framed.text()).toContain('Too many requests right now');

      const again = await step('GET', '/lti/continue', address(), { jar, state: ticket });
      expect(again.headers.get('location')).not.toMatch(/\/lti\/notice/);
    });

    const counted = (path: string, ip: string) =>
      db.ltiCounter.count({
        where: { kind: 'step_ip', key: ltiLaunch.ltiHmac('ip', `${path}|${ip}`) },
      });

    // MUTATION: count before the cookie and the state id are checked.
    it.each(STEPS)(
      '%s %s counts only a request with a well-formed cookie and state id',
      async (method, path) => {
        const ip = address();
        const malformed = new Jar();
        malformed.set(TICKET_COOKIE, 'short');
        for (const request of [
          { jar: new Jar(), state: null },
          { jar: new Jar() },
          { jar: malformed },
          { state: 'n'.repeat(32) },
          { state: null },
          { state: 'short' },
          { state: '!'.repeat(32) },
        ]) {
          expect(await sentTo(await step(method, path, ip, request))).toBe(
            '/lti/notice?reason=expired'
          );
        }
        expect(await counted(path, ip)).toBe(0);
        await step(method, path, ip);
        expect(await counted(path, ip)).toBe(1);
      }
    );

    it('1,300 bare requests count nothing, and a launch from their address still opens', async () => {
      const ip = address();
      for (let n = 0; n < 1300; n++) {
        const bare = await step('GET', '/lti/continue', ip, { jar: new Jar(), state: null });
        expect(bare.headers.get('location')).toBe('/lti/notice?reason=expired');
      }
      expect(await counted('/lti/continue', ip)).toBe(0);

      const jar = new Jar();
      const { state, nonce } = await h.login(jar, install, {}, { 'x-forwarded-for': ip });
      const launched = await h.post(
        jar,
        state,
        await h.idToken(install, nonce, { sub: `bare-${h.suffix}` }),
        { 'x-forwarded-for': ip }
      );
      const ticket = new URL(launched.headers.get('location')!, WEBAPP).searchParams.get('ticket');
      const opened = await step('GET', '/lti/continue', ip, { jar, state: ticket });
      expect(opened.headers.get('location')).not.toMatch(/\/lti\/notice/);
      expect(await counted('/lti/continue', ip)).toBe(1);
    });

    it("the link screen's steps keep better-auth's 100 from one address", async () => {
      for (const path of [
        '/lti/link/name',
        '/lti/link/code/send',
        '/lti/link/code/verify',
        '/lti/link/confirm',
        '/lti/link/cancel',
        '/lti/bind',
      ]) {
        const ip = address();
        const statuses: number[] = [];
        for (let n = 0; n < 101; n++) statuses.push((await step('POST', path, ip)).status);
        expect(statuses.slice(0, 100)).not.toContain(429);
        expect(statuses[100]).toBe(429);
      }
    });
  });

  describe('stored rows', () => {
    it('deletes expired nonces and expired LTI rows on insert, and nothing else', async () => {
      const tag = h.suffix;
      await db.ltiUsedNonce.create({
        data: { nonce: `expired-${tag}`, expires_at: new Date(Date.now() - 60_000) },
      });
      await db.ltiUsedNonce.create({
        data: { nonce: `live-${tag}`, expires_at: new Date(Date.now() + 60_000) },
      });
      const past = new Date(Date.now() - 60_000);
      const future = new Date(Date.now() + 60_000);
      await db.verification.createMany({
        data: [
          { identifier: `lti:ticket:expired-${tag}`, value: '{}', expires_at: past },
          { identifier: `lti:bind:live-${tag}`, value: '{}', expires_at: future },
          { identifier: `not-lti-expired-${tag}`, value: '{}', expires_at: past },
        ],
      });

      const jar = new Jar();
      const { state, nonce } = await h.login(jar, install);
      expect(leadsToContinue(await h.post(jar, state, await h.idToken(install, nonce)))).toBe(true);

      expect(await db.ltiUsedNonce.findUnique({ where: { nonce: `expired-${tag}` } })).toBeNull();
      expect(await db.ltiUsedNonce.findUnique({ where: { nonce: `live-${tag}` } })).not.toBeNull();
      const left = await db.verification.findMany({
        where: { identifier: { endsWith: tag } },
        select: { identifier: true },
      });
      expect(left.map(r => r.identifier).sort()).toEqual(
        [`lti:bind:live-${tag}`, `not-lti-expired-${tag}`].sort()
      );
      await db.verification.deleteMany({ where: { identifier: { endsWith: tag } } });
      await db.ltiUsedNonce.deleteMany({ where: { nonce: `live-${tag}` } });
    });

    it('stores no LMS email outside a ticket or a screen state', async () => {
      const email = `sentinel-${h.suffix}@lms.example`;
      const p = await h.createPlatform();
      const signedIn = await h.createUser('Email owner');
      await h.createClassroom(signedIn.id);
      const sub = `email-learner-${h.suffix}`;
      const pending = await db.ltiInstall.create({
        data: {
          platform_id: p.id,
          client_id: 'email-client',
          deployment_id: 'email-dep',
          registered_by: signedIn.id,
        },
      });
      const i = {
        id: pending.id,
        platform: p,
        clientId: 'email-client',
        deploymentId: 'email-dep',
        tenant: null,
      };

      // A proof launch by the registrant.
      const ownerJar = new Jar();
      await h.signIn(ownerJar, signedIn.id);
      const proof = await h.launch(ownerJar, i, {
        roles: [ROLE('Instructor')],
        email,
        name: 'Prof',
      });
      expect(noticeOf(proof)).toBe('/lti/notice?reason=proven');
      await db.ltiInstall.update({
        where: { id: i.id },
        data: { approved_at: new Date() },
      });
      // A bind (the screen's state holds the address for the screen), then the bind itself.
      const bind = await h.launch(ownerJar, i, {
        roles: [ROLE('Instructor')],
        email,
        contextId: 'email-course',
      });
      const bindState = new URL(noticeOf(bind)!, WEBAPP).searchParams.get('state')!;
      const ownClassroom = await db.classroomMembership.findFirstOrThrow({
        where: { user_id: signedIn.id, role: 'OWNER' },
      });
      const bound = await h.postJson(ownerJar, '/lti/bind', {
        state: bindState,
        classroomId: ownClassroom.classroom_id,
        mode: 'lms_only',
      });
      expect(await bound.json()).toEqual({ ok: true });
      await db.ltiCourseLink.updateMany({
        where: { install_id: i.id },
        data: { approved_at: new Date() },
      });
      // A learner launch, and the same learner from a browser signed in as someone else.
      expect((await h.launch(new Jar(), i, { sub, email, contextId: 'email-course' })).status).toBe(
        302
      );
      const other = new Jar();
      await h.signIn(other, signedIn.id);
      const asked = await h.launch(other, i, { sub, email, contextId: 'email-course' });
      expect(noticeOf(asked)).toMatch(/^\/lti\/continue-as\?state=/);
      // A staff launch.
      await h.launch(new Jar(), i, {
        roles: [ROLE('Instructor')],
        email,
        contextId: 'email-course',
      });

      const tables = await db.$queryRaw<{ table_name: string }[]>`
        SELECT table_name FROM information_schema.tables
        WHERE table_schema = 'public' AND table_type = 'BASE TABLE'`;
      const hits: string[] = [];
      for (const { table_name } of tables) {
        const rows = await db.$queryRawUnsafe<{ n: bigint }[]>(
          `SELECT count(*) AS n FROM "${table_name.replace(/"/g, '""')}" t WHERE t::text LIKE $1`,
          `%${email}%`
        );
        if (Number(rows[0]!.n) > 0) hits.push(table_name);
      }
      expect(hits.filter(t => t !== 'verifications')).toEqual([]);
      const states = await db.$queryRawUnsafe<{ identifier: string }[]>(
        `SELECT identifier FROM verifications WHERE value LIKE $1`,
        `%${email}%`
      );
      // Only the bind screen's state (the screen shows the LMS name and email) is left.
      expect(states.every(s => s.identifier.startsWith('lti:bind:'))).toBe(true);
    });
  });

  describe('log lines', () => {
    it('carry no claim and no login hint, on a launch that opens and on refusals', async () => {
      const sub = `log-sentinel-sub-${h.suffix}`;
      const hint = `log-sentinel-hint-${h.suffix}`;
      const name = `Log Sentinel ${h.suffix}`;
      const email = `log-sentinel-${h.suffix}@lms.example`;
      const lines: string[] = [];
      const show = (value: unknown): string => {
        if (typeof value === 'string') return value;
        if (value instanceof Error) return `${value.message} ${value.stack ?? ''}`;
        try {
          return JSON.stringify(value) ?? String(value);
        } catch {
          return String(value);
        }
      };
      const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map(level =>
        vi.spyOn(console, level).mockImplementation((...args: unknown[]) => {
          lines.push(args.map(show).join(' '));
        })
      );
      try {
        const claims = { sub, name, email };
        // A launch that opens a session.
        const jar = new Jar();
        const { state, nonce } = await h.login(jar, install, {
          login_hint: hint,
          lti_message_hint: hint,
        });
        const posted = await h.post(jar, state, await h.idToken(install, nonce, claims));
        expect(leadsToContinue(posted)).toBe(true);
        const opened = await h.follow(jar, posted.headers.get('location')!);
        expect(opened.headers.get('location') ?? '').not.toMatch(/notice/);
        // Refusals at the login, at the checks, and in a course no class is linked to.
        await h.login(new Jar(), { ...install, clientId: 'no-such-client' }, { login_hint: hint });
        const other = new Jar();
        const second = await h.login(other, install, { login_hint: hint });
        const refused = await h.post(
          other,
          second.state,
          await h.idToken(install, second.nonce, { ...claims, aud: 'someone-else' })
        );
        expect(noticeOf(refused)).toBe('/lti/notice?reason=refused');
        await h.launch(new Jar(), install, { ...claims, contextId: 'log-unlinked' });
      } finally {
        for (const spy of spies) spy.mockRestore();
      }
      // The refusals were logged, by their codes only.
      expect(lines.some(line => line.startsWith('[lti]'))).toBe(true);
      for (const secret of [sub, hint, name, email]) {
        expect(lines.filter(line => line.includes(secret))).toEqual([]);
      }
    });
  });
});
