/**
 * LTI Deep Linking through the real launch handler and the real services, on
 * a real database:
 *
 *  - a deep linking request is read on its own path: a Learner's is refused,
 *    one on a course no class is linked to, or whose return URL is on another
 *    host than the install pinned, leads nowhere; its nonce is used once;
 *  - in a top-level window it opens the picker bound to the browser's ticket
 *    cookie; inside the LMS page's frame it offers a new tab plus "Finish",
 *    keeping the frame's own state, and the new tab gets the picker's state
 *    (naming the frame's);
 *  - the picks are looked up in the request's class only;
 *  - the response JWT is signed with the tool key, for the request's own
 *    platform and deployment, echoing its `data`.
 *
 * Runs only against a local database that is not the shared dev one:
 *   DATABASE_URL=postgresql://…@localhost:5432/<scratch> npx vitest run src/__tests__/ltiDeepLink.integration.test.ts
 */

import { createPublicKey, verify } from 'node:crypto';
import { SignJWT } from 'jose';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { Jar, makeHarness, ROLE, RUN, WEBAPP, type FakeInstall } from './ltiHarness.ts';

const keysByUrl = vi.hoisted(() => new Map<string, unknown>());
vi.mock('@classmoji/services/lti-fetch', async importOriginal => ({
  ...(await importOriginal<typeof import('@classmoji/services/lti-fetch')>()),
  ltiFetchJson: vi.fn(async (url: string) => {
    const keys = keysByUrl.get(url);
    if (!keys) throw new Error('unreachable');
    return keys;
  }),
}));

const TENANT = 'school.instructure.com';
const DL = 'https://purl.imsglobal.org/spec/lti-dl/claim/';
const LTI = 'https://purl.imsglobal.org/spec/lti/claim/';
const RETURN_URL = `https://${TENANT}/courses/1/deep_linking_response`;

describe.skipIf(!RUN)('LTI deep linking (real database)', async () => {
  const h = makeHarness(keysByUrl);
  const { db, handlers, launch } = await h.m();
  const deepLink = await import('@classmoji/services/lti-deep-link');
  const { signingKey } = await import('@classmoji/services/lti-ags');
  const toolKeys = await import('../ltiToolKey.ts');

  let install: FakeInstall;
  let classroomId: string;
  let otherClassroomId: string;
  let linkId: string;
  const pages: Record<string, string> = {};

  afterAll(() => h.cleanup());
  beforeAll(async () => {
    const owner = await h.createUser('Deep link owner');
    const platform = await h.createPlatform({
      kind: 'canvas',
      multiTenant: true,
      apiOrigin: 'https://*.instructure.com',
    });
    install = await h.createInstall(platform, { registeredBy: owner.id, tenant: TENANT });
    await db.ltiInstall.update({
      where: { id: install.id },
      data: { api_origin: `https://${TENANT}` },
    });
    const classroom = await h.createClassroom(owner.id);
    classroomId = classroom.id;
    const link = await h.createLink(install, classroom.id, {
      courseKey: 'canvas-1',
      boundBy: owner.id,
    });
    linkId = link.id;
    const other = await h.createClassroom(owner.id);
    otherClassroomId = other.id;
    for (const [key, classroom_id, is_draft] of [
      ['published', classroomId, false],
      ['draft', classroomId, true],
      ['elsewhere', otherClassroomId, false],
    ] as const) {
      const page = await db.page.create({
        data: {
          classroom_id,
          title: `Page ${key}`,
          content_path: `pages/${key}`,
          created_by: owner.id,
          is_draft,
        },
      });
      pages[key] = page.id;
    }
    if (!(await signingKey())) await toolKeys.createToolKey();
  });

  /** The platform's deep linking request for a login's nonce. */
  async function request(
    nonce: string,
    o: {
      roles?: string[];
      contextId?: string;
      returnUrl?: string;
      acceptTypes?: string[];
      data?: unknown;
    } = {}
  ) {
    const payload = h.payload(install, nonce, {
      roles: o.roles ?? [ROLE('Instructor')],
      contextId: o.contextId ?? 'canvas-1',
      messageType: 'LtiDeepLinkingRequest',
      omit: [`${LTI}resource_link`],
    });
    payload[`${DL}deep_linking_settings`] = {
      deep_link_return_url: o.returnUrl ?? RETURN_URL,
      accept_types: o.acceptTypes ?? ['ltiResourceLink'],
      accept_presentation_document_targets: ['iframe', 'window'],
      accept_multiple: true,
      ...(o.data === undefined ? {} : { data: o.data }),
    };
    const now = Math.floor(Date.now() / 1000);
    return new SignJWT(payload)
      .setProtectedHeader({ alg: 'RS256', kid: install.platform.kid })
      .setIssuer(install.platform.issuer)
      .setAudience(install.clientId)
      .setSubject('dl-teacher')
      .setIssuedAt(now)
      .setExpirationTime(now + 300)
      .sign(install.platform.privateKey);
  }

  async function deepLinkLaunch(
    o: Parameters<typeof request>[1] = {},
    headers: Record<string, string> = {}
  ) {
    const jar = new Jar();
    const { state, nonce } = await h.login(jar, install);
    const token = await request(nonce, o);
    const response = await h.post(jar, state, token, headers);
    return { jar, response, token, state };
  }

  const where = (response: Response) => response.headers.get('location') ?? '';

  it('opens the picker in a top-level window, its state bound to the ticket cookie', async () => {
    const { jar, response } = await deepLinkLaunch({ data: 'opaque-1' });
    expect(response.status).toBe(303);
    expect(where(response)).toMatch(/^\/lti\/deep-link\?state=/);
    const stateId = new URL(where(response), WEBAPP).searchParams.get('state')!;
    const binding = decodeURIComponent(jar.get('classmoji.lti_ticket')!);
    const state = await launch.readState<import('@classmoji/services/lti-deep-link').DeepLinkState>(
      'deep-link',
      stateId,
      binding,
      { consume: false }
    );
    expect(state).toMatchObject({
      classroomId,
      linkId,
      claims: { returnUrl: RETURN_URL, acceptMultiple: true, data: 'opaque-1' },
    });
    expect(state!.frameStateId).toBeUndefined();
    expect(await launch.readState('deep-link', stateId, 'x'.repeat(43), { consume: false })).toBeNull();
  });

  it("refuses a Learner's request, and leads nowhere for an unlinked course or a return URL off the pinned host", async () => {
    expect(where((await deepLinkLaunch({ roles: [ROLE('Learner')] })).response)).toBe(
      '/lti/notice?reason=refused'
    );
    expect(where((await deepLinkLaunch({ contextId: 'canvas-unlinked' })).response)).toBe(
      '/lti/notice?reason=not_set_up'
    );
    expect(
      where(
        (await deepLinkLaunch({ returnUrl: 'https://other.instructure.com/courses/1/dl' }))
          .response
      )
    ).toBe('/lti/notice?reason=not_set_up');
    expect(where((await deepLinkLaunch({ acceptTypes: ['file'] })).response)).toBe(
      '/lti/notice?reason=refused'
    );
    expect(where((await deepLinkLaunch({ data: { not: 'a string' } })).response)).toBe(
      '/lti/notice?reason=refused'
    );
  });

  it('uses its nonce once', async () => {
    const jar = new Jar();
    const { state, nonce } = await h.login(jar, install);
    const token = await request(nonce);
    expect((await h.post(jar, state, token)).status).toBe(303);
    const again = await h.post(jar, state, token);
    expect(where(again)).toMatch(/^\/lti\/notice/);
  });

  it('inside the frame: a new tab plus Finish; the tab gets the picker naming the frame’s state', async () => {
    const { jar, response } = await deepLinkLaunch({}, { 'sec-fetch-dest': 'iframe' });
    expect(response.status).toBe(200);
    expect(response.headers.get('content-security-policy')).toContain(
      `frame-ancestors https://${TENANT}`
    );
    const html = await response.text();
    const handoff = /name="handoff" value="([^"]+)"/.exec(html)![1]!;
    const frameStateId = /action="\/lti\/deep-link-finish">\s*<input type="hidden" name="state" value="([^"]+)"/.exec(
      html
    )![1]!;
    // The frame's state is bound to the frame's own ticket cookie.
    const frameBinding = decodeURIComponent(jar.get('classmoji.lti_ticket')!);
    expect(
      await launch.readState('deep-link', frameStateId, frameBinding, { consume: false })
    ).toMatchObject({ classroomId, linkId });

    const tab = new Jar();
    const resumed = tab.take(
      await handlers.handleLtiResume(
        new Request(`${WEBAPP}/lti/resume`, {
          method: 'POST',
          headers: {
            'content-type': 'application/x-www-form-urlencoded',
            'sec-fetch-site': 'same-origin',
          },
          body: new URLSearchParams({ handoff }).toString(),
        })
      )
    );
    const next = /url=([^"]+)"/.exec(await resumed.text())![1]!;
    expect(next).toMatch(/^\/lti\/deep-link\?state=/);
    const tabState = await launch.readState<import('@classmoji/services/lti-deep-link').DeepLinkState>(
      'deep-link',
      new URL(next, WEBAPP).searchParams.get('state'),
      decodeURIComponent(tab.get('classmoji.lti_ticket')!),
      { consume: false }
    );
    expect(tabState).toMatchObject({ classroomId, linkId, frameStateId });
  });

  it("lists the class's pages, drafts marked, and resolves picks in that class only", async () => {
    const items = await deepLink.deepLinkItems(classroomId);
    expect(items.pages.map(p => [p.id, p.draft])).toEqual(
      expect.arrayContaining([
        [pages.published, false],
        [pages.draft, true],
      ])
    );
    expect(items.pages.map(p => p.id)).not.toContain(pages.elsewhere);
    const ok = await deepLink.resolvePicks(
      classroomId,
      { pageIds: [pages.published!], quizIds: [] },
      false
    );
    expect(ok).toMatchObject({ pages: [{ id: pages.published }] });
    expect(
      await deepLink.resolvePicks(classroomId, { pageIds: [pages.elsewhere!], quizIds: [] }, true)
    ).toEqual({ refused: 'unknown_item' });
    expect(
      await deepLink.resolvePicks(
        classroomId,
        { pageIds: [pages.published!, pages.draft!], quizIds: [] },
        false
      )
    ).toEqual({ refused: 'too_many' });
    expect(await deepLink.resolvePicks(classroomId, { pageIds: [], quizIds: [] }, true)).toEqual({
      refused: 'none_picked',
    });
  });

  it('signs the response with the tool key for the request’s platform and deployment', async () => {
    const { jar, response } = await deepLinkLaunch({ data: 'opaque-2' });
    const state = await launch.readState<import('@classmoji/services/lti-deep-link').DeepLinkState>(
      'deep-link',
      new URL(where(response), WEBAPP).searchParams.get('state'),
      decodeURIComponent(jar.get('classmoji.lti_ticket')!),
      { consume: false }
    );
    const items = deepLink.contentItems(
      { pages: [{ id: pages.published!, title: 'Page published', draft: false }], quizzes: [] },
      `${WEBAPP}/lti/launch`
    );
    const jwt = (await deepLink.signDeepLinkResponse({ claims: state!.claims, items }))!;
    const [header64, payload64, signature64] = jwt.split('.');
    const header = JSON.parse(Buffer.from(header64!, 'base64url').toString());
    const row = await db.ltiToolKey.findUniqueOrThrow({ where: { kid: header.kid } });
    const publicKey = createPublicKey({ key: row.public_jwk as never, format: 'jwk' });
    expect(
      verify(
        'RSA-SHA256',
        Buffer.from(`${header64}.${payload64}`),
        publicKey,
        Buffer.from(signature64!, 'base64url')
      )
    ).toBe(true);
    const payload = JSON.parse(Buffer.from(payload64!, 'base64url').toString());
    expect(payload).toMatchObject({
      iss: install.clientId,
      aud: install.platform.issuer,
      [`${LTI}deployment_id`]: install.deploymentId,
      [`${LTI}message_type`]: 'LtiDeepLinkingResponse',
      [`${LTI}version`]: '1.3.0',
      [`${DL}data`]: 'opaque-2',
      [`${DL}content_items`]: [
        {
          type: 'ltiResourceLink',
          title: 'Page published',
          url: `${WEBAPP}/lti/launch`,
          custom: { page_id: pages.published },
        },
      ],
    });
    expect(payload.exp - payload.iat).toBe(300);
    expect(typeof payload.nonce).toBe('string');
  });

  it('leads nowhere once the course link is disabled, or for a platform changed since', async () => {
    const { jar, response } = await deepLinkLaunch();
    const state = (await launch.readState<import('@classmoji/services/lti-deep-link').DeepLinkState>(
      'deep-link',
      new URL(where(response), WEBAPP).searchParams.get('state'),
      decodeURIComponent(jar.get('classmoji.lti_ticket')!),
      { consume: false }
    ))!;
    expect(await deepLink.deepLinkTarget(state.claims)).toEqual({ linkId, classroomId });
    expect(
      await deepLink.deepLinkTarget({ ...state.claims, platformStamp: state.claims.platformStamp + 1 })
    ).toBeNull();
    expect(
      await deepLink.signDeepLinkResponse({
        claims: { ...state.claims, platformStamp: state.claims.platformStamp + 1 },
        items: [],
      })
    ).toBeNull();
    await db.ltiCourseLink.update({ where: { id: linkId }, data: { disabled_at: new Date() } });
    try {
      expect(await deepLink.deepLinkTarget(state.claims)).toBeNull();
    } finally {
      await db.ltiCourseLink.update({ where: { id: linkId }, data: { disabled_at: null } });
    }
  });

  it('pins the return URL to the install: its proof host, its API origin, or the tenant', () => {
    const install = { api_origin: 'https://a.instructure.com', proof_launch: { host: 'B.example' } };
    expect(deepLink.returnUrlPinned('https://a.instructure.com/x', install, null)).toBe(true);
    expect(deepLink.returnUrlPinned('https://b.example/x', install, null)).toBe(true);
    expect(deepLink.returnUrlPinned('https://t.example/x', install, 't.example')).toBe(true);
    expect(deepLink.returnUrlPinned('https://c.example/x', install, null)).toBe(false);
    expect(deepLink.returnUrlPinned('http://a.instructure.com/x', install, null)).toBe(false);
  });
});
