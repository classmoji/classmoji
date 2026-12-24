/**
 * A learner with no git account (one an LMS launch made) gets no repository or
 * team step on the repositories page; anyone else gets theirs.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  findForStudent: vi.fn(),
  findSelfFormedForStudent: vi.fn(),
  isLaunchOnly: vi.fn(),
}));

vi.mock('~/utils/helpers', () => ({
  requireStudentAccess: vi.fn(async () => ({
    userId: 'student-1',
    classroom: { id: 'class-1', git_organization: { provider: 'GITHUB', login: 'test-org' } },
  })),
}));
vi.mock('@classmoji/services', () => ({
  ClassmojiService: {
    gitRepo: { findForStudent: (...a: unknown[]) => mocks.findForStudent(...a) },
    team: { findSelfFormedForStudent: (...a: unknown[]) => mocks.findSelfFormedForStudent(...a) },
  },
}));
vi.mock('@classmoji/services/launch-only', () => ({
  isLaunchOnlyUser: (...a: unknown[]) => mocks.isLaunchOnly(...a),
}));

const { loader } = await import('../route.tsx');

const args = () =>
  ({
    params: { class: 'test-class' },
    request: new Request('http://localhost/student/test-class/repos'),
  }) as never;

beforeEach(() => {
  vi.clearAllMocks();
  mocks.findForStudent.mockResolvedValue([
    { id: 'gr-1', name: 'hw1-ada', repository: { title: 'hw1' }, last_push_at: null },
  ]);
  mocks.findSelfFormedForStudent.mockResolvedValue([
    {
      repository: { id: 'r-2', title: 'hw2', slug: 'hw2', team_formation_deadline: null },
      team: null,
      formationOpen: true,
    },
  ]);
});

describe('student repositories, a learner with no git account', () => {
  it('lists no repository and no team to join', async () => {
    mocks.isLaunchOnly.mockResolvedValue(true);
    const data = await loader(args());
    expect(data.repos).toEqual([]);
    expect(data.needsTeam).toEqual([]);
    expect(JSON.stringify(data)).not.toContain('hw1-ada');
    expect(mocks.isLaunchOnly).toHaveBeenCalledWith('student-1');
  });

  it('leaves anyone else their repositories and team steps', async () => {
    mocks.isLaunchOnly.mockResolvedValue(false);
    const data = await loader(args());
    expect(data.repos.map(r => r.name)).toEqual(['hw1-ada']);
    expect(data.needsTeam.map(t => t.slug)).toEqual(['hw2']);
  });
});
