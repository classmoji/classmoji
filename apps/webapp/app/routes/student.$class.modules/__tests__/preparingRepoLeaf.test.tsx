// @vitest-environment jsdom
/**
 * A REPO assignment released but not yet in the viewer's repo ("being set
 * up") used to show the right status with no link at all in Modules, while
 * the Assignments tab (studentCoursework.service.ts's PREPARING row) always
 * linked to the assignment page. Modules now does the same.
 */
import { describe, expect, it, vi } from 'vitest';

vi.mock('@classmoji/services', () => ({
  ClassmojiService: {
    module: { listForClassroom: vi.fn() },
    helper: { findAllAssignmentsForStudent: vi.fn() },
    repository: { findByClassroomId: vi.fn() },
    organizationTag: { findByClassroomIdAndName: vi.fn() },
    team: { findUserTeamByTag: vi.fn() },
  },
}));
vi.mock('~/utils/helpers', () => ({ assertClassroomAccess: vi.fn() }));
vi.mock('~/utils/classroomProFlag.server', () => ({ loadQuizzesVisible: vi.fn() }));
vi.mock('~/components/features/modules/StudentModuleCard', () => ({ default: () => null }));
vi.mock('~/components/features/pages', () => ({ PageLink: () => null }));
vi.mock('react-router', () => ({
  useLocation: () => ({ pathname: '/student/cs52/modules' }),
  Link: ({ children }: { children?: unknown }) => children,
}));

const { buildModuleLeaves } = await import('../route.tsx');

const CTX = {
  classSlug: 'cs52',
  slidesUrl: 'https://slides.example',
  pagesUrl: 'https://pages.example',
  rolePrefix: 'student',
};

const module_ = {
  id: 'm-1',
  title: 'Week 2',
  description: null,
  is_published: true,
  assignments: [
    {
      id: 'a-1',
      type: 'REPO',
      title: 'Bonus: Code Style',
      is_published: true,
      grades_released: false,
      student_deadline: null,
      opens_at: null,
      preparing: true,
      closes_at: null,
      repository_id: 'repo-1',
      repository: { id: 'repo-1', type: 'INDIVIDUAL' },
      quiz: null,
      form: null,
      pages: [],
      slides: [],
    },
  ],
  items: [],
};

describe('a being-set-up REPO row in Modules', () => {
  it('links to the assignment page, like the Assignments tab', () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const [leaf] = buildModuleLeaves(module_ as any, {}, CTX as any);
    expect(leaf.href).toBe('/student/cs52/assignments/a-1?from=modules');
  });

  it('still shows the "being set up" status, not a generic "not submitted"', () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const [leaf] = buildModuleLeaves(module_ as any, {}, CTX as any);
    expect(leaf.submissionNode).toBeTruthy();
  });

  it('does not link a self-formed row still missing a team (its own "no team yet" status wins)', () => {
    const selfFormedCtx = {
      ...CTX,
      selfFormedByRepositoryId: {
        'repo-1': { slug: 'repo-1', hasTeam: false, deadlinePassed: false },
      },
    };
    const [leaf] = buildModuleLeaves(
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      module_ as any,
      {},
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      selfFormedCtx as any
    );
    expect(leaf.href).toBeUndefined();
  });
});

describe('a REPO row for a learner with no git account', () => {
  it('says only that it needs one: no link, no action, no children', () => {
    const needsGit = {
      ...module_,
      assignments: [{ ...module_.assignments[0], preparing: false, needs_git_account: true }],
    };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const [leaf] = buildModuleLeaves(needsGit as any, {}, CTX as any);
    expect(leaf.href).toBeUndefined();
    expect(leaf.actionNode).toBeUndefined();
    expect(leaf.children).toBeUndefined();
    const node = leaf.submissionNode as { props: { children: unknown } };
    expect(node.props.children).toBe('This assignment needs a Github or Gitlab account');
  });
});
