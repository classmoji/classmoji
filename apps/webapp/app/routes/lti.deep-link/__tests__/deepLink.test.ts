/**
 * LTI Deep Linking's three webapp routes, with the services stood in:
 *
 *  - the picker (/lti/deep-link) lists the class's items only for its
 *    accepted OWNER or TEACHER with a full session of their own, in a class
 *    open to their changes; an ASSISTANT or STUDENT, View as, an archived or
 *    example class and a class read-only for the role are refused, each with
 *    its own sentence, and recorded; a signed-out visitor is asked to sign in,
 *    the state id waiting in a cookie, not in the sign-in's address;
 *  - the picks (/lti/deep-link-response) are taken from a same-origin post
 *    only, through the same gate, used once; a top-level request is answered
 *    with the signed response form and one audit row (ids and counts), a
 *    framed one stores the picks for the frame's state and writes no row;
 *  - the frame's Finish (/lti/deep-link-finish) posts the picks inside the
 *    frame, checking the person who picked again, with one audit row for them;
 *    one frame's Finish never reads another frame's state or picks.
 *
 * The picker lists the first `DEEP_LINK_LIST_MAX` items of each kind and says
 * so under a list the class has more for.
 */

import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({
  getAuthSession: vi.fn(),
  findClassroomRole: vi.fn(),
  recordRefusal: vi.fn(),
  classroom: vi.fn(),
  user: vi.fn(),
  readState: vi.fn(),
  storeStateAt: vi.fn(),
  dropState: vi.fn(),
  deepLinkItems: vi.fn(),
  deepLinkTarget: vi.fn(),
  resolvePicks: vi.fn(),
  sign: vi.fn(),
  audit: vi.fn(),
  binding: vi.fn(),
  frameOrigins: vi.fn(),
  noTicket: vi.fn(),
  lateFinish: vi.fn(),
  loaderData: null as unknown,
}));

vi.mock('react-router', async importOriginal => ({
  ...(await importOriginal<typeof import('react-router')>()),
  useLoaderData: () => m.loaderData,
}));

vi.mock('@classmoji/auth/server', () => ({ getAuthSession: m.getAuthSession }));
vi.mock('@classmoji/auth/classroom-role', async importOriginal => ({
  ...(await importOriginal<typeof import('@classmoji/auth/classroom-role')>()),
  findClassroomRole: m.findClassroomRole,
}));
vi.mock('@classmoji/auth/refusal-audit', () => ({
  recordMemberOrNonMemberRefusal: m.recordRefusal,
}));
vi.mock('@classmoji/database', () => ({
  default: () => ({ classroom: { findUnique: m.classroom }, user: { findUnique: m.user } }),
}));
vi.mock('@classmoji/services/lti-launch', () => ({
  readState: m.readState,
  storeStateAt: m.storeStateAt,
  dropState: m.dropState,
  STATE_TTL_MS: 600_000,
  // What ties a ticket cookie to a state id (`cookies.ts` reads them).
  bindingMark: (binding: string) => binding.slice(0, 8),
  stateMark: (id: string) => id.slice(0, 8),
}));
vi.mock('@classmoji/services/lti-deep-link', () => ({
  DEEP_LINK_MAX_ITEMS: 20,
  DEEP_LINK_LIST_MAX: 500,
  DEEP_LINK_TARGET_NOTICES: {
    not_approved: 'deep_link_not_approved',
    not_proven: 'deep_link_not_proven',
    changed: 'deep_link_refused',
    wrong_address: 'deep_link_wrong_address',
    no_link: 'deep_link_not_set_up',
  },
  deepLinkItems: m.deepLinkItems,
  deepLinkTarget: m.deepLinkTarget,
  resolvePicks: m.resolvePicks,
  contentItems: (picked: { pages: { custom: unknown }[] }) =>
    picked.pages.map(p => ({ custom: p.custom })),
  signDeepLinkResponse: m.sign,
}));
vi.mock('@classmoji/services/lti', () => ({
  ltiToolUrls: () => ({ targetLinkUrl: 'https://app.classmoji.test/lti/launch' }),
}));
vi.mock('~/utils/helpers', () => ({ addClassroomAuditLog: m.audit }));
vi.mock('@classmoji/auth/lti', async () => {
  const pages = await import('../../../../../../packages/auth/src/lti/framePages.ts');
  const cookies = await import('../../../../../../packages/auth/src/lti/cookies.ts');
  const { sameOriginPost } = await import('../../../../../../packages/auth/src/lti/crossSite.ts');
  return {
    ticketBinding: m.binding,
    deepLinkFinishWithoutTicket: m.noTicket,
    deepLinkFinishExpired: m.lateFinish,
    deepLinkFrameOrigins: m.frameOrigins,
    deepLinkResponsePage: pages.deepLinkResponsePage,
    noticePage: pages.noticePage,
    sameOriginPost,
    expiredPickerStateCookie: cookies.expiredPickerStateCookie,
    pickerStateCookie: cookies.pickerStateCookie,
    pickerStateCookieName: cookies.pickerStateCookieName,
    readCookie: cookies.readCookie,
    staleTicketCookies: cookies.staleTicketCookies,
  };
});

const picker = await import('../route.tsx');
const response = await import('../../lti.deep-link-response/route.ts');
const finish = await import('../../lti.deep-link-finish/route.ts');
const { routerArgs } = await import('../../../__tests__/support/routerUrl.ts');

const APP = 'https://app.classmoji.test';
const RETURN_URL = 'https://school.instructure.com/courses/1/deep_linking_response';
const STATE = {
  classroomId: 'class-1',
  linkId: 'link-1',
  person: 'tess',
  claims: { returnUrl: RETURN_URL, acceptMultiple: true, contextTitle: 'Course' },
};
const PAGE = {
  id: 'page-1',
  title: 'Week 1',
  draft: false,
  custom: { page: 'week-1' },
};
const PICKED = { pages: [PAGE], decks: [], quizzes: [], handIns: [] };

const settle = async <T>(run: () => Promise<T>) => {
  try {
    return await run();
  } catch (thrown) {
    if (thrown instanceof Response) return thrown;
    throw thrown;
  }
};

const post = (path: string, body: Record<string, string | string[]>, site = 'same-origin') => {
  const form = new URLSearchParams();
  for (const [key, value] of Object.entries(body)) {
    for (const v of [value].flat()) form.append(key, v);
  }
  return new Request(`${APP}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', 'sec-fetch-site': site },
    body: form.toString(),
  });
};

beforeEach(() => {
  vi.clearAllMocks();
  m.binding.mockReturnValue('binding-1');
  m.readState.mockResolvedValue(STATE);
  m.getAuthSession.mockResolvedValue({ userId: 'teacher-1', session: { session: {} } });
  m.findClassroomRole.mockResolvedValue('TEACHER');
  m.classroom.mockResolvedValue({
    status: 'ACTIVE',
    is_archived: false,
    is_example: false,
  });
  m.user.mockResolvedValue({ email: 't@school.edu', emailVerified: true, name: 'Tess' });
  m.deepLinkItems.mockResolvedValue({ ...PICKED, capped: [] });
  m.deepLinkTarget.mockResolvedValue({
    linkId: 'link-1',
    classroomId: 'class-1',
  });
  m.resolvePicks.mockResolvedValue(PICKED);
  m.sign.mockResolvedValue('signed.jwt.value');
  m.frameOrigins.mockResolvedValue(['https://school.instructure.com']);
});

describe('the picker', () => {
  type Loaded = {
    data: { view: string; text?: string };
    init: ResponseInit | null;
  };
  const loadAt = (path: string, cookie?: string) =>
    settle(() =>
      picker.loader(
        routerArgs(`${APP}${path}`, cookie ? { headers: { cookie } } : undefined) as never
      )
    ) as Promise<Loaded | Response>;
  const load = () => loadAt('/lti/deep-link?state=s1') as Promise<Loaded>;
  const view = async () => (await load()).data.view;

  it('lists the class’s items for an accepted OWNER or TEACHER', async () => {
    for (const role of ['OWNER', 'TEACHER']) {
      m.findClassroomRole.mockResolvedValue(role);
      expect(await view()).toBe('pick');
    }
    expect(m.findClassroomRole).toHaveBeenCalledWith({
      userId: 'teacher-1',
      classroomId: 'class-1',
      acceptedOnly: true,
    });
    expect(m.deepLinkItems).toHaveBeenCalledWith('class-1');
    expect(m.recordRefusal).not.toHaveBeenCalled();
  });

  it('sends an account with registration left to do there and back, and lists nothing', async () => {
    for (const user of [
      { email: 't@school.edu', emailVerified: false, name: 'Tess' },
      { email: 't@school.edu', emailVerified: true, name: '' },
    ]) {
      m.user.mockResolvedValue(user);
      const sent = (await loadAt('/lti/deep-link?state=s1')) as Response;
      expect(sent.headers.get('Location')).toBe('/registration?next=%2Flti%2Fdeep-link');
      expect(sent.headers.get('Set-Cookie')).toContain('s1');
    }
    expect(m.deepLinkItems).not.toHaveBeenCalled();
    expect(m.recordRefusal).not.toHaveBeenCalled();
    // The picks and the frame's Finish take nothing from it either.
    const refused = await response.action({
      request: post('/lti/deep-link-response', { state: 's1', page: 'page-1' }),
    } as never);
    expect(await (refused as Response).text()).toContain(
      'Finish setting up your Classmoji account'
    );
    expect(m.sign).not.toHaveBeenCalled();
    m.readState.mockImplementation(async (kind: string) =>
      kind === 'deep-link-picks' ? { pageIds: ['page-1'], userId: 'teacher-1' } : STATE
    );
    const finished = await finish.action({
      request: post('/lti/deep-link-finish', { state: 's1' }),
    } as never);
    expect(await (finished as Response).text()).toContain(
      'Finish setting up your Classmoji account'
    );
    expect(m.sign).not.toHaveBeenCalled();
  });

  // MUTATION: end no ticket cookies in the loader → another person's stay; this fails.
  it("ends another person's ticket cookies on every screen it leads to, and keeps this one's", async () => {
    const ticket = (mark: string, person: string) => {
      const binding = mark.padEnd(43, 'x');
      return `classmoji.lti_ticket.${mark}=${binding}.${person}`;
    };
    const cookie = [
      ticket('aaaaaaaa', 'tess'),
      ticket('bbbbbbbb', 'tess'),
      ticket('cccccccc', 'ada'),
    ];
    const headersOf = async () => {
      const loaded = await loadAt(
        `/lti/deep-link?state=${'aaaaaaaa'.padEnd(32, 'i')}`,
        cookie.join('; ')
      );
      return loaded instanceof Response ? loaded.headers : new Headers(loaded.init?.headers);
    };
    const screens: [string, () => void, boolean][] = [
      ['the list', () => {}, false],
      ['signed out', () => m.getAuthSession.mockResolvedValue(null), true],
      ['refused', () => m.findClassroomRole.mockResolvedValue('STUDENT'), false],
      [
        'registration first',
        () => m.user.mockResolvedValue({ email: 't@school.edu', emailVerified: true, name: '' }),
        true,
      ],
    ];
    const session = { userId: 'teacher-1', session: { session: {} } };
    for (const [screen, arrange, waits] of screens) {
      m.getAuthSession.mockResolvedValue(session);
      m.findClassroomRole.mockResolvedValue('TEACHER');
      arrange();
      const set = (await headersOf()).getSetCookie();
      const ended = set.filter(entry => entry.startsWith('classmoji.lti_ticket.'));
      expect(ended, screen).toEqual([
        expect.stringMatching(/^classmoji\.lti_ticket\.cccccccc=; .*Max-Age=0/),
      ]);
      expect(
        set.some(entry => /lti_picker=a/.test(entry)),
        screen
      ).toBe(waits);
    }
  });

  it('says so under a list the class has more items for than it shows', async () => {
    const render = async () => {
      m.loaderData = (await load()).data;
      return renderToStaticMarkup(createElement(picker.default));
    };
    const uncapped = await render();
    expect(uncapped).toContain('Week 1');
    expect(uncapped).not.toContain('data-list-capped');

    m.deepLinkItems.mockResolvedValue({
      pages: [PAGE],
      decks: [{ ...PAGE, id: 'deck-1', title: 'Deck 1' }],
      quizzes: [],
      handIns: [{ ...PAGE, id: 'hand-in-1', title: 'Essay one' }],
      capped: ['pages'],
    });
    const loaded = await load();
    expect(loaded.data).toMatchObject({ listMax: 500, items: { capped: ['pages'] } });
    const capped = await render();
    expect(capped.match(/data-list-capped/g)).toHaveLength(1);
    expect(capped).toContain('Showing the first 500 pages, by title.');
    expect(capped).not.toContain('first 500 slides');
    expect(capped).toContain('name="handin" value="hand-in-1"');
  });

  it('refuses and records an ASSISTANT, a STUDENT and a non-member, and lists nothing', async () => {
    for (const role of ['ASSISTANT', 'STUDENT', null]) {
      m.findClassroomRole.mockResolvedValue(role);
      const { data } = await load();
      expect(data.view).toBe('refused');
      expect(data.text).toBe("Only the class's owners and teachers can add its items to your LMS.");
    }
    expect(m.recordRefusal).toHaveBeenCalledTimes(3);
    expect(m.recordRefusal.mock.calls[0]![2]).toEqual({
      tool: 'web:lti.deep_link',
      reason: 'role',
    });
    expect(m.deepLinkItems).not.toHaveBeenCalled();
  });

  it('refuses View as, a closed class and one read-only for a TEACHER, each with its own sentence', async () => {
    const cases: [() => void, string, string][] = [
      [
        () =>
          m.getAuthSession.mockResolvedValue({
            userId: 'teacher-1',
            session: { session: { impersonatedBy: 'admin-1' } },
          }),
        'impersonating',
        "You're viewing as someone else.",
      ],
      [
        () =>
          m.classroom.mockResolvedValue({
            status: 'ACTIVE',
            is_archived: true,
            is_example: false,
          }),
        'class_not_open',
        'This class is archived',
      ],
      [
        () =>
          m.classroom.mockResolvedValue({
            status: 'ACTIVE',
            is_archived: false,
            is_example: true,
          }),
        'class_not_open',
        'This is an example class',
      ],
      [
        () =>
          m.classroom.mockResolvedValue({
            status: 'LOCKED',
            is_archived: false,
            is_example: false,
          }),
        'classroom_locked',
        'This class is locked.',
      ],
      [
        () =>
          m.classroom.mockResolvedValue({
            status: 'UNPUBLISHED',
            is_archived: false,
            is_example: false,
          }),
        'classroom_unpublished',
        "This class isn't published yet.",
      ],
    ];
    for (const [i, [arrange, reason, sentence]] of cases.entries()) {
      m.getAuthSession.mockResolvedValue({
        userId: 'teacher-1',
        session: { session: {} },
      });
      m.classroom.mockResolvedValue({
        status: 'ACTIVE',
        is_archived: false,
        is_example: false,
      });
      arrange();
      const { data } = await load();
      expect(data.view).toBe('refused');
      expect(data.text).toContain(sentence);
      expect(m.recordRefusal.mock.calls[i]![2]).toEqual({
        tool: 'web:lti.deep_link',
        reason,
      });
    }
    expect(m.deepLinkItems).not.toHaveBeenCalled();
  });

  it('lets an OWNER pick in a locked or unpublished class (the mutation rule)', async () => {
    m.findClassroomRole.mockResolvedValue('OWNER');
    for (const status of ['LOCKED', 'UNPUBLISHED']) {
      m.classroom.mockResolvedValue({
        status,
        is_archived: false,
        is_example: false,
      });
      expect(await view()).toBe('pick');
    }
  });

  it('asks a signed-out visitor to sign in, the state id in a cookie, not the address', async () => {
    m.getAuthSession.mockResolvedValue(null);
    const asked = await load();
    expect(asked.data.view).toBe('signed_out');
    expect(JSON.stringify(asked.data)).not.toContain('s1');
    const setCookie = new Headers(asked.init?.headers).get('set-cookie')!;
    expect(setCookie).toMatch(/lti_picker=s1;/);
    expect(setCookie).toContain('HttpOnly');
    expect(setCookie).toContain('SameSite=Lax');
    // Through the route's own headers, as the document leaves.
    const sent = picker.headers({
      loaderHeaders: new Headers(asked.init?.headers),
    } as never);
    expect(sent.get('set-cookie')).toBe(setCookie);
    expect(m.recordRefusal).not.toHaveBeenCalled();

    // Signed in, the bare picker reads the waiting state id, then clears it.
    m.getAuthSession.mockResolvedValue({
      userId: 'teacher-1',
      session: { session: {} },
    });
    const back = (await loadAt('/lti/deep-link', 'classmoji.lti_picker=s1')) as Loaded;
    expect(back.data.view).toBe('pick');
    expect(m.readState).toHaveBeenLastCalledWith('deep-link', 's1', 'binding-1', {
      consume: false,
    });
    expect(new Headers(back.init?.headers).get('set-cookie')).toMatch(/lti_picker=; .*Max-Age=0/);
  });

  // The gate's `confined` mark is what turns the screen's "Sign in" into a
  // sign-out first; without it, this fails.
  it("asks a browser holding a learner's launch session to sign in, marked so it signs that session out first", async () => {
    m.getAuthSession.mockResolvedValue({ userId: 'learner-1', confined: { classroomSlug: 'c' } });
    const asked = await load();
    expect(asked.data).toMatchObject({ view: 'signed_out', confined: true });
    expect(m.getAuthSession).toHaveBeenCalledWith(expect.any(Request), { allowConfined: true });
    expect(m.findClassroomRole).not.toHaveBeenCalled();

    m.getAuthSession.mockResolvedValue(null);
    expect((await load()).data).toMatchObject({ view: 'signed_out', confined: false });
  });

  it('an unbound state is expired', async () => {
    m.readState.mockResolvedValue(null);
    const expired = (await loadAt('/lti/deep-link?state=s1')) as Response;
    expect(expired.headers.get('location')).toBe('/lti/notice?reason=expired');
  });

  it('keeps its Origin on its post, and is never cached', () => {
    const headers = picker.headers({ loaderHeaders: new Headers() } as never);
    expect(headers.get('Referrer-Policy')).toBe('same-origin');
    expect(headers.get('Cache-Control')).toBe('no-store');
    expect(headers.get('set-cookie')).toBeNull();
  });
});

describe('the picks', () => {
  const send = (body: Record<string, string | string[]>, site?: string) =>
    settle(() =>
      response.action({ request: post('/lti/deep-link-response', body, site) } as never)
    ) as Promise<Response>;

  it('answers a top-level request with the signed response form and one audit row', async () => {
    const res = await send({ state: 's1', page: ['page-1'] });
    expect(m.resolvePicks).toHaveBeenCalledWith(
      'class-1',
      { pageIds: ['page-1'], deckIds: [], quizIds: [], handInIds: [] },
      true
    );
    expect(m.readState).toHaveBeenLastCalledWith('deep-link', 's1', 'binding-1', { consume: true });
    expect(res.status).toBe(200);
    const csp = res.headers.get('content-security-policy')!;
    expect(csp).toContain('form-action https://school.instructure.com');
    expect(csp).toContain("frame-ancestors 'none'");
    const html = await res.text();
    expect(html).toContain(`action="${RETURN_URL}"`);
    expect(html).toContain('name="JWT" value="signed.jwt.value"');
    expect(m.audit).toHaveBeenCalledTimes(1);
    expect(m.audit.mock.calls[0]![0]).toMatchObject({
      classroomId: 'class-1',
      userId: 'teacher-1',
      role: 'TEACHER',
      action: 'CREATE',
      resourceType: 'LTI_CONNECTION',
      resourceId: 'link-1',
      metadata: {
        tool: 'web:lti.deep_link',
        items: 1,
        page_ids: ['page-1'],
        deck_ids: [],
        quiz_ids: [],
      },
    });
  });

  it('refuses a post another site made, before reading anything', async () => {
    const res = await send({ state: 's1', page: 'page-1' }, 'cross-site');
    expect(await res.text()).toContain('This request couldn&#39;t be checked');
    expect(m.readState).not.toHaveBeenCalled();
    expect(m.audit).not.toHaveBeenCalled();
  });

  it('refuses an ASSISTANT or View as, keeping the state and writing no response row', async () => {
    m.findClassroomRole.mockResolvedValue('ASSISTANT');
    const res = await send({ state: 's1', page: 'page-1' });
    expect(await res.text()).toContain('Only the class&#39;s owners and teachers');
    expect(m.readState).not.toHaveBeenCalledWith('deep-link', 's1', 'binding-1', { consume: true });
    expect(m.sign).not.toHaveBeenCalled();
    expect(m.audit).not.toHaveBeenCalled();
  });

  it('sends a refused pick back to the picker, and a moved course link to the notice', async () => {
    m.resolvePicks.mockResolvedValue({ refused: 'unknown_item' });
    const res = await send({ state: 's1', page: 'page-x' });
    expect(res.headers.get('location')).toBe('/lti/deep-link?state=s1&error=unknown_item');
    m.resolvePicks.mockResolvedValue(PICKED);
    m.deepLinkTarget.mockResolvedValue({ linkId: 'link-2', classroomId: 'class-1' });
    const moved = await send({ state: 's1', page: 'page-1' });
    expect(await moved.text()).toContain('This request couldn&#39;t be checked');
    // A course no longer linked, and an install switched off, each say so.
    m.deepLinkTarget.mockResolvedValue({ refused: 'no_link' });
    expect(await (await send({ state: 's1', page: 'page-1' })).text()).toContain(
      'This course isn&#39;t linked to a class'
    );
    m.deepLinkTarget.mockResolvedValue({ refused: 'not_approved' });
    expect(await (await send({ state: 's1', page: 'page-1' })).text()).toContain(
      'Classmoji isn&#39;t on for this LMS'
    );
    expect(m.audit).not.toHaveBeenCalled();
  });

  it('for a framed request stores the picks for the frame’s state and writes no row', async () => {
    m.readState.mockResolvedValue({ ...STATE, frameStateId: 'frame-1' });
    const res = await send({ state: 's1', pick: 'page:page-1' });
    expect(m.storeStateAt).toHaveBeenCalledWith(
      'deep-link-picks',
      'frame-1',
      {
        pageIds: ['page-1'],
        deckIds: [],
        quizIds: [],
        handInIds: [],
        userId: 'teacher-1',
        role: 'TEACHER',
      },
      'frame-1',
      600_000
    );
    expect(await res.text()).toContain('choose Finish');
    expect(m.sign).not.toHaveBeenCalled();
    expect(m.audit).not.toHaveBeenCalled();
  });
});

describe('the frame’s Finish', () => {
  const PICKS = {
    pageIds: ['page-1'],
    deckIds: [],
    quizIds: [],
    handInIds: [],
    userId: 'teacher-1',
    role: 'TEACHER',
  };
  const send = (site?: string) =>
    settle(() =>
      finish.action({ request: post('/lti/deep-link-finish', { state: 'frame-1' }, site) } as never)
    ) as Promise<Response>;
  const stateRows = (picks: unknown) =>
    m.readState.mockImplementation(async (kind: string) =>
      kind === 'deep-link' ? { ...STATE } : picks
    );

  it('posts the picks inside the frame, with one audit row for the person who picked', async () => {
    stateRows(PICKS);
    const res = await send();
    expect(m.readState).toHaveBeenCalledWith('deep-link-picks', 'frame-1', 'frame-1', {
      consume: false,
    });
    expect(m.findClassroomRole).toHaveBeenCalledWith({
      userId: 'teacher-1',
      classroomId: 'class-1',
      acceptedOnly: true,
    });
    // The frame has no session: who picked comes from the picks.
    expect(m.getAuthSession).not.toHaveBeenCalled();
    expect(m.readState).toHaveBeenCalledWith('deep-link', 'frame-1', 'binding-1', {
      consume: true,
    });
    expect(m.dropState).toHaveBeenCalledWith('deep-link-picks', 'frame-1');
    expect(m.dropState).toHaveBeenCalledWith('deep-link-frame', 'frame-1');
    expect(res.headers.get('content-security-policy')).toContain(
      'frame-ancestors https://school.instructure.com'
    );
    expect(await res.text()).toContain(`action="${RETURN_URL}"`);
    expect(m.audit.mock.calls[0]![0]).toMatchObject({
      userId: 'teacher-1',
      role: 'TEACHER',
      resourceId: 'link-1',
      metadata: { tool: 'web:lti.deep_link', items: 1 },
    });
  });

  it('asks for the picks first, keeping the frame’s state', async () => {
    stateRows(null);
    const res = await send();
    expect(await res.text()).toContain('Pick what to add in the new tab first');
    expect(m.readState).not.toHaveBeenCalledWith('deep-link', 'frame-1', 'binding-1', {
      consume: true,
    });
    expect(m.audit).not.toHaveBeenCalled();
  });

  it('refuses when the person who picked is no longer OWNER or TEACHER', async () => {
    stateRows(PICKS);
    m.findClassroomRole.mockResolvedValue('STUDENT');
    const res = await send();
    expect(await res.text()).toContain('owners and teachers');
    expect(m.sign).not.toHaveBeenCalled();
    expect(m.audit).not.toHaveBeenCalled();
  });

  it('answers a framed Finish with no ticket cookie with the notice the frame shows', async () => {
    stateRows(PICKS);
    m.binding.mockReturnValue(null);
    m.readState.mockImplementation(async (kind: string, _id: string, binding: string | null) =>
      binding ? { ...STATE } : null
    );
    const said = new Response('in the frame');
    m.noTicket.mockResolvedValue(said);
    expect(await send()).toBe(said);
    expect(m.noTicket.mock.calls[0]![1]).toBe('frame-1');
    // Anything else it does not answer: the expired notice.
    m.noTicket.mockResolvedValue(null);
    expect((await send()).headers.get('location')).toBe('/lti/notice?reason=expired');
    expect(m.audit).not.toHaveBeenCalled();
  });

  it('answers a framed Finish whose state is gone inside the frame its signed claims name', async () => {
    m.readState.mockResolvedValue(null);
    m.noTicket.mockResolvedValue(null);
    const said = new Response('expired in the frame');
    m.lateFinish.mockResolvedValue(said);
    const res = (await settle(() =>
      finish.action({
        request: post('/lti/deep-link-finish', { state: 'frame-1', frame: 'signed-claims' }),
      } as never)
    )) as Response;
    expect(res).toBe(said);
    expect(m.lateFinish.mock.calls[0]![1]).toBe('signed-claims');
    // Without claims it can read: the expired notice.
    m.lateFinish.mockResolvedValue(null);
    expect((await send()).headers.get('location')).toBe('/lti/notice?reason=expired');
    expect(m.lateFinish.mock.calls[1]![1]).toBeNull();
    expect(m.audit).not.toHaveBeenCalled();
  });

  it('refuses a post another site made', async () => {
    const res = await send('cross-site');
    expect(res.headers.get('location')).toBe('/lti/notice?reason=deep_link_refused');
    expect(m.readState).not.toHaveBeenCalled();
  });

  it("never reads another frame's state or picks", async () => {
    // Two frames, A and B, each with its own bound state; B's picks are made.
    const rows = new Map<string, { binding: string; value: unknown }>([
      ['deep-link:frame-A', { binding: 'binding-A', value: { ...STATE } }],
      ['deep-link:frame-B', { binding: 'binding-B', value: { ...STATE } }],
      ['deep-link-picks:frame-B', { binding: 'frame-B', value: PICKS }],
    ]);
    m.readState.mockImplementation(async (kind: string, id: string, binding: string) => {
      const row = rows.get(`${kind}:${id}`);
      return row && row.binding === binding ? row.value : null;
    });
    m.binding.mockReturnValue('binding-A');
    // A's Finish naming B's state: B's state is bound to B's cookie.
    const named = (await settle(() =>
      finish.action({
        request: post('/lti/deep-link-finish', { state: 'frame-B' }),
      } as never)
    )) as Response;
    expect(named.headers.get('location')).toBe('/lti/notice?reason=expired');
    // A's Finish on its own state: B's picks are not A's.
    const own = (await settle(() =>
      finish.action({
        request: post('/lti/deep-link-finish', { state: 'frame-A' }),
      } as never)
    )) as Response;
    expect(await own.text()).toContain('Pick what to add in the new tab first');
    expect(m.sign).not.toHaveBeenCalled();
    expect(m.audit).not.toHaveBeenCalled();
  });
});
