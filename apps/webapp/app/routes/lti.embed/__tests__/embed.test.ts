/**
 * GET /lti/embed, the page a Classmoji plugin item frames in Coursera:
 *   - a launch session of the course link the plugin names (`embedSession`,
 *     whose reads and frame copy packages/auth's frame cookie suite covers)
 *     goes to the page or deck its slug names, looked up in the session's own
 *     classroom only, with the frame cookie `embedSession` names;
 *   - anyone else gets one card for that link, byte for byte the same,
 *     naming the class the link opens ("Classmoji" for a link that names
 *     none), with nothing else read, and the frame cookie expiry
 *     `embedSession` names;
 *   - the card's link keeps only a `https://www.coursera.org/` URL;
 *   - Continue asks for storage access before anything else in its handler;
 *     a refusal shows that the browser blocked it, with this item's own
 *     address in a new tab, and Continue stays;
 *   - framed by Coursera's origins only, never cached or indexed, on the card
 *     and on the redirect.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  embedSession: vi.fn(),
  resolveEmbedItem: vi.fn(),
  embedClassName: vi.fn(),
}));

vi.mock('@classmoji/auth/server', () => ({
  embedSession: (...a: unknown[]) => mocks.embedSession(...a),
}));
vi.mock('@classmoji/services/lti-launch', () => ({
  resolveEmbedItem: (...a: unknown[]) => mocks.resolveEmbedItem(...a),
  embedClassName: (...a: unknown[]) => mocks.embedClassName(...a),
}));
vi.mock('@classmoji/auth/lti', async () => {
  const pages = await import('../../../../../../packages/auth/src/lti/framePages.ts');
  return {
    escapeHtml: pages.escapeHtml,
    framedPage: pages.framedPage,
  };
});

const { loader } = await import('../route.ts');
const { CONTINUE_SCRIPT, courseraItemUrl } = await import('../card.server.ts');
const { routerArgs } = await import('../../../__tests__/support/routerUrl.ts');

const ITEM = 'https://www.coursera.org/learn/course-x/ungradedLti/AbC12/open';
const CONFINED = {
  sessionId: 'session-1',
  userId: 'learner-1',
  classroomId: 'class-x',
  classroomSlug: 'course-x',
  courseLinkId: 'link-x',
  userKey: 'platform-1|sub-1',
  embedded: true,
  frameOrigins: [],
  launchOnly: true,
};

/** The plugin's frame inside Coursera. */
const IN_FRAME = {
  'sec-fetch-site': 'cross-site',
  'sec-fetch-mode': 'navigate',
  'sec-fetch-dest': 'iframe',
};

const load = async (query: string, headers: Record<string, string> = IN_FRAME) => {
  try {
    return (await loader(
      routerArgs(`https://app.classmoji.test/lti/embed?${query}`, { headers }) as never
    )) as Response;
  } catch (thrown) {
    if (thrown instanceof Response) return thrown;
    throw thrown;
  }
};

const FRAME = 'frame-ancestors https://www.coursera.org https://d10o6em2qtnr4q.cloudfront.net';
const expectEmbedHeaders = (res: Response) => {
  expect(res.headers.get('Content-Security-Policy')).toContain(FRAME);
  expect(res.headers.get('Cache-Control')).toBe('no-store');
  expect(res.headers.get('X-Robots-Tag')).toBe('noindex');
  expect(res.headers.has('X-Frame-Options')).toBe(false);
  // Not `no-referrer` or `same-origin`: Safari gives a tab the card opens this
  // policy, and Coursera's launch form there would post with `Origin: null`.
  expect(res.headers.get('Referrer-Policy')).toBe('strict-origin-when-cross-origin');
};

beforeEach(() => {
  vi.clearAllMocks();
  vi.unstubAllEnvs();
  vi.stubEnv('SLIDES_URL', 'https://slides.classmoji.test/');
  mocks.embedSession.mockResolvedValue({ confined: CONFINED, setCookies: [] });
  mocks.resolveEmbedItem.mockResolvedValue('/student/course-x/pages/page-1');
  mocks.embedClassName.mockImplementation(async (link: string) =>
    link === 'link-x' ? 'Web <Dev> 101' : null
  );
});

describe('a launch session of the plugin’s course link', () => {
  it('goes to the page its slug names, read in its own classroom', async () => {
    const res = await load(`link=link-x&page=intro&item=${encodeURIComponent(ITEM)}&hid=abc`);
    expect(mocks.embedSession).toHaveBeenCalledWith(expect.any(Request), 'link-x');
    expect(mocks.resolveEmbedItem).toHaveBeenCalledWith(CONFINED, { page: 'intro', deck: null });
    expect(res.status).toBe(302);
    expect(res.headers.get('Location')).toBe('/student/course-x/pages/page-1');
    expect(res.headers.getSetCookie()).toEqual([]);
    expectEmbedHeaders(res);
  });

  it('sets the frame copy embedSession names on the redirect', async () => {
    const cookie = '__Secure-classmoji.lti_frame_token=copy.sig; Path=/; Partitioned';
    mocks.embedSession.mockResolvedValue({ confined: CONFINED, setCookies: [cookie] });
    const res = await load('link=link-x&page=intro');
    expect(res.status).toBe(302);
    expect(res.headers.getSetCookie()).toEqual([cookie]);
    expectEmbedHeaders(res);
  });

  it('goes to the deck on the slides app', async () => {
    mocks.resolveEmbedItem.mockResolvedValue('https://slides.classmoji.test/slide-1');
    const res = await load('link=link-x&deck=week-1');
    expect(mocks.resolveEmbedItem).toHaveBeenCalledWith(CONFINED, { page: null, deck: 'week-1' });
    expect(res.headers.get('Location')).toBe('https://slides.classmoji.test/slide-1');
  });
});

describe('the card', () => {
  const card = async (
    setCookie: string | null,
    query = `link=link-x&page=intro&item=${encodeURIComponent(ITEM)}`
  ) => {
    mocks.embedSession.mockResolvedValue({
      confined: null,
      setCookies: setCookie ? [setCookie] : [],
    });
    const res = await load(query);
    expect(res.status).toBe(200);
    expectEmbedHeaders(res);
    expect(res.headers.getSetCookie()).toEqual(setCookie ? [setCookie] : []);
    return res.text();
  };

  it('is the same with or without the frame cookie expiry embedSession names', async () => {
    const none = await card(null);
    const expired = await card('__Secure-classmoji.lti_frame_token=; Max-Age=0; Partitioned');
    expect(none).toBe(expired);
    expect(mocks.resolveEmbedItem).not.toHaveBeenCalled();
    expect(mocks.embedClassName).toHaveBeenCalledWith('link-x');
  });

  it('names the class the link opens, escaped; a link naming none says Classmoji', async () => {
    const named = await card(null);
    expect(named).toContain('Open Web &#60;Dev&#62; 101 once</a> to see it here.');
    const unknown = await card(null, `link=nope&page=intro&item=${encodeURIComponent(ITEM)}`);
    expect(unknown).toContain('Open Classmoji once</a> to see it here.');
    mocks.embedClassName.mockRejectedValue(new Error('down'));
    expect(await card(null)).toContain('Open Classmoji once</a>');
  });

  it('puts Continue first and the course’s LTI item second, in a new tab', async () => {
    mocks.embedClassName.mockResolvedValue(null);
    const html = await card(null);
    expect(html.indexOf('id="continue"')).toBeLessThan(html.indexOf('Open Classmoji once'));
    expect(html).toContain(
      `<a href="${ITEM}" target="_blank" rel="noopener noreferrer">Open Classmoji once</a> to see it here.`
    );
    expect(html).not.toMatch(/<form|<input|password|debug/i);
    // The blocked line and its new tab, hidden until a refusal: this item's own address.
    expect(html).toContain('<div id="blocked" hidden>');
    expect(html).toContain('<p>Your browser blocked Classmoji here.</p>');
    expect(html).toContain(
      `<a href="/lti/embed?link=link-x&#38;page=intro&#38;item=${encodeURIComponent(ITEM)}" target="_blank" rel="noopener noreferrer">Open this page in a new tab</a>`
    );
    expect(html).toContain('prefers-color-scheme: dark');
  });

  // MUTATION: show the framed card (Continue, its script) in a tab → this fails.
  it('in a tab of its own, says only "Open <class> once", with no Continue', async () => {
    mocks.embedSession.mockResolvedValue({ confined: null, setCookies: [] });
    const res = await load(`link=link-x&page=intro&item=${encodeURIComponent(ITEM)}`, {
      'sec-fetch-site': 'none',
      'sec-fetch-mode': 'navigate',
      'sec-fetch-dest': 'document',
    });
    expect(res.status).toBe(200);
    expectEmbedHeaders(res);
    expect(res.headers.get('content-security-policy')).toContain("script-src 'none'");
    const html = await res.text();
    expect(html).toContain(
      `<a href="${ITEM}" target="_blank" rel="noopener noreferrer">Open Web &#60;Dev&#62; 101 once</a> to see it here.`
    );
    expect(html).not.toContain('id="continue"');
    expect(html).not.toContain('id="blocked"');
    expect(html).not.toContain('<script>');
  });

  // MUTATION: take a request with no Sec-Fetch-Dest as top level → this fails.
  it('keeps Continue and its script when the request does not say it is top level', async () => {
    mocks.embedSession.mockResolvedValue({ confined: null, setCookies: [] });
    for (const headers of [{}, { 'sec-fetch-dest': 'empty' }] as Record<string, string>[]) {
      const html = await (await load('link=link-x&page=intro', headers)).text();
      expect(html).toContain('id="continue"');
      expect(html).toContain('<script>');
    }
  });

  it('never echoes or keeps the hashed user id', async () => {
    const html = await card(
      null,
      'link=link-x&page=intro&hid=SECRET-HASH&COURSE_HASHED_USER_ID=SECRET-HASH'
    );
    expect(html).not.toContain('SECRET-HASH');
    expect(html).toContain('href="/lti/embed?link=link-x&#38;page=intro"');
  });

  it.each([
    ['another host', 'https://www.coursera.org.evil.example/learn/x'],
    ['plain http', 'http://www.coursera.org/learn/x'],
    ['a script URL', 'javascript:alert(1)'],
    ['Coursera inside another URL', 'https://evil.example/?u=https://www.coursera.org/learn/x'],
    ['a user part', 'https://evil@www.coursera.org/learn/x'],
    ['a bare host', 'https://coursera.org/learn/x'],
  ])('drops %s from the link', async (_name, item) => {
    mocks.embedClassName.mockResolvedValue(null);
    expect(courseraItemUrl(item)).toBeNull();
    const html = await card(null, `link=link-x&page=intro&item=${encodeURIComponent(item)}`);
    expect(html).not.toContain('once</a>');
    expect(html).not.toContain(encodeURIComponent(item));
    expect(html).toContain('Open Classmoji once from this course to see it here.');
  });

  it('escapes the link it keeps', () => {
    expect(courseraItemUrl('https://www.coursera.org/learn/x?a="><script>')).toBe(
      'https://www.coursera.org/learn/x?a=%22%3E%3Cscript%3E'
    );
  });
});

describe('Continue', () => {
  it('asks for storage access before anything else in its click handler', () => {
    // Each click handler's first statement, by the text after its opening brace.
    const firsts = [
      ...CONTINUE_SCRIPT.matchAll(/addEventListener\('click', function \(\) \{\s*([^\n]*)/g),
    ].map(m => m[1]!);
    expect(firsts).toHaveLength(2);
    const asking = firsts.filter(first => first.includes('requestStorageAccess'));
    expect(asking).toEqual(['document.requestStorageAccess().then(function () {']);
    // The other handler is only for a browser with no Storage Access API.
    expect(CONTINUE_SCRIPT).toMatch(
      /if \(typeof document\.requestStorageAccess !== 'function'\) \{\s*button\.addEventListener\('click', function \(\) \{ location\.reload\(\); \}\);\s*return;/
    );
  });

  /** Runs the card's script against a stand-in page, clicks Continue, and reports what followed. */
  const tap = async (api: { request?: () => Promise<void>; has?: () => Promise<boolean> }) => {
    const listeners: (() => void)[] = [];
    const button = { addEventListener: (_type: string, fn: () => void) => listeners.push(fn) };
    const blocked = { hidden: true };
    const location = { reload: vi.fn() };
    const document = {
      getElementById: (id: string) => (id === 'continue' ? button : blocked),
      ...(api.request ? { requestStorageAccess: api.request } : {}),
      ...(api.has ? { hasStorageAccess: api.has } : {}),
    };
    new Function('document', 'location', CONTINUE_SCRIPT)(document, location);
    listeners[0]!();
    await new Promise(resolve => setTimeout(resolve, 0));
    return { reloaded: location.reload.mock.calls.length, blocked: !blocked.hidden };
  };

  // MUTATION: drop the rejection handler, or reload when access stays
  // false → the refusals here fail.
  it('says the browser blocked it when access is refused, and loads again only with access', async () => {
    expect(await tap({ request: () => Promise.reject(new Error('refused')) })).toEqual({
      reloaded: 0,
      blocked: true,
    });
    expect(
      await tap({ request: () => Promise.resolve(), has: () => Promise.resolve(false) })
    ).toEqual({ reloaded: 0, blocked: true });
    expect(
      await tap({ request: () => Promise.resolve(), has: () => Promise.resolve(true) })
    ).toEqual({ reloaded: 1, blocked: false });
    expect(await tap({ request: () => Promise.resolve() })).toEqual({
      reloaded: 1,
      blocked: false,
    });
    expect(await tap({})).toEqual({ reloaded: 1, blocked: false });
  });
});
