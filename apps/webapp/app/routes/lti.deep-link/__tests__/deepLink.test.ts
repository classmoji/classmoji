/**
 * LTI Deep Linking's three webapp routes, with the services stood in:
 *
 *  - the picker (/lti/deep-link) lists the class's items only for its
 *    accepted OWNER or TEACHER with a full session of their own; an ASSISTANT
 *    or STUDENT, View as and a class closed to the role are refused and
 *    recorded; a signed-out visitor is asked to sign in;
 *  - the picks (/lti/deep-link-response) are taken from a same-origin post
 *    only, through the same gate, used once; a top-level request is answered
 *    with the signed response form and one audit row (ids and counts), a
 *    framed one stores the picks for the frame's state and writes no row;
 *  - the frame's Finish (/lti/deep-link-finish) posts the picks inside the
 *    frame, checking the person who picked again, with one audit row for them.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({
  getAuthSession: vi.fn(),
  findClassroomRole: vi.fn(),
  recordRefusal: vi.fn(),
  classroom: vi.fn(),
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
  default: () => ({ classroom: { findUnique: m.classroom } }),
}));
vi.mock('@classmoji/services/lti-launch', () => ({
  readState: m.readState,
  storeStateAt: m.storeStateAt,
  dropState: m.dropState,
  STATE_TTL_MS: 600_000,
}));
vi.mock('@classmoji/services/lti-deep-link', () => ({
  DEEP_LINK_MAX_ITEMS: 20,
  deepLinkItems: m.deepLinkItems,
  deepLinkTarget: m.deepLinkTarget,
  resolvePicks: m.resolvePicks,
  contentItems: (picked: { pages: { id: string }[] }) => picked.pages.map(p => ({ id: p.id })),
  signDeepLinkResponse: m.sign,
}));
vi.mock('@classmoji/services/lti', () => ({
  ltiToolUrls: () => ({ targetLinkUrl: 'https://app.classmoji.test/lti/launch' }),
}));
vi.mock('~/utils/helpers', () => ({ addClassroomAuditLog: m.audit }));
vi.mock('@classmoji/auth/lti', async () => {
  const pages = await import('../../../../../../packages/auth/src/lti/framePages.ts');
  const { sameOriginPost } = await import('../../../../../../packages/auth/src/lti/handlers.ts');
  return {
    ticketBinding: m.binding,
    deepLinkFrameOrigins: m.frameOrigins,
    deepLinkResponsePage: pages.deepLinkResponsePage,
    noticePage: pages.noticePage,
    sameOriginPost,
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
  claims: { returnUrl: RETURN_URL, acceptMultiple: true, contextTitle: 'Course' },
};
const PAGE = { id: 'page-1', title: 'Week 1', draft: false };
const PICKED = { pages: [PAGE], quizzes: [] };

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
  m.classroom.mockResolvedValue({ status: 'ACTIVE' });
  m.deepLinkItems.mockResolvedValue({ pages: [PAGE], quizzes: [] });
  m.deepLinkTarget.mockResolvedValue({ linkId: 'link-1', classroomId: 'class-1' });
  m.resolvePicks.mockResolvedValue(PICKED);
  m.sign.mockResolvedValue('signed.jwt.value');
  m.frameOrigins.mockResolvedValue(['https://school.instructure.com']);
});

describe('the picker', () => {
  const load = () =>
    settle(() => picker.loader(routerArgs(`${APP}/lti/deep-link?state=s1`) as never));

  it('lists the class’s items for an accepted OWNER or TEACHER', async () => {
    for (const role of ['OWNER', 'TEACHER']) {
      m.findClassroomRole.mockResolvedValue(role);
      const data = (await load()) as { view: string };
      expect(data.view).toBe('pick');
    }
    expect(m.findClassroomRole).toHaveBeenCalledWith({
      userId: 'teacher-1',
      classroomId: 'class-1',
      acceptedOnly: true,
    });
    expect(m.deepLinkItems).toHaveBeenCalledWith('class-1');
    expect(m.recordRefusal).not.toHaveBeenCalled();
  });

  it('refuses and records an ASSISTANT, a STUDENT and a non-member, and lists nothing', async () => {
    for (const role of ['ASSISTANT', 'STUDENT', null]) {
      m.findClassroomRole.mockResolvedValue(role);
      expect(((await load()) as { view: string }).view).toBe('refused');
    }
    expect(m.recordRefusal).toHaveBeenCalledTimes(3);
    expect(m.recordRefusal.mock.calls[0]![2]).toEqual({ tool: 'web:lti.deep_link', reason: 'role' });
    expect(m.deepLinkItems).not.toHaveBeenCalled();
  });

  it('refuses View as, and a class closed to the role', async () => {
    m.getAuthSession.mockResolvedValue({
      userId: 'teacher-1',
      session: { session: { impersonatedBy: 'admin-1' } },
    });
    expect(((await load()) as { view: string }).view).toBe('refused');
    expect(m.recordRefusal.mock.calls[0]![2]).toMatchObject({ reason: 'impersonating' });

    m.getAuthSession.mockResolvedValue({ userId: 'teacher-1', session: { session: {} } });
    m.classroom.mockResolvedValue({ status: 'UNPUBLISHED' });
    expect(((await load()) as { view: string }).view).toBe('refused');
    expect(m.recordRefusal.mock.calls[1]![2]).toMatchObject({ reason: 'class_not_open' });
    expect(m.deepLinkItems).not.toHaveBeenCalled();
  });

  it('asks a signed-out visitor to sign in; an unbound state is expired', async () => {
    m.getAuthSession.mockResolvedValue(null);
    expect(((await load()) as { view: string }).view).toBe('signed_out');
    expect(m.recordRefusal).not.toHaveBeenCalled();
    m.readState.mockResolvedValue(null);
    const expired = (await load()) as Response;
    expect(expired.headers.get('location')).toBe('/lti/notice?reason=expired');
  });

  it('refuses framing and keeps its Origin on its post', () => {
    const headers = picker.headers();
    expect(headers['Content-Security-Policy']).toBe("frame-ancestors 'none'");
    expect(headers['X-Frame-Options']).toBe('DENY');
    expect(headers['Referrer-Policy']).toBe('same-origin');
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
      { pageIds: ['page-1'], quizIds: [] },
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
      metadata: { tool: 'web:lti.deep_link', items: 1, page_ids: ['page-1'], quiz_ids: [] },
    });
  });

  it('refuses a post another site made, before reading anything', async () => {
    const res = await send({ state: 's1', page: 'page-1' }, 'cross-site');
    expect(res.headers.get('location')).toBe('/lti/notice?reason=refused');
    expect(m.readState).not.toHaveBeenCalled();
    expect(m.audit).not.toHaveBeenCalled();
  });

  it('refuses an ASSISTANT or View as, keeping the state and writing no response row', async () => {
    m.findClassroomRole.mockResolvedValue('ASSISTANT');
    const res = await send({ state: 's1', page: 'page-1' });
    expect(res.headers.get('location')).toBe('/lti/notice?reason=refused');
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
    expect(moved.headers.get('location')).toBe('/lti/notice?reason=not_set_up');
    expect(m.audit).not.toHaveBeenCalled();
  });

  it('for a framed request stores the picks for the frame’s state and writes no row', async () => {
    m.readState.mockResolvedValue({ ...STATE, frameStateId: 'frame-1' });
    const res = await send({ state: 's1', pick: 'page:page-1' });
    expect(m.storeStateAt).toHaveBeenCalledWith(
      'deep-link-picks',
      'frame-1',
      { pageIds: ['page-1'], quizIds: [], userId: 'teacher-1', role: 'TEACHER' },
      'frame-1',
      600_000
    );
    expect(await res.text()).toContain('choose Finish');
    expect(m.sign).not.toHaveBeenCalled();
    expect(m.audit).not.toHaveBeenCalled();
  });
});

describe('the frame’s Finish', () => {
  const PICKS = { pageIds: ['page-1'], quizIds: [], userId: 'teacher-1', role: 'TEACHER' };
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
    expect(m.readState).toHaveBeenCalledWith('deep-link', 'frame-1', 'binding-1', { consume: true });
    expect(m.dropState).toHaveBeenCalledWith('deep-link-picks', 'frame-1');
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

  it('refuses a post another site made', async () => {
    const res = await send('cross-site');
    expect(res.headers.get('location')).toBe('/lti/notice?reason=refused');
    expect(m.readState).not.toHaveBeenCalled();
  });
});
