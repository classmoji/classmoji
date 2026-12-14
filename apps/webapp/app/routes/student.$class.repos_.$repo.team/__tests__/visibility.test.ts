/**
 * The student team page answers only for a published repository: a student
 * gets a 404 (loader) or the "not available" refusal (action) for an
 * unpublished one, and the page carries only the repository's title. Its
 * owner and teachers reach it either way.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  assertClassroomAccess: vi.fn(),
  findRepository: vi.fn(),
  findTag: vi.fn(),
  tagUpsert: vi.fn(),
  findByTagId: vi.fn(),
  isLaunchOnly: vi.fn(),
  findOrCreateTag: vi.fn(),
}));

vi.mock('@classmoji/services/launch-only', () => ({
  isLaunchOnlyUser: (...a: unknown[]) => mocks.isLaunchOnly(...a),
}));
vi.mock('@classmoji/auth/refusal-audit', () => ({ recordMutationRefusal: vi.fn() }));
vi.mock('~/utils/auditActor.server', () => ({ auditActor: vi.fn(async () => null) }));

vi.mock('~/utils/helpers', () => ({
  assertClassroomAccess: (...a: unknown[]) => mocks.assertClassroomAccess(...a),
  assertClassroomMutationAllowed: vi.fn(),
}));

vi.mock('@classmoji/services', () => ({
  ClassmojiService: {
    repository: {
      findByClassroomSlugAndModuleSlug: (...a: unknown[]) => mocks.findRepository(...a),
    },
    organizationTag: {
      findByClassroomIdAndName: (...a: unknown[]) => mocks.findTag(...a),
      upsert: (...a: unknown[]) => mocks.tagUpsert(...a),
      findOrCreate: (...a: unknown[]) => mocks.findOrCreateTag(...a),
    },
    team: { findByTagId: (...a: unknown[]) => mocks.findByTagId(...a) },
  },
  getGitProvider: vi.fn(),
  isReservedSlug: () => false,
}));

vi.mock('@classmoji/database', () => ({ default: () => ({}), GIT_IDENTITY: {} }));
vi.mock('@trigger.dev/sdk/v3', () => ({ tasks: { trigger: vi.fn() } }));
vi.mock('@trigger.dev/sdk', () => ({ auth: { createPublicToken: vi.fn() } }));
vi.mock('@classmoji/ui-components', () => ({ useCallout: () => ({ show: vi.fn() }) }));
vi.mock('~/utils/classroomStatusModals', () => ({ useClassroomStatusModals: () => ({}) }));

/**
 * The learner-name rule's own logic runs (namerFrom); only the classroom's
 * mode and its staff, which come from the database, are set here.
 */
const names = vi.hoisted(() => ({ mode: 'full' as 'full' | 'first_initial' }));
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

const { loader, action } = await import('../route.tsx');

const REPO = {
  id: 'repo-1',
  title: 'Hidden Group',
  slug: 'hidden-group',
  template: 'template-repo',
  type: 'GROUP',
  team_formation_mode: 'SELF_FORMED',
  team_formation_deadline: null,
  max_team_size: 3,
  assignments: [{ id: 'a-1', title: 'Unreleased Assignment', is_published: false }],
};

const as = (role: string) =>
  mocks.assertClassroomAccess.mockResolvedValue({
    userId: 'user-1',
    classroom: { id: 'class-1', status: 'ACTIVE', git_organization: { provider: 'GITHUB' } },
    membership: { role },
  });

const args = (method = 'GET') =>
  ({
    params: { class: 'class-x', repo: 'hidden-group' },
    request: new Request('http://localhost/student/class-x/repos/hidden-group/team?/createTeam', {
      method,
      ...(method === 'POST'
        ? {
            body: JSON.stringify({ name: 'Blue' }),
            headers: { 'Content-Type': 'application/json' },
          }
        : {}),
    }),
  }) as never;

beforeEach(() => {
  vi.clearAllMocks();
  mocks.findTag.mockResolvedValue(null);
  mocks.findByTagId.mockResolvedValue([]);
  mocks.isLaunchOnly.mockResolvedValue(false);
});

describe('student team page, a learner with no git account', () => {
  it('says only that the repository needs a git account, and lists no teams', async () => {
    as('STUDENT');
    mocks.isLaunchOnly.mockResolvedValue(true);
    mocks.findRepository.mockResolvedValue({ ...REPO, is_published: true });
    mocks.findTag.mockResolvedValue({ id: 'tag-1' });
    mocks.findByTagId.mockResolvedValue([
      { id: 'team-1', name: 'Blue', memberships: [{ user_id: 'u-2', user: { id: 'u-2' } }] },
    ]);

    const result = (await loader(args())) as Record<string, unknown>;
    expect(result).toMatchObject({ needsGitAccount: true, teams: [] });
    expect(result.userTeam).toBeUndefined();
    expect(mocks.findTag).not.toHaveBeenCalled();
    expect(mocks.isLaunchOnly).toHaveBeenCalledWith('user-1');
  });

  it('refuses every team action with that message before writing anything', async () => {
    as('STUDENT');
    mocks.isLaunchOnly.mockResolvedValue(true);
    mocks.findRepository.mockResolvedValue({ ...REPO, is_published: true });

    const result = await action(args('POST'));
    expect(result).toEqual({ error: 'This assignment needs a Github or Gitlab account' });
    expect(mocks.findOrCreateTag).not.toHaveBeenCalled();
  });

  it('is not asked about staff, who keep the team page', async () => {
    as('TEACHER');
    mocks.findRepository.mockResolvedValue({ ...REPO, is_published: true });

    const result = (await loader(args())) as Record<string, unknown>;
    expect(result.needsGitAccount).toBe(false);
    expect(mocks.isLaunchOnly).not.toHaveBeenCalled();
  });
});

describe('student team page', () => {
  it('is a 404 for a student while the repository is unpublished', async () => {
    as('STUDENT');
    mocks.findRepository.mockResolvedValue({ ...REPO, is_published: false });

    await expect(loader(args())).rejects.toMatchObject({ status: 404 });
  });

  it('refuses the team actions to a student while the repository is unpublished', async () => {
    as('STUDENT');
    mocks.findRepository.mockResolvedValue({ ...REPO, is_published: false });

    const result = await action(args('POST'));
    expect(result).toMatchObject({ error: expect.stringContaining('not available') });
    expect(mocks.tagUpsert).not.toHaveBeenCalled();
  });

  it('shows a published repository by its title only', async () => {
    as('STUDENT');
    mocks.findRepository.mockResolvedValue({ ...REPO, is_published: true });

    const result = (await loader(args())) as Record<string, unknown>;
    expect(result.repository).toEqual({ title: 'Hidden Group' });
    expect(JSON.stringify(result)).not.toContain('Unreleased Assignment');
    expect(JSON.stringify(result)).not.toContain('template-repo');
  });

  describe('learner names', () => {
    const TEAMS = [
      {
        id: 'team-1',
        name: 'Blue',
        memberships: [
          { user_id: 'user-1', user: { id: 'user-1', name: 'Ada Lovelace', login: 'ada' } },
          { user_id: 'user-2', user: { id: 'user-2', name: 'Grace Hopper', login: 'grace' } },
        ],
      },
      {
        id: 'team-2',
        name: 'Red',
        memberships: [
          { user_id: 'user-3', user: { id: 'user-3', name: 'Alan Turing', login: 'alan' } },
        ],
      },
    ];
    const memberNames = async (userId: string, role: string) => {
      mocks.assertClassroomAccess.mockResolvedValue({
        userId,
        classroom: { id: 'class-1', status: 'ACTIVE', git_organization: { provider: 'GITHUB' } },
        membership: { role },
      });
      mocks.findRepository.mockResolvedValue({ ...REPO, is_published: true });
      mocks.findTag.mockResolvedValue({ id: 'tag-1' });
      mocks.findByTagId.mockResolvedValue(TEAMS);
      const result = (await loader(args())) as {
        teams: typeof TEAMS;
        userTeam: (typeof TEAMS)[number] | undefined;
      };
      return {
        teams: result.teams.map(t => t.memberships.map(m => m.user.name)),
        userTeam: result.userTeam?.memberships.map(m => m.user.name) ?? null,
      };
    };

    it("a student sees other learners in the classroom's mode, themself in full", async () => {
      names.mode = 'first_initial';
      expect(await memberNames('user-1', 'STUDENT')).toEqual({
        teams: [['Ada Lovelace', 'Grace H.'], ['Alan T.']],
        userTeam: ['Ada Lovelace', 'Grace H.'],
      });
      names.mode = 'full';
    });

    it('staff keep full names in that mode', async () => {
      names.mode = 'first_initial';
      expect((await memberNames('staff-1', 'TEACHER')).teams).toEqual([
        ['Ada Lovelace', 'Grace Hopper'],
        ['Alan Turing'],
      ]);
      names.mode = 'full';
    });

    const memberLogins = async (userId: string, role: string) => {
      mocks.assertClassroomAccess.mockResolvedValue({
        userId,
        classroom: { id: 'class-1', status: 'ACTIVE', git_organization: { provider: 'GITHUB' } },
        membership: { role },
      });
      mocks.findRepository.mockResolvedValue({ ...REPO, is_published: true });
      mocks.findTag.mockResolvedValue({ id: 'tag-1' });
      mocks.findByTagId.mockResolvedValue(TEAMS);
      const result = (await loader(args())) as {
        teams: typeof TEAMS;
        userTeam: (typeof TEAMS)[number] | undefined;
      };
      return {
        teams: result.teams.map(t => t.memberships.map(m => m.user.login)),
        userTeam: result.userTeam?.memberships.map(m => m.user.login) ?? null,
        sent: JSON.stringify(result),
      };
    };

    it('a student sees their teammates’ logins, and no other team’s where names shorten', async () => {
      names.mode = 'first_initial';
      const { teams, userTeam, sent } = await memberLogins('user-1', 'STUDENT');
      names.mode = 'full';
      expect(teams).toEqual([['ada', 'grace'], [null]]);
      expect(userTeam).toEqual(['ada', 'grace']);
      expect(sent).not.toContain('alan');
    });

    it('a student of another team gets that team’s logins, not this one’s', async () => {
      names.mode = 'first_initial';
      const { teams } = await memberLogins('user-3', 'STUDENT');
      names.mode = 'full';
      expect(teams).toEqual([[null, null], ['alan']]);
    });

    it('every login stays where names are shown in full, and for staff', async () => {
      expect((await memberLogins('user-1', 'STUDENT')).teams).toEqual([['ada', 'grace'], ['alan']]);
      names.mode = 'first_initial';
      const staff = await memberLogins('staff-1', 'TEACHER');
      names.mode = 'full';
      expect(staff.teams).toEqual([['ada', 'grace'], ['alan']]);
    });
  });

  it("is open to the classroom's owner and teachers either way", async () => {
    for (const role of ['OWNER', 'TEACHER']) {
      as(role);
      mocks.findRepository.mockResolvedValue({ ...REPO, is_published: false });
      const result = (await loader(args())) as Record<string, unknown>;
      expect(result.repository).toEqual({ title: 'Hidden Group' });
    }
  });
});
