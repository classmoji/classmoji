// @vitest-environment jsdom
/**
 * The classroom layout for a launch of an embedded course link (a confined
 * launch session's `embedded`): the page alone, with no Classmoji navigation
 * (no class nav, class picker or account menu, no mobile menu button, no
 * recent viewers or "View as"). Without `embedded` the same tree keeps all of
 * them. Such a launch gets one line naming the account (masked) and, for a
 * regular account only, "This isn't my account", inside the scroll box; a
 * launch of the whole class keeps the class navigation, its phone menu button
 * in that line and its logo leading to the class's dashboard. In a Canvas
 * launch (the root's `frameResize`) that the browser frames, the frame is
 * fitted to Canvas's window, and an in-app navigation, or one inside an
 * embedded reader, fits it again; in a window too short for the frame, the
 * frame gets Canvas's own height and the layout takes the part the window
 * shows. In every layout, a reader's
 * navigation brings its top into view.
 */
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter, useNavigate } from 'react-router';
import { useReaderNavigated } from '../readerNavigation';
import { afterEach, describe, expect, it, vi } from 'vitest';

const MEMBERSHIPS = [
  {
    id: 'mem-x',
    role: 'STUDENT',
    is_test_student: false,
    organization: { id: 'class-x', login: 'course-x', slug: 'course-x', name: 'Course X' },
    classroom: { id: 'class-x' },
  },
];

/** What the root loader adds for a launch session; null for a normal one. */
let launch: {
  confined: true;
  launchAccount: { launchOnly: boolean; masked: string | null };
  frameResize?: string[] | null;
} | null = null;

const resize = vi.hoisted(() => {
  type Fit = { navigated(): void; stop(): void };
  const fit = { navigated: vi.fn(), stop: vi.fn() };
  return {
    fit,
    target: vi.fn((): string | null => null),
    start: vi.fn((_win: Window, _target: string): Fit => fit),
    /** The real `startCanvasFrameFit`, for a test that drives Canvas's answers. */
    real: null as null | ((win: Window, target: string) => Fit),
  };
});
vi.mock('@classmoji/utils/lti-frame-resize', async importOriginal => {
  const actual = await importOriginal<typeof import('@classmoji/utils/lti-frame-resize')>();
  resize.real = actual.startCanvasFrameFit;
  return { frameResizeTarget: resize.target, startCanvasFrameFit: resize.start };
});

vi.mock('react-router', async importOriginal => ({
  ...(await importOriginal<typeof import('react-router')>()),
  useParams: () => ({ class: 'course-x' }),
  useRouteLoaderData: () => ({
    user: { id: 'learner-1', name: 'Ada Lovelace', login: null },
    memberships: MEMBERSHIPS,
    quizzesAvailable: true,
    ...launch,
  }),
}));
// The role's settings, which the store sets only once mounted: undefined on
// the server render and the first paint.
const roleSettings = vi.hoisted(() => ({
  value: { path: '/student' } as { path: string } | undefined,
}));
vi.mock('~/hooks', () => ({
  useRole: () => ({ role: 'STUDENT' }),
  useRoleSettings: () => roleSettings.value,
  useSubscription: () => ({ isProTier: true }),
  useDarkMode: () => ({ isDarkMode: false, background: 'default' }),
}));
vi.mock('~/store', () => {
  const state = {
    classroom: { id: 'class-x', slug: 'course-x', status: 'ACTIVE', settings: {} },
    tokenBalance: 3,
    askMojiEnabled: false,
    isAskMojiOpen: false,
    askMojiActive: false,
    setAskMojiOpen: () => {},
    askMojiHideCount: 0,
  };
  const useStore = (selector?: (s: typeof state) => unknown) =>
    selector ? selector(state) : state;
  return { default: useStore };
});
// The real role gate of each nav entry, reading the mocked `useRole`; a test
// that checks the entry list's own role check alone turns it off.
const roleGate = vi.hoisted(() => ({ real: true }));
vi.mock('~/components', async () => {
  const RequireRole = (
    await vi.importActual<typeof import('~/components/utils/hocs/RequireRole')>(
      '~/components/utils/hocs/RequireRole'
    )
  ).default;
  return {
    RequireRole: (props: React.ComponentProps<typeof RequireRole>) =>
      roleGate.real ? <RequireRole {...props} /> : <>{props.children}</>,
    RecentViewers: () => <div data-testid="recent-viewers" />,
  };
});
vi.mock('../OrgSelect', () => ({ default: () => <div data-testid="class-picker" /> }));
vi.mock('../../../features/profile/ProfileDropdown', () => ({
  default: ({ children }: { children: React.ReactNode }) => (
    <div data-testid="account-menu">{children}</div>
  ),
}));
vi.mock('../../../features/support/SupportModal', () => ({ default: () => null }));
vi.mock('../../../features/feedback/FeedbackLaunchBanner', () => ({
  FeedbackLaunchBanner: () => <div data-testid="feedback-banner" />,
}));
vi.mock('~/components/features/classroom/LockedBanner', () => ({ LockedBanner: () => null }));
vi.mock('../../../features/import/ImportProgressBanner', () => ({ default: () => null }));
vi.mock('~/components/features/pages/usePagesFromParam', () => ({ usePagesFromParam: () => {} }));
vi.mock('~/components/features/classroom/ViewAsMenu', () => ({
  ViewAsMenu: () => <div data-testid="view-as" />,
  viewAsRowsFor: () => [{ id: 'a' }, { id: 'b' }],
}));

const { default: CommonLayout } = await import('../CommonLayout');

const VIEWERS = [
  { user: { id: 'u1', name: 'One' }, lastViewedAt: new Date(0) },
  { user: { id: 'u2', name: 'Two' }, lastViewedAt: new Date(0) },
];

const render = (embedded?: boolean, entry = '/student/course-x/quizzes', launchNav?: boolean) =>
  renderToStaticMarkup(
    <MemoryRouter initialEntries={[entry]}>
      <CommonLayout recentViewers={VIEWERS} embedded={embedded} launchNav={launchNav}>
        <main data-testid="page">The quiz</main>
      </CommonLayout>
    </MemoryRouter>
  );

describe('CommonLayout embedded in an LMS', () => {
  it('shows the page without Classmoji navigation', () => {
    const html = render(true);
    expect(html).toContain('data-testid="page"');
    for (const chrome of [
      'data-cm-sidebar',
      'data-testid="class-picker"',
      'data-testid="account-menu"',
      'data-testid="recent-viewers"',
      'data-testid="view-as"',
      'data-testid="feedback-banner"',
      'aria-label="Open menu"',
      'data-tour-nav',
    ]) {
      expect(html).not.toContain(chrome);
    }
  });

  it('keeps the navigation when the page is not framed', () => {
    const html = render(false);
    for (const chrome of [
      'data-cm-sidebar',
      'data-testid="class-picker"',
      'data-testid="account-menu"',
      'data-testid="recent-viewers"',
      'data-tour-nav',
    ]) {
      expect(html).toContain(chrome);
    }
  });

  describe('a launch of an embedded course link that opened the whole class', () => {
    const ACCOUNT = { launchOnly: false, masked: 'ad…@example.edu' };
    afterEach(() => {
      launch = null;
    });

    // MUTATION: hide the class navigation for a whole-class launch, or show it
    // for a single item's → this fails.
    it('keeps the class navigation and the phone’s menu button; one item’s launch has neither', () => {
      launch = { confined: true, launchAccount: ACCOUNT };
      const html = render(true, '/student/course-x/quizzes', true);
      expect(html).toContain('data-cm-sidebar');
      expect(html).toContain('aria-label="Open menu"');
      expect(html).toContain('lg:ml-[calc(var(--sider-width)+1.5rem)]');
      for (const link of ['/dashboard', '/calendar', '/modules', '/pages', '/tokens']) {
        expect(html).toContain(`href="/student/course-x${link}"`);
      }
      // The phone's menu button sits in the account line, which scrolls with
      // the page: nothing scrolls under a button pinned to the screen.
      const line = html.indexOf('data-launch-line');
      const button = html.indexOf('aria-label="Open menu"');
      expect(line).toBeGreaterThan(-1);
      expect(button).toBeGreaterThan(line);
      expect(html.indexOf('data-launch-account')).toBeGreaterThan(button);
      expect(html).not.toContain('fixed top-[max(0.75rem,env(safe-area-inset-top))]');
      const single = render(true, '/student/course-x/quizzes', false);
      expect(single).not.toContain('data-cm-sidebar');
      expect(single).not.toContain('aria-label="Open menu"');
      // `launchNav` alone, outside a launch of an embedded course link, changes nothing.
      expect(render(false, '/student/course-x/quizzes', true)).toContain(
        'data-testid="class-picker"'
      );
    });

    // MUTATION: show the class picker, the account row, Help & Feedback, View
    // as, recent viewers or the feedback banner in the frame → this fails.
    it('leaves out what leads out of the class or names another account; the account line stays', () => {
      launch = { confined: true, launchAccount: ACCOUNT };
      const html = render(true, '/student/course-x/quizzes', true);
      for (const chrome of [
        'data-testid="class-picker"',
        'data-testid="account-menu"',
        'data-testid="recent-viewers"',
        'data-testid="view-as"',
        'data-testid="feedback-banner"',
        'Help &amp; Feedback',
      ]) {
        expect(html).not.toContain(chrome);
      }
      expect(html).toContain('data-launch-account');
      // The full layout keeps Help & Feedback.
      expect(render(false)).toContain('Help &amp; Feedback');
    });

    // MUTATION: lead the logo out of the class in a launch, or into it outside one → this fails.
    it('leads the logo to the class’s home, which the launch may open', () => {
      launch = { confined: true, launchAccount: ACCOUNT };
      // The logo is the sidebar's first link.
      const logo = (html: string) =>
        /href="([^"]*)"/.exec(html.slice(html.indexOf('data-cm-sidebar')))?.[1];
      const html = render(true, '/student/course-x/quizzes', true);
      expect(logo(html)).toBe('/student/course-x/dashboard');
      expect(html).not.toContain('href="/select-organization"');
      expect(logo(render(false))).toBe('/select-organization');
    });

    // MUTATION: build the launch's links from the store's role → they lead to
    // `undefined/…` before the store has it; this fails.
    it('leads its logo and entries to the student pages from the server render on', () => {
      launch = { confined: true, launchAccount: ACCOUNT };
      roleSettings.value = undefined;
      try {
        const html = render(true, '/student/course-x/quizzes', true);
        const logo = /href="([^"]*)"/.exec(html.slice(html.indexOf('data-cm-sidebar')))?.[1];
        expect(logo).toBe('/student/course-x/dashboard');
        expect(html).toContain('href="/student/course-x/modules"');
        expect(html).not.toContain('href="undefined/');
      } finally {
        roleSettings.value = { path: '/student' };
      }
    });

    // MUTATION: drop the role gate of the nav entries in a launch → this fails.
    it('shows the student’s entries only, as top level', () => {
      launch = { confined: true, launchAccount: ACCOUNT };
      const html = render(true, '/student/course-x/quizzes', true);
      for (const staff of ['/grades', '/grading', '/students', '/staff', '/settings/general']) {
        expect(html).not.toContain(`href="/student/course-x${staff}"`);
      }
    });

    // MUTATION: drop the entry list's own role check in a launch → this fails.
    it('leaves the staff entries out of the list itself, without the role gate', () => {
      launch = { confined: true, launchAccount: ACCOUNT };
      roleGate.real = false;
      try {
        const html = render(true, '/student/course-x/quizzes', true);
        expect(html).toContain('href="/student/course-x/modules"');
        for (const staff of ['/grades', '/grading', '/students', '/staff', '/settings/general']) {
          expect(html).not.toContain(`href="/student/course-x${staff}"`);
        }
      } finally {
        roleGate.real = true;
      }
    });
  });

  describe('the launch account line', () => {
    afterEach(() => {
      launch = null;
    });

    it('names the account, masked, and offers the report for a regular account', () => {
      launch = { confined: true, launchAccount: { launchOnly: false, masked: 'ad…@example.edu' } };
      const html = render(true);
      expect(html).toContain('data-launch-account');
      expect(html).toContain('Ada Lovelace');
      expect(html).toContain('ad…@example.edu');
      expect(html).toContain('data-lti-report');
      expect(html).toContain('This isn&#x27;t my account');
    });

    it('offers no report for an account an LMS launch made', () => {
      launch = { confined: true, launchAccount: { launchOnly: true, masked: null } };
      const html = render(true);
      expect(html).toContain('data-launch-account');
      expect(html).not.toContain('data-lti-report');
    });

    it('is not shown outside a launch, or when the page is not framed', () => {
      expect(render(true)).not.toContain('data-launch-account');
      launch = { confined: true, launchAccount: { launchOnly: false, masked: 'ad…@example.edu' } };
      expect(render(false)).not.toContain('data-launch-account');
    });
  });

  describe('the Student View line', () => {
    const LINE =
      'Student View can&#x27;t open in this browser. Try Chrome or Firefox, or update Safari.';

    it('shows on a landing that carries the flag, in a token-backed banner', () => {
      for (const section of ['admin', 'teacher', 'assistant']) {
        const html = render(false, `/${section}/course-x/dashboard?lti_note=student_view_browser`);
        expect(html).toContain(LINE);
        expect(html).toContain('cm-banner cm-banner-amber');
      }
    });

    it("names the class's own cause, never the browser, for a refused Student View", () => {
      const html = render(false, '/admin/course-x/dashboard?lti_note=student_view_class_not_open');
      expect(html).toContain(
        'Student View can&#x27;t open this class: it isn&#x27;t open to students.'
      );
      expect(html).not.toContain('Chrome');
    });

    it('is not shown without the flag, or for another value', () => {
      expect(render(false, '/admin/course-x/dashboard')).not.toContain('Student View');
      expect(render(false, '/admin/course-x/dashboard?lti_note=other')).not.toContain(
        'Student View'
      );
    });
  });

  describe('the frame fitted to Canvas’s window', () => {
    const CANVAS = 'https://school-a.instructure.com';
    const ACCOUNT = { launchOnly: true, masked: null };
    const realParent = Object.getOwnPropertyDescriptor(window, 'parent');
    const framed = () =>
      Object.defineProperty(window, 'parent', { value: { postMessage() {} }, configurable: true });
    afterEach(() => {
      launch = null;
      resize.target.mockReset().mockReturnValue(null);
      resize.start.mockReset().mockReturnValue(resize.fit);
      resize.fit.navigated.mockReset();
      resize.fit.stop.mockReset();
      if (realParent) Object.defineProperty(window, 'parent', realParent);
    });
    const outer = (html: string) => /<div class="(flex[^"]*p-2[^"]*)"/.exec(html)?.[1];

    // MUTATION: drop the screen-tall layout or its scroll box in a Canvas launch → this fails.
    it('keeps the screen-tall layout and its scroll box, the account line inside it', () => {
      launch = { confined: true, launchAccount: ACCOUNT, frameResize: [CANVAS] };
      const html = render(true);
      expect(outer(html)).toBe('flex h-screen p-2');
      const box = html.indexOf('overflow-y-auto overflow-x-hidden');
      const line = html.indexOf('data-launch-account');
      const page = html.indexOf('data-testid="page"');
      expect(box).toBeGreaterThan(-1);
      // The account line sits in the scroll box, above the page, so nothing scrolls under it.
      expect(line).toBeGreaterThan(box);
      expect(page).toBeGreaterThan(line);
    });

    const mount = (embedded: boolean) => {
      (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
      // jsdom has no element scrolling; the layout resets its scroll box on mount.
      Element.prototype.scrollTo ??= () => {};
      window.matchMedia ??= (query: string) =>
        ({
          matches: false,
          media: query,
          addEventListener: () => {},
          removeEventListener: () => {},
          addListener: () => {},
          removeListener: () => {},
        }) as unknown as MediaQueryList;
      let go: (to: string) => void = () => {};
      const Nav = () => {
        const navigate = useNavigate();
        go = to => navigate(to);
        return null;
      };
      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = createRoot(container);
      act(() =>
        root.render(
          <MemoryRouter initialEntries={['/student/course-x/quizzes']}>
            <CommonLayout recentViewers={VIEWERS} embedded={embedded}>
              <Nav />
              <main>The quiz</main>
            </CommonLayout>
          </MemoryRouter>
        )
      );
      return {
        navigate: (to: string) => act(() => go(to)),
        unmount: () => {
          act(() => root.unmount());
          container.remove();
        },
      };
    };

    // MUTATION: start without the trusted origin, or for another window → this fails.
    it('fits the frame at the trusted origin when the window is framed', () => {
      framed();
      launch = { confined: true, launchAccount: ACCOUNT, frameResize: [CANVAS] };
      resize.target.mockReturnValue(CANVAS);
      const view = mount(true);
      expect(resize.target).toHaveBeenCalledWith(window, [CANVAS]);
      expect(resize.start).toHaveBeenCalledTimes(1);
      expect(resize.start).toHaveBeenCalledWith(window, CANVAS);
      view.unmount();
      expect(resize.fit.stop).toHaveBeenCalledTimes(1);
    });

    // MUTATION: fit a short window, leave a fit on in it, send nothing at a
    // start in it, or not fit upright again (in startCanvasFrameFit) → this fails.
    it('gives a short window’s frame Canvas’s own height, at a start in it and after a fit', () => {
      const post = vi.fn();
      Object.defineProperty(window, 'parent', { value: { postMessage: post }, configurable: true });
      launch = { confined: true, launchAccount: ACCOUNT, frameResize: [CANVAS] };
      resize.target.mockReturnValue(CANVAS);
      resize.start.mockImplementation((win, target) => {
        if (!resize.real) throw new Error('the real startCanvasFrameFit was not captured');
        return resize.real(win, target);
      });
      const view = mount(true);
      const answer = (height: number) => {
        const event = new Event('message');
        Object.assign(event, {
          origin: CANVAS,
          source: window.parent,
          data: {
            subject: 'lti.fetchWindowSize.response',
            height,
            footer: 0,
            assignment_footer: 66,
            offset: { top: 135 },
            scrollY: 0,
          },
        });
        act(() => {
          window.dispatchEvent(event);
        });
      };
      const heights = () =>
        post.mock.calls
          .filter(([message]) => message.subject === 'lti.frameResize')
          .map(([message]) => message.height);
      // A phone turned sideways from the start: Canvas's own height, since a
      // height an earlier document of this frame sent outlives it.
      answer(292);
      expect(heights()).toEqual([450]);
      // Upright, the frame fills the window; sideways again, Canvas's own height.
      answer(804);
      answer(292);
      answer(804);
      expect(heights()).toEqual([450, 603, 450, 603]);
      // The layout stays screen-tall: the frame scrolls, not the layout.
      const layout = document.querySelector<HTMLElement>('div.flex.h-screen.p-2');
      expect(layout?.style.height).toBe('');
      view.unmount();
    });

    // MUTATION: tell the fit nothing on navigation, or on the first render too → this fails.
    it('fits again on an in-app navigation', () => {
      framed();
      launch = { confined: true, launchAccount: ACCOUNT, frameResize: [CANVAS] };
      resize.target.mockReturnValue(CANVAS);
      const view = mount(true);
      expect(resize.fit.navigated).not.toHaveBeenCalled();
      view.navigate('/student/course-x/modules');
      expect(resize.fit.navigated).toHaveBeenCalledTimes(1);
      view.unmount();
    });

    // MUTATION: fit a top-level window (a new tab, the Canvas app's web view) → this fails.
    it('fits nothing in a window that is not framed', () => {
      launch = { confined: true, launchAccount: ACCOUNT, frameResize: [CANVAS] };
      resize.target.mockReturnValue(CANVAS);
      mount(true).unmount();
      expect(resize.start).not.toHaveBeenCalled();
    });

    // MUTATION: leave the reader's top scrolled away, scroll the box down, or
    // tell Canvas nothing on a reader's navigation → this fails.
    it('answers a navigation inside a reader: its top in view, and Canvas’s page to the frame', () => {
      framed();
      launch = { confined: true, launchAccount: ACCOUNT, frameResize: [CANVAS] };
      resize.target.mockReturnValue(CANVAS);
      let navigated: (top: HTMLElement | null) => void = () => {};
      const Reader = () => {
        navigated = useReaderNavigated();
        return <section data-reader>The reader</section>;
      };
      (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
      Element.prototype.scrollTo ??= () => {};
      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = createRoot(container);
      act(() =>
        root.render(
          <MemoryRouter initialEntries={['/student/course-x/pages/p-1']}>
            <CommonLayout recentViewers={VIEWERS} embedded>
              <Reader />
            </CommonLayout>
          </MemoryRouter>
        )
      );
      const box = container.querySelector('.overflow-y-auto') as HTMLElement;
      const reader = container.querySelector('[data-reader]') as HTMLElement;
      let scrollTop = 900;
      Object.defineProperty(box, 'scrollTop', {
        configurable: true,
        get: () => scrollTop,
        set: (value: number) => (scrollTop = value),
      });
      // The reader's top sits 300 px down the box's content.
      box.getBoundingClientRect = () => ({ top: 100 }) as DOMRect;
      reader.getBoundingClientRect = () => ({ top: 100 + 300 - scrollTop }) as DOMRect;
      act(() => navigated(reader));
      expect(scrollTop).toBe(300 - 64);
      expect(resize.fit.navigated).toHaveBeenCalledTimes(1);
      // Above the reader's top already: the box stays where it is.
      scrollTop = 100;
      act(() => navigated(reader));
      expect(scrollTop).toBe(100);
      // A reader outside the box (the peek drawer) moves no scrolling of it.
      scrollTop = 900;
      const drawer = document.createElement('section');
      document.body.appendChild(drawer);
      act(() => navigated(drawer));
      expect(scrollTop).toBe(900);
      expect(resize.fit.navigated).toHaveBeenCalledTimes(3);
      drawer.remove();
      act(() => root.unmount());
      container.remove();
    });

    // MUTATION: answer a reader's navigation only in a launch → this fails.
    it('brings a reader’s top into view outside a launch too, and fits no frame', () => {
      let navigated: (top: HTMLElement | null) => void = () => {};
      const Reader = () => {
        navigated = useReaderNavigated();
        return <section data-reader>The reader</section>;
      };
      (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
      Element.prototype.scrollTo ??= () => {};
      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = createRoot(container);
      act(() =>
        root.render(
          <MemoryRouter initialEntries={['/student/course-x/pages/p-1']}>
            <CommonLayout recentViewers={VIEWERS}>
              <Reader />
            </CommonLayout>
          </MemoryRouter>
        )
      );
      const box = container.querySelector('[data-cm-main] > .overflow-y-auto') as HTMLElement;
      const reader = container.querySelector('[data-reader]') as HTMLElement;
      let scrollTop = 900;
      Object.defineProperty(box, 'scrollTop', {
        configurable: true,
        get: () => scrollTop,
        set: (value: number) => (scrollTop = value),
      });
      box.getBoundingClientRect = () => ({ top: 100 }) as DOMRect;
      reader.getBoundingClientRect = () => ({ top: 100 + 300 - scrollTop }) as DOMRect;
      act(() => navigated(reader));
      expect(scrollTop).toBe(300 - 64);
      expect(resize.start).not.toHaveBeenCalled();
      expect(resize.fit.navigated).not.toHaveBeenCalled();
      act(() => root.unmount());
      container.remove();
    });

    it('fits nothing when the parent is not trusted, or outside a Canvas launch', () => {
      framed();
      launch = { confined: true, launchAccount: ACCOUNT, frameResize: [CANVAS] };
      mount(true).unmount();
      expect(resize.start).not.toHaveBeenCalled();
      resize.target.mockReturnValue(CANVAS);
      launch = { confined: true, launchAccount: ACCOUNT, frameResize: null };
      mount(true).unmount();
      launch = { confined: true, launchAccount: ACCOUNT, frameResize: [CANVAS] };
      mount(false).unmount();
      expect(resize.start).not.toHaveBeenCalled();
    });
  });
});
