/**
 * The student layout tells CommonLayout to drop Classmoji's navigation only
 * for a confined launch session whose course link is `embedded` (the LMS
 * frames the page); a whole session, and a confined one on a link that opens
 * a new tab, keep it. Of the embedded ones, a launch that opened the whole
 * class (`wholeClass`) keeps the class's navigation (`launchNav`).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { routerArgs } from '~/__tests__/support/routerUrl';

const gate = vi.hoisted(() => ({
  confined: null as null | { embedded: boolean; wholeClass?: boolean },
}));

vi.mock('@classmoji/services/learner-name', () => ({
  learnerNamerFor: async () => ({ name: () => null, login: () => null }),
}));
vi.mock('@classmoji/services', () => ({
  ClassmojiService: {
    resourceView: {
      normalizePath: (p: string) => p,
      recordView: vi.fn(),
      getRecentViewers: vi.fn(async () => []),
    },
    module: { hasModulesForClassroom: async () => true },
    studentCoursework: { hasPublishedAssignments: async () => true },
    repository: { hasStandalonePublished: async () => false },
  },
}));
vi.mock('~/utils/routeAuth.server', () => ({
  requireClassroomMember: async () => ({
    userId: 'learner-1',
    classroom: { id: 'class-x', settings: { recent_viewers_enabled: false } },
    confined: gate.confined,
  }),
}));
vi.mock('~/utils/pagesNav.server', () => ({
  EMPTY_PAGES_NAV: { hasPages: false },
  loadPagesNav: async () => ({ hasPages: true }),
}));
vi.mock('~/components', () => ({ CommonLayout: () => null, RequireRole: () => null }));
vi.mock('~/components/features/pages', () => ({ PagePeekProvider: () => null }));

const { loader } = await import('../route');

const load = async () =>
  (await loader({
    params: { class: 'course-x' },
    ...routerArgs('http://localhost/student/course-x/quizzes/q-1'),
    context: {},
  } as never)) as { embedded: boolean; launchNav: boolean };

beforeEach(() => {
  gate.confined = null;
});

describe('student layout, embedded', () => {
  it('is not embedded for a whole session', async () => {
    expect((await load()).embedded).toBe(false);
  });

  it('is not embedded for a confined session on a link that opens a tab', async () => {
    gate.confined = { embedded: false };
    expect((await load()).embedded).toBe(false);
  });

  it('is embedded for a confined session on an embedded link', async () => {
    gate.confined = { embedded: true };
    expect((await load()).embedded).toBe(true);
  });
});

describe('student layout, a whole-class launch', () => {
  // MUTATION: keep the class navigation for every embedded launch, or for none → this fails.
  it('keeps the class navigation only for an embedded launch that opened the whole class', async () => {
    gate.confined = { embedded: true, wholeClass: true };
    expect(await load()).toMatchObject({ embedded: true, launchNav: true });
    gate.confined = { embedded: true, wholeClass: false };
    expect(await load()).toMatchObject({ embedded: true, launchNav: false });
    // A link that opens a new tab has the full layout already.
    gate.confined = { embedded: false, wholeClass: true };
    expect(await load()).toMatchObject({ embedded: false, launchNav: false });
    gate.confined = null;
    expect((await load()).launchNav).toBe(false);
  });
});
