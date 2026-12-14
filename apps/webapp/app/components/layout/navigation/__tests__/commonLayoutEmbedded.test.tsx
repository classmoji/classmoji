/**
 * The classroom layout for a page an LMS frames (a confined launch session's
 * `embedded` course link): the page alone, with no Classmoji navigation (no
 * class nav, class picker or account menu, no mobile menu button, no recent
 * viewers or "View as"). Without `embedded` the same tree keeps all of them.
 * A framed launch gets one line naming the account (masked) and, for a
 * regular account only, "This isn't my account".
 */
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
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
} | null = null;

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
vi.mock('~/hooks', () => ({
  useRole: () => ({ role: 'STUDENT' }),
  useRoleSettings: () => ({ path: '/student' }),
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
vi.mock('~/components', () => ({
  RequireRole: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  RecentViewers: () => <div data-testid="recent-viewers" />,
}));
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

const render = (embedded?: boolean) =>
  renderToStaticMarkup(
    <MemoryRouter initialEntries={['/student/course-x/quizzes']}>
      <CommonLayout recentViewers={VIEWERS} embedded={embedded}>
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
});
