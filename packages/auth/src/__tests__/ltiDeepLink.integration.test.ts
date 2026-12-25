/**
 * LTI Deep Linking through the real launch handler and the real services, on
 * a real database:
 *
 *  - a deep linking request is read on its own path: a Learner's is refused,
 *    one on a course no class is linked to, from another tenant than the
 *    install's, or whose return URL is on another host than the install
 *    pinned, leads nowhere; its nonce is used once;
 *  - in a top-level window it opens the picker bound to the browser's ticket
 *    cookie; inside the LMS page's frame it offers a new tab plus "Finish",
 *    keeping the frame's own state, and the new tab gets the picker's state
 *    (naming the frame's);
 *  - the picks (pages, slide decks, quiz assignments) are looked up in the
 *    request's class only, and each item names its target by slug where it
 *    has one;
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

// Quizzes show in the picker here (the classroom's plan and the quiz runtime
// are outside this test).
vi.mock('../../../services/src/classmoji/entitlement.service.ts', async importOriginal => ({
  ...(await importOriginal<
    typeof import('../../../services/src/classmoji/entitlement.service.ts')
  >()),
  quizzesVisible: vi.fn(async () => true),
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
  const decks: Record<string, string> = {};
  const quizzes: Record<string, string> = {};
  const handIns: Record<string, string> = {};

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
    for (const [key, classroom_id, is_draft, slug] of [
      ['published', classroomId, false, null],
      ['draft', classroomId, true, null],
      ['slugged', classroomId, false, 'week-1-notes'],
      ['elsewhere', otherClassroomId, false, null],
    ] as const) {
      const page = await db.page.create({
        data: {
          classroom_id,
          title: `Page ${key}`,
          slug,
          content_path: `pages/${key}`,
          created_by: owner.id,
          is_draft,
        },
      });
      pages[key] = page.id;
    }
    for (const [key, classroom_id, is_draft] of [
      ['published', classroomId, false],
      ['draft', classroomId, true],
      ['elsewhere', otherClassroomId, false],
    ] as const) {
      const deck = await db.slide.create({
        data: {
          classroom_id,
          title: `Deck ${key}`,
          slug: `deck-${key}`,
          content_path: `slides/deck-${key}`,
          created_by: owner.id,
          is_draft,
        },
      });
      decks[key] = deck.id;
    }
    // Quiz assignments: one whose slug is the class's only, two sharing one
    // (named by quiz id), one in the other class.
    for (const [key, classroom_id, slug] of [
      ['unique', classroomId, 'quiz-one'],
      ['shared-a', classroomId, 'quiz-twin'],
      ['shared-b', classroomId, 'quiz-twin'],
      ['elsewhere', otherClassroomId, 'quiz-one'],
    ] as const) {
      const module = await db.module.create({
        data: { classroom_id, title: `Module ${key}` },
      });
      const quiz = await db.quiz.create({
        data: { classroom_id, name: `Quiz ${key}`, rubric_prompt: 'r' },
      });
      await db.assignment.create({
        data: {
          module_id: module.id,
          type: 'QUIZ',
          quiz_id: quiz.id,
          title: `Quiz ${key}`,
          slug,
          is_published: true,
        },
      });
      quizzes[key] = quiz.id;
    }
    // File upload assignments: a slug of its own, one a quiz shares, a draft,
    // and another class's.
    for (const [key, classroom_id, slug, is_published] of [
      ['own', classroomId, 'essay-one', true],
      ['shared', classroomId, 'quiz-twin', true],
      ['draft', classroomId, 'essay-draft', false],
      ['elsewhere', otherClassroomId, 'essay-elsewhere', true],
    ] as const) {
      const module = await db.module.create({
        data: { classroom_id, title: `Hand-in module ${key}` },
      });
      const row = await db.assignment.create({
        data: {
          module_id: module.id,
          type: 'SUBMISSION',
          title: `Hand-in ${key}`,
          slug,
          is_published,
        },
      });
      handIns[key] = row.id;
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
    const { state, nonce } = await h.login(jar, install, {}, headers);
    const token = await request(nonce, o);
    const response = await h.post(jar, state, token, headers);
    return { jar, response, token, state };
  }

  const where = (response: Response) => response.headers.get('location') ?? '';
  const { ticketPerson } = await import('../lti/cookies.ts');
  /** Whose the requests are, as a ticket cookie says it. */
  let person: string;
  beforeAll(() => {
    person = ticketPerson({ platformId: install.platform.id, sub: 'dl-teacher' });
  });

  it('opens the picker in a top-level window, its state bound to the ticket cookie', async () => {
    const { jar, response } = await deepLinkLaunch({ data: 'opaque-1' });
    expect(response.status).toBe(303);
    expect(where(response)).toMatch(/^\/lti\/deep-link\?state=/);
    const stateId = new URL(where(response), WEBAPP).searchParams.get('state')!;
    const binding = jar.binding()!;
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
    // Whose request it is, for the picker to end another person's tickets.
    expect(state!.person).toBe(person);
    // MUTATION: name it as a launch that waits on no page → this fails.
    expect(jar.ticketNames()).toEqual([expect.stringMatching(/^classmoji\.lti_ticket\.[0-9a-f]$/)]);
    expect(
      await launch.readState('deep-link', stateId, 'x'.repeat(43), { consume: false })
    ).toBeNull();
  });

  it("refuses a Learner's request, and leads nowhere for an unlinked course or a return URL off the pinned host", async () => {
    expect(where((await deepLinkLaunch({ roles: [ROLE('Learner')] })).response)).toBe(
      '/lti/notice?reason=deep_link_learner'
    );
    expect(where((await deepLinkLaunch({ contextId: 'canvas-unlinked' })).response)).toBe(
      '/lti/notice?reason=deep_link_not_set_up'
    );
    expect(
      where(
        (await deepLinkLaunch({ returnUrl: 'https://other.instructure.com/courses/1/dl' })).response
      )
    ).toBe('/lti/notice?reason=deep_link_wrong_address');
    expect(where((await deepLinkLaunch({ acceptTypes: ['file'] })).response)).toBe(
      '/lti/notice?reason=deep_link_unsupported'
    );
    // A request Classmoji cannot read: a return URL missing, not https or over
    // 2048 characters, or a `data` it cannot echo.
    expect(where((await deepLinkLaunch({ data: { not: 'a string' } })).response)).toBe(
      '/lti/notice?reason=deep_link_unreadable'
    );
    for (const returnUrl of ['', `http://${TENANT}/dl`, `${RETURN_URL}?${'a'.repeat(2048)}`]) {
      expect(where((await deepLinkLaunch({ returnUrl })).response)).toBe(
        '/lti/notice?reason=deep_link_unreadable'
      );
    }
  });

  it('an install not approved or switched off leads nowhere, said as such', async () => {
    const { jar, response } = await deepLinkLaunch();
    const state = (await launch.readState<
      import('@classmoji/services/lti-deep-link').DeepLinkState
    >('deep-link', new URL(where(response), WEBAPP).searchParams.get('state'), jar.binding()!, {
      consume: false,
    }))!;
    const before = await db.ltiInstall.findUniqueOrThrow({ where: { id: install.id } });
    // Logged in first: the login step reads the install too.
    const jar2 = new Jar();
    const login = await h.login(jar2, install);
    const token = await request(login.nonce);
    await db.ltiInstall.update({ where: { id: install.id }, data: { approved_at: null } });
    try {
      expect(await deepLink.deepLinkTarget(state.claims)).toEqual({ refused: 'not_approved' });
      expect(where(await h.post(jar2, login.state, token))).toBe(
        '/lti/notice?reason=deep_link_not_approved'
      );
    } finally {
      await db.ltiInstall.update({
        where: { id: install.id },
        data: { approved_at: before.approved_at },
      });
    }
  });

  it('an install not yet proven asks for Classmoji to be opened from the course; one switched off does not', async () => {
    const { jar, response } = await deepLinkLaunch();
    const state = (await launch.readState<
      import('@classmoji/services/lti-deep-link').DeepLinkState
    >('deep-link', new URL(where(response), WEBAPP).searchParams.get('state'), jar.binding()!, {
      consume: false,
    }))!;
    const before = await db.ltiInstall.findUniqueOrThrow({ where: { id: install.id } });
    await db.ltiInstall.update({ where: { id: install.id }, data: { proven_at: null } });
    try {
      expect(await deepLink.deepLinkTarget(state.claims)).toEqual({ refused: 'not_proven' });
      expect(deepLink.DEEP_LINK_TARGET_NOTICES.not_proven).toBe('deep_link_not_proven');
      await db.ltiInstall.update({ where: { id: install.id }, data: { disabled_at: new Date() } });
      expect(await deepLink.deepLinkTarget(state.claims)).toEqual({ refused: 'not_approved' });
    } finally {
      await db.ltiInstall.update({
        where: { id: install.id },
        data: { proven_at: before.proven_at, disabled_at: before.disabled_at },
      });
    }
    // No install at all for the deployment: not on, with nothing to open.
    expect(await deepLink.deepLinkTarget({ ...state.claims, deploymentId: 'dep-none' })).toEqual({
      refused: 'not_approved',
    });
  });

  it("inside the frame, a refusal is a notice the login's own page shows, and no other address", async () => {
    const framed = { 'sec-fetch-dest': 'iframe' };
    const other = await h.createInstall(install.platform, {
      registeredBy: (await h.createUser('Other school')).id,
      clientId: install.clientId,
      tenant: 'other-school.instructure.com',
    });
    for (const [o, title] of [
      [{ roles: [ROLE('Learner')] }, 'Only instructors add items'],
      [{ contextId: 'canvas-unlinked' }, 'This course isn&#39;t linked to a class'],
    ] as [Parameters<typeof request>[1], string][]) {
      const { response } = await deepLinkLaunch(o, framed);
      expect(response.status).toBe(200);
      expect(response.headers.get('location')).toBeNull();
      expect(response.headers.get('content-security-policy')).toContain(
        `frame-ancestors https://${TENANT}`
      );
      expect(response.headers.get('content-security-policy')).not.toContain('other-school');
      expect(await response.text()).toContain(title);
    }
    await db.ltiInstall.delete({ where: { id: other.id } });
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
    const frameStateId =
      /action="\/lti\/deep-link-finish">\s*<input type="hidden" name="state" value="([^"]+)"/.exec(
        html
      )![1]!;
    // The frame's state is bound to the frame's own ticket cookie.
    const frameBinding = jar.binding()!;
    expect(
      await launch.readState('deep-link', frameStateId, frameBinding, { consume: false })
    ).toMatchObject({ classroomId, linkId });

    const tab = new Jar();
    const own = await tab.addTicket(person);
    const others = await tab.addTicket(
      ticketPerson({ platformId: install.platform.id, sub: 'other' })
    );
    const resumed = tab.take(
      await handlers.handleLtiResume(
        new Request(`${WEBAPP}/lti/resume`, {
          method: 'POST',
          headers: {
            cookie: tab.header(),
            'content-type': 'application/x-www-form-urlencoded',
            'sec-fetch-site': 'same-origin',
          },
          body: new URLSearchParams({ handoff }).toString(),
        })
      )
    );
    const next = /url=([^"]+)"/.exec(await resumed.text())![1]!;
    expect(next).toMatch(/^\/lti\/deep-link\?state=/);
    const tabState = await launch.readState<
      import('@classmoji/services/lti-deep-link').DeepLinkState
    >('deep-link', new URL(next, WEBAPP).searchParams.get('state'), tab.binding()!, {
      consume: false,
    });
    expect(tabState).toMatchObject({ classroomId, linkId, frameStateId, person });
    // Their own tickets stay in the tab, another person's end.
    expect(tab.ticketNames()).toContain(own);
    expect(tab.ticketNames()).not.toContain(others);
  });

  // MUTATION: answer no notice for a framed Finish without the ticket cookie → this fails.
  it('inside the frame, Finish from a browser that kept no ticket cookie says so in the frame', async () => {
    const { jar, response } = await deepLinkLaunch({}, { 'sec-fetch-dest': 'iframe' });
    const frameStateId =
      /action="\/lti\/deep-link-finish">\s*<input type="hidden" name="state" value="([^"]+)"/.exec(
        await response.text()
      )![1]!;
    const finish = (headers: Record<string, string>, stateId = frameStateId) =>
      handlers.deepLinkFinishWithoutTicket(
        new Request(`${WEBAPP}/lti/deep-link-finish`, { method: 'POST', headers }),
        stateId
      );
    const framed = { 'sec-fetch-dest': 'iframe', 'sec-fetch-site': 'same-origin' };
    const said = await finish(framed);
    expect(said!.status).toBe(200);
    expect(said!.headers.get('location')).toBeNull();
    expect(said!.headers.get('content-security-policy')).toContain(
      `frame-ancestors https://${TENANT}`
    );
    expect(await said!.text()).toContain(
      'Your browser couldn&#39;t finish adding this. Add it from Chrome, Firefox or a newer Safari.'
    );
    // Not for a request with the frame's ticket cookie, one outside the frame,
    // or a state no framed request made.
    expect(await finish({ ...framed, cookie: jar.header() })).toBeNull();
    expect(await finish({ 'sec-fetch-site': 'same-origin' })).toBeNull();
    expect(await finish(framed, 'x'.repeat(32))).toBeNull();
  });

  // MUTATION: drop the signed frame claims from Finish, or answer a late
  // Finish with the unframed notice → this fails.
  it("inside the frame, a Finish whose state is gone gets the expired notice in that request's frame", async () => {
    const { response } = await deepLinkLaunch({}, { 'sec-fetch-dest': 'iframe' });
    const html = await response.text();
    const finishForm = /<form method="post" action="\/lti\/deep-link-finish">[\s\S]*?<\/form>/.exec(
      html
    )![0];
    const frame = /name="frame" value="([^"]+)"/.exec(finishForm)![1]!.replace(/&amp;/g, '&');
    const late = (headers: Record<string, string>, value: string | null = frame) =>
      handlers.deepLinkFinishExpired(
        new Request(`${WEBAPP}/lti/deep-link-finish`, { method: 'POST', headers }),
        value
      );
    const framed = { 'sec-fetch-dest': 'iframe', 'sec-fetch-site': 'same-origin' };
    const said = await late(framed);
    expect(said!.status).toBe(200);
    expect(said!.headers.get('location')).toBeNull();
    expect(said!.headers.get('content-security-policy')).toContain(
      `frame-ancestors https://${TENANT}`
    );
    expect(await said!.text()).toContain('This launch expired');
    // Not outside the frame, and not for claims this site did not sign.
    expect(await late({ 'sec-fetch-site': 'same-origin' })).toBeNull();
    expect(await late(framed, `${frame.slice(0, -2)}xx`)).toBeNull();
    expect(await late(framed, null)).toBeNull();
  });

  const none = { pageIds: [], deckIds: [], quizIds: [], handInIds: [] };

  it("lists the class's pages, decks and quizzes, drafts marked, and resolves picks in that class only", async () => {
    const items = await deepLink.deepLinkItems(classroomId);
    expect(items.pages.map(p => [p.id, p.draft])).toEqual(
      expect.arrayContaining([
        [pages.published, false],
        [pages.draft, true],
      ])
    );
    expect(items.pages.map(p => p.id)).not.toContain(pages.elsewhere);
    expect(items.capped).toEqual([]);
    expect(items.decks.map(d => [d.id, d.draft])).toEqual([
      [decks.draft, true],
      [decks.published, false],
    ]);
    expect(items.quizzes.map(q => q.id).sort()).toEqual(
      [quizzes.unique, quizzes['shared-a'], quizzes['shared-b']].sort()
    );
    const ok = await deepLink.resolvePicks(
      classroomId,
      { ...none, pageIds: [pages.published!] },
      false
    );
    expect(ok).toMatchObject({ pages: [{ id: pages.published }] });
    expect(
      await deepLink.resolvePicks(classroomId, { ...none, pageIds: [pages.elsewhere!] }, true)
    ).toEqual({ refused: 'unknown_item' });
    expect(
      await deepLink.resolvePicks(
        classroomId,
        { ...none, pageIds: [pages.published!, pages.draft!] },
        false
      )
    ).toEqual({ refused: 'too_many' });
    expect(await deepLink.resolvePicks(classroomId, none, true)).toEqual({
      refused: 'none_picked',
    });
  });

  it('lists the first DEEP_LINK_LIST_MAX pages by title and names a list the class has more for', async () => {
    const author = await h.createUser('Deep link many pages');
    const big = await h.createClassroom(author.id);
    const count = deepLink.DEEP_LINK_LIST_MAX + 1;
    await db.page.createMany({
      data: Array.from({ length: count }, (_, i) => ({
        classroom_id: big.id,
        title: `Item ${String(i).padStart(4, '0')}`,
        content_path: `pages/many-${i}`,
        created_by: author.id,
      })),
    });
    const items = await deepLink.deepLinkItems(big.id);
    expect(items.capped).toEqual(['pages']);
    expect(items.pages).toHaveLength(deepLink.DEEP_LINK_LIST_MAX);
    const titles = items.pages.map(p => p.title);
    expect(titles[0]).toBe('Item 0000');
    expect(titles.at(-1)).toBe(`Item ${String(deepLink.DEEP_LINK_LIST_MAX - 1).padStart(4, '0')}`);
  });

  it("refuses another class's deck or quiz picked in this class's request", async () => {
    expect(
      await deepLink.resolvePicks(classroomId, { ...none, deckIds: [decks.elsewhere!] }, true)
    ).toEqual({ refused: 'unknown_item' });
    expect(
      await deepLink.resolvePicks(classroomId, { ...none, quizIds: [quizzes.elsewhere!] }, true)
    ).toEqual({ refused: 'unknown_item' });
    // Mixed with one of its own, still refused whole.
    expect(
      await deepLink.resolvePicks(
        classroomId,
        { ...none, deckIds: [decks.published!, decks.elsewhere!] },
        true
      )
    ).toEqual({ refused: 'unknown_item' });
  });

  it('names each item by slug where it has one, so a copied class resolves it', async () => {
    const picked = await deepLink.resolvePicks(
      classroomId,
      {
        pageIds: [pages.slugged!, pages.published!],
        deckIds: [decks.published!],
        quizIds: [quizzes.unique!, quizzes['shared-a']!],
        handInIds: [handIns.own!, handIns.shared!],
      },
      true
    );
    if ('refused' in picked) throw new Error(picked.refused);
    expect(deepLink.contentItems(picked, `${WEBAPP}/lti/launch`).map(item => item.custom)).toEqual([
      { page: 'week-1-notes' },
      { page_id: pages.published },
      { deck: 'deck-published' },
      { assignment: 'quiz-one' },
      // A slug two of the class's assignments share names neither.
      { quiz_id: quizzes['shared-a'] },
      { assignment: 'essay-one' },
      { assignment: handIns.shared },
    ]);
  });

  it('lists file upload assignments, drafts marked, and refuses another class’s', async () => {
    const items = await deepLink.deepLinkItems(classroomId);
    expect(items.handIns.map(a => [a.id, a.draft])).toEqual([
      [handIns.draft, true],
      [handIns.own, false],
      [handIns.shared, false],
    ]);
    expect(
      await deepLink.resolvePicks(classroomId, { ...none, handInIds: [handIns.elsewhere!] }, true)
    ).toEqual({ refused: 'unknown_item' });
  });

  it('signs the response with the tool key for the request’s platform and deployment', async () => {
    const { jar, response } = await deepLinkLaunch({ data: 'opaque-2' });
    const state = await launch.readState<import('@classmoji/services/lti-deep-link').DeepLinkState>(
      'deep-link',
      new URL(where(response), WEBAPP).searchParams.get('state'),
      jar.binding()!,
      { consume: false }
    );
    const items = deepLink.contentItems(
      {
        pages: [
          {
            id: pages.published!,
            title: 'Page published',
            draft: false,
            custom: { page_id: pages.published! },
          },
        ],
        decks: [],
        quizzes: [],
        handIns: [],
      },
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
    // Exactly these claims: nothing more reaches the platform.
    expect(Object.keys(payload).sort()).toEqual(
      [
        'iss',
        'aud',
        'iat',
        'exp',
        'nonce',
        'jti',
        `${LTI}deployment_id`,
        `${LTI}message_type`,
        `${LTI}version`,
        `${DL}content_items`,
        `${DL}data`,
      ].sort()
    );
    expect(Object.keys(header).sort()).toEqual(['alg', 'kid', 'typ']);
  });

  it('leads nowhere once the course link is disabled, for a platform changed since, or another tenant', async () => {
    const { jar, response } = await deepLinkLaunch();
    const state = (await launch.readState<
      import('@classmoji/services/lti-deep-link').DeepLinkState
    >('deep-link', new URL(where(response), WEBAPP).searchParams.get('state'), jar.binding()!, {
      consume: false,
    }))!;
    expect(await deepLink.deepLinkTarget(state.claims)).toEqual({ linkId, classroomId });
    expect(
      await deepLink.deepLinkTarget({
        ...state.claims,
        platformStamp: state.claims.platformStamp + 1,
      })
    ).toEqual({ refused: 'changed' });
    // Another tenant of the multi-tenant platform, its return URL still on the
    // install's pinned API origin: the tenant alone refuses it.
    expect(
      await deepLink.deepLinkTarget({ ...state.claims, tenant: 'other.instructure.com' })
    ).toEqual({ refused: 'wrong_address' });
    expect(
      await deepLink.signDeepLinkResponse({
        claims: { ...state.claims, platformStamp: state.claims.platformStamp + 1 },
        items: [],
      })
    ).toBeNull();
    await db.ltiCourseLink.update({ where: { id: linkId }, data: { disabled_at: new Date() } });
    try {
      expect(await deepLink.deepLinkTarget(state.claims)).toEqual({ refused: 'no_link' });
    } finally {
      await db.ltiCourseLink.update({ where: { id: linkId }, data: { disabled_at: null } });
    }
  });

  it('pins the return URL to the install: its proof host, its API origin, or the tenant', () => {
    const install = {
      api_origin: 'https://a.instructure.com',
      proof_launch: { host: 'B.example' },
    };
    expect(deepLink.returnUrlPinned('https://a.instructure.com/x', install, null)).toBe(true);
    expect(deepLink.returnUrlPinned('https://b.example/x', install, null)).toBe(true);
    expect(deepLink.returnUrlPinned('https://t.example/x', install, 't.example')).toBe(true);
    expect(deepLink.returnUrlPinned('https://c.example/x', install, null)).toBe(false);
    expect(deepLink.returnUrlPinned('http://a.instructure.com/x', install, null)).toBe(false);
  });
});
