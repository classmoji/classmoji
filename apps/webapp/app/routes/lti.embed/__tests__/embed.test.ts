/**
 * GET /lti/embed, the page a Classmoji plugin item frames in Coursera:
 *   - a launch session of the course link the plugin names goes to the page
 *     or deck its slug names, looked up in the session's own classroom only;
 *   - anyone else (no session, a full session, a launch session of another
 *     course link) gets one card for that link, byte for byte the same,
 *     naming the class the link opens ("Classmoji" for a link that names
 *     none), with nothing else read;
 *   - the card's link keeps only a `https://www.coursera.org/` URL;
 *   - Continue asks for storage access before anything else in its handler;
 *   - framed by Coursera's origins only, never cached or indexed, on the card
 *     and on the redirect.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  getAuthSession: vi.fn(),
  resolveEmbedItem: vi.fn(),
  embedClassName: vi.fn(),
}));

vi.mock('@classmoji/auth/server', () => ({
  getAuthSession: (...a: unknown[]) => mocks.getAuthSession(...a),
}));
vi.mock('@classmoji/services/lti-launch', () => ({
  resolveEmbedItem: (...a: unknown[]) => mocks.resolveEmbedItem(...a),
  embedClassName: (...a: unknown[]) => mocks.embedClassName(...a),
}));
vi.mock('@classmoji/auth/lti', async () => {
  const pages = await import('../../../../../../packages/auth/src/lti/framePages.ts');
  return { escapeHtml: pages.escapeHtml, framedPage: pages.framedPage };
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

const load = async (query: string) => {
  try {
    return (await loader(
      routerArgs(`https://app.classmoji.test/lti/embed?${query}`, {
        headers: { 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'navigate' },
      }) as never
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
};

beforeEach(() => {
  vi.clearAllMocks();
  vi.unstubAllEnvs();
  vi.stubEnv('SLIDES_URL', 'https://slides.classmoji.test/');
  mocks.getAuthSession.mockResolvedValue({ userId: 'learner-1', confined: CONFINED });
  mocks.resolveEmbedItem.mockResolvedValue('/student/course-x/pages/page-1');
  mocks.embedClassName.mockImplementation(async (link: string) =>
    link === 'link-x' ? 'Web <Dev> 101' : null
  );
});

describe('a launch session of the plugin’s course link', () => {
  it('goes to the page its slug names, read in its own classroom', async () => {
    const res = await load(`link=link-x&page=intro&item=${encodeURIComponent(ITEM)}&hid=abc`);
    expect(mocks.getAuthSession).toHaveBeenCalledWith(expect.any(Request), {
      allowConfined: true,
    });
    expect(mocks.resolveEmbedItem).toHaveBeenCalledWith(CONFINED, { page: 'intro', deck: null });
    expect(res.status).toBe(302);
    expect(res.headers.get('Location')).toBe('/student/course-x/pages/page-1');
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
    session: unknown,
    query = `link=link-x&page=intro&item=${encodeURIComponent(ITEM)}`
  ) => {
    mocks.getAuthSession.mockResolvedValue(session);
    const res = await load(query);
    expect(res.status).toBe(200);
    expectEmbedHeaders(res);
    return res.text();
  };

  it('is the same for no session, a full session and another course link’s session', async () => {
    const none = await card(null);
    const full = await card({ userId: 'staff-1', confined: null });
    const other = await card({
      userId: 'learner-2',
      confined: { ...CONFINED, courseLinkId: 'link-y' },
    });
    const failed = await card(Promise.reject(new Error('down')));
    expect(new Set([none, full, other, failed]).size).toBe(1);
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
    expect(html).toContain('prefers-color-scheme: dark');
  });

  it('never echoes or keeps the hashed user id', async () => {
    const html = await card(
      null,
      'link=link-x&page=intro&hid=SECRET-HASH&COURSE_HASHED_USER_ID=SECRET-HASH'
    );
    expect(html).not.toContain('SECRET-HASH');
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
    expect(html).not.toContain('<a ');
    expect(html).toContain('Open Classmoji once from this course to see it here.');
  });

  it('escapes the link it keeps', () => {
    expect(courseraItemUrl('https://www.coursera.org/learn/x?a="><script>')).toBe(
      'https://www.coursera.org/learn/x?a=%22%3E%3Cscript%3E'
    );
  });
});

describe('Continue', () => {
  it('asks for storage access before anything else in its click handler, then loads the page again', () => {
    // Each click handler's first statement, by the text after its opening brace.
    const firsts = [
      ...CONTINUE_SCRIPT.matchAll(/addEventListener\('click', function \(\) \{\s*([^\n]*)/g),
    ].map(m => m[1]!);
    expect(firsts).toHaveLength(2);
    const asking = firsts.filter(first => first.includes('requestStorageAccess'));
    expect(asking).toEqual([
      'document.requestStorageAccess().then(function () { location.reload(); }, function () {});',
    ]);
    // The other handler is only for a browser with no Storage Access API.
    expect(CONTINUE_SCRIPT).toMatch(
      /if \(typeof document\.requestStorageAccess !== 'function'\) \{\s*button\.addEventListener\('click', function \(\) \{ location\.reload\(\); \}\);\s*return;/
    );
  });
});
