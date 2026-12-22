/**
 * The student layout's recent viewers name other learners by the learner-name
 * rule (namerFrom runs for real; only the classroom's mode and staff are set
 * here): shortened, with no login, in first-initial mode; the viewer's own
 * row and staff rows in full.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { routerArgs } from '~/__tests__/support/routerUrl';

const names = vi.hoisted(() => ({ mode: 'first_initial' as 'full' | 'first_initial' }));
const recentViewersMock = vi.hoisted(() => vi.fn());

vi.mock('@classmoji/services/learner-name', async () => {
  const actual = await vi.importActual<typeof import('@classmoji/services/learner-name')>(
    '@classmoji/services/learner-name'
  );
  const staff = new Set(['staff-1']);
  return {
    ...actual,
    learnerNamerFor: async ({ viewerId }: { viewerId: string }) =>
      actual.namerFrom({
        mode: staff.has(viewerId) ? 'full' : names.mode,
        viewerId,
        staff,
        testStudents: new Set(),
      }),
  };
});

vi.mock('@classmoji/services', () => ({
  ClassmojiService: {
    resourceView: {
      normalizePath: (p: string) => p,
      recordView: vi.fn(),
      getRecentViewers: (...a: unknown[]) => recentViewersMock(...a),
    },
    module: { hasModulesForClassroom: async () => false },
    studentCoursework: { hasPublishedAssignments: async () => false },
    repository: { hasStandalonePublished: async () => false },
  },
}));

vi.mock('~/utils/routeAuth.server', () => ({
  requireClassroomMember: async () => ({
    userId: 'me',
    classroom: { id: 'class-1', settings: { recent_viewers_enabled: true } },
  }),
}));

vi.mock('~/utils/pagesNav.server', () => ({
  EMPTY_PAGES_NAV: { hasPages: false },
  loadPagesNav: async () => ({ hasPages: false }),
}));

vi.mock('~/components', () => ({ CommonLayout: () => null, RequireRole: () => null }));
vi.mock('~/components/features/pages', () => ({ PagePeekProvider: () => null }));

const { loader } = await import('../route');

const viewer = (id: string, name: string, login: string) => ({
  user: { id, name, login, avatar_url: null },
  lastViewedAt: new Date(0),
});

async function load() {
  const result = await loader({
    params: { class: 'demo' },
    ...routerArgs('http://localhost/student/demo/modules'),
    context: {},
  } as never);
  return (result as { recentViewers: ReturnType<typeof viewer>[] }).recentViewers;
}

describe('recent viewers in the student layout', () => {
  beforeEach(() => {
    names.mode = 'first_initial';
    recentViewersMock.mockResolvedValue([
      viewer('other', 'Grace Hopper', 'ghopper'),
      viewer('me', 'Ada Lovelace', 'ada'),
      viewer('staff-1', 'Terry Teacher', 'tteach'),
    ]);
  });

  it('shortens other learners and drops their login in first-initial mode', async () => {
    const rows = await load();
    expect(rows.map(r => [r.user.id, r.user.name, r.user.login])).toEqual([
      ['other', 'Grace H.', null],
      ['me', 'Ada Lovelace', 'ada'],
      ['staff-1', 'Terry Teacher', 'tteach'],
    ]);
  });

  it('keeps every name and login in full mode', async () => {
    names.mode = 'full';
    const rows = await load();
    expect(rows.map(r => [r.user.name, r.user.login])).toEqual([
      ['Grace Hopper', 'ghopper'],
      ['Ada Lovelace', 'ada'],
      ['Terry Teacher', 'tteach'],
    ]);
  });
});
