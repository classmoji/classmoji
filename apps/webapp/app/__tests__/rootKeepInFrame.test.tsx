// @vitest-environment jsdom
/**
 * The webapp root's links inside the LMS page's frame, MOUNTED: in a session
 * whose links stay in the frame (`keepInFrame`) the root installs
 * `keepOwnLinksInFrame` with our hosts, and its `rewrite` gives a link to the
 * slides app the LMS frame's mark (`withLmsFrameDeckMark`), so the deck it
 * opens at the top of that frame fits it as a launch's own deck does. Any
 * other link is left as it is, and the Ask Moji embed (whose frame sits in a
 * page or deck of ours) marks nothing. Where the rule acts (`insideLmsPage`)
 * and how a kept link opens are pinned in `@classmoji/utils`'
 * ltiKeepInFrame.test.ts; the mark itself in deckBack.test.ts.
 */
import { act } from 'react';
import { createRoot, type Root as ReactRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const kept = vi.hoisted(() => ({
  calls: [] as Array<{ origins: readonly string[]; rewrite?: (url: URL) => URL }>,
}));
vi.mock('@classmoji/utils/lti-keep-in-frame', () => ({
  keepOwnLinksInFrame: (
    _win: Window,
    origins: readonly string[],
    options: { rewrite?: (url: URL) => URL } = {}
  ) => {
    kept.calls.push({ origins, rewrite: options.rewrite });
    return () => {};
  },
}));

vi.mock('react-router', async () => ({
  ...(await vi.importActual<typeof import('react-router')>('react-router')),
  Outlet: () => null,
  Links: () => null,
  Meta: () => null,
  Scripts: () => null,
  ScrollRestoration: () => null,
  useLocation: () => ({ pathname: '/student/cs52/modules' }),
}));
// What root.tsx imports for its loader and chrome; none of it is under test.
vi.mock('@classmoji/database', async () => ({
  ...(await vi.importActual<typeof import('@classmoji/database/gitIdentity')>(
    '@classmoji/database/gitIdentity'
  )),
  default: () => ({}),
}));
vi.mock('@classmoji/auth/server', () => ({
  auth: { api: {} },
  getAuthSession: vi.fn(),
  frameCookieMiddleware: vi.fn(),
}));
vi.mock('@classmoji/auth/secret', () => ({ COOKIE_DOMAIN: null }));
vi.mock('@classmoji/services', () => ({ GitHubProvider: {}, ClassmojiService: {} }));
vi.mock('@classmoji/ui-components', () => ({
  CalloutProvider: ({ children }: { children: React.ReactNode }) => children,
  CalloutSlot: () => null,
}));
vi.mock('~/components/ErrorBoundary', () => ({
  default: ({ children }: { children: React.ReactNode }) => children,
}));
vi.mock('~/components/features/operations/OperationProgress', () => ({ default: () => null }));
vi.mock('~/components/features/onboarding', () => ({
  OnboardingTour: () => null,
  InClassroomTour: () => null,
}));
vi.mock('~/components/features/admin/ImpersonationBanner', () => ({ default: () => null }));
vi.mock('~/components/layout/NavigationProgress', () => ({ default: () => null }));
vi.mock('~/hooks', () => ({
  useNotifiedFetcher: () => ({}),
  useDarkMode: () => ({ isDarkMode: false, accent: '#21883d' }),
}));
vi.mock('~/store', () => ({
  default: (select: (state: Record<string, unknown>) => unknown) =>
    select({
      setClassroom: () => {},
      classroom: null,
      setRole: () => {},
      setUser: () => {},
      setMembership: () => {},
      membership: null,
      setSubscription: () => {},
    }),
}));
vi.mock('~/utils/sentry.client', () => ({ captureRouteError: vi.fn(), setSentryUser: vi.fn() }));

Object.defineProperty(window, 'matchMedia', {
  configurable: true,
  value: (query: string) => ({
    matches: false,
    media: query,
    onchange: null,
    addListener: () => {},
    removeListener: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => false,
  }),
});

const { default: Root } = await import('../root.tsx');

const WEBAPP = 'https://app.classmoji.test';
const PAGES = 'https://pages.classmoji.test';
const SLIDES = 'https://slides.classmoji.test';

let container: HTMLDivElement;
let root: ReactRoot;
beforeEach(() => {
  kept.calls = [];
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

const mount = (extra: Record<string, unknown>) =>
  act(() =>
    root.render(
      <Root
        {...({
          loaderData: {
            user: null,
            session: null,
            impersonationReturnUrl: null,
            impersonationCookieDomain: null,
            sentry: null,
            confined: true,
            askMoji: { available: false, courseName: null, pagesUrl: PAGES, slidesUrl: SLIDES },
            ...extra,
          },
        } as unknown as Parameters<typeof Root>[0])}
      />
    )
  );

const rewritten = (href: string) => {
  const call = kept.calls.at(-1);
  if (!call) throw new Error('keepOwnLinksInFrame was not installed');
  return (call.rewrite ?? (url => url))(new URL(href)).href;
};

describe('the webapp root in a session whose links stay in the LMS page’s frame', () => {
  // MUTATION: install the rule without the rewrite → a deck opened from the
  // class's navigation (its Modules list) gets no fit; or mark every kept
  // link → a page or quiz carries the deck's mark; this fails.
  it('keeps our links in the frame and marks a link to the slides app only', () => {
    mount({ keepInFrame: [WEBAPP, PAGES, SLIDES] });
    expect(kept.calls.at(-1)?.origins).toEqual([WEBAPP, PAGES, SLIDES]);
    expect(rewritten(`${SLIDES}/deck-1`)).toBe(`${SLIDES}/deck-1?lti_frame=1`);
    expect(rewritten(`${PAGES}/cs52/p-1`)).toBe(`${PAGES}/cs52/p-1`);
    expect(rewritten(`${WEBAPP}/student/cs52/quizzes`)).toBe(`${WEBAPP}/student/cs52/quizzes`);
  });

  // MUTATION: mark from the Ask Moji embed → its kept deck links are marked; this fails.
  it('marks nothing from the Ask Moji embed', () => {
    mount({ keepInFrame: [WEBAPP, PAGES, SLIDES], askMojiEmbed: true });
    expect(rewritten(`${SLIDES}/deck-1`)).toBe(`${SLIDES}/deck-1`);
  });

  it('installs nothing in a session whose links may leave the frame', () => {
    mount({ keepInFrame: null });
    expect(kept.calls).toEqual([]);
  });
});
