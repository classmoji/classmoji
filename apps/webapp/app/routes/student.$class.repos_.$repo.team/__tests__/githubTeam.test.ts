/**
 * The student team form makes a Github team of its own (never one the
 * organization already has: teams are organization-wide, so a team of the
 * same name may be another class's), stores the slug Github gave it, and
 * joins or leaves a team's Github team only after checking it is that
 * team's own.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => {
  class TeamServiceError extends Error {
    code: string;
    constructor(code: string, message: string) {
      super(message);
      this.code = code;
    }
  }
  return {
    TeamServiceError,
    findBySlug: vi.fn(),
    findUserTeamByTag: vi.fn(),
    findById: vi.fn(),
    createWithMembershipAndTag: vi.fn(),
    addMemberToTeam: vi.fn(),
    removeMemberFromTeam: vi.fn(),
    createGithubTeam: vi.fn(),
    requireOwnProviderTeam: vi.fn(),
    addTeamMember: vi.fn(),
    removeTeamMember: vi.fn(),
    deleteTeam: vi.fn(),
    trigger: vi.fn(),
  };
});

vi.mock('~/utils/helpers', () => ({
  assertClassroomAccess: vi.fn(async () => ({
    userId: 'user-1',
    classroom: {
      id: 'class-1',
      slug: 'cs1-25f',
      status: 'ACTIVE',
      git_organization: { provider: 'GITHUB' },
    },
    membership: { role: 'STUDENT' },
  })),
  assertClassroomMutationAllowed: vi.fn(),
}));
vi.mock('@classmoji/auth/refusal-audit', () => ({ recordMutationRefusal: vi.fn() }));
vi.mock('~/utils/auditActor.server', () => ({ auditActor: vi.fn(async () => null) }));

const ORG = { provider: 'GITHUB', login: 'cs1-org', github_installation_id: '1' };
vi.mock('@classmoji/services', () => ({
  ClassmojiService: {
    repository: {
      findByClassroomSlugAndModuleSlug: vi.fn(async () => ({
        id: 'repo-1',
        title: 'Lab',
        slug: 'lab',
        type: 'GROUP',
        team_formation_mode: 'SELF_FORMED',
        team_formation_deadline: null,
        max_team_size: 3,
        is_published: true,
      })),
    },
    organizationTag: { findOrCreate: vi.fn(async () => ({ tag: { id: 'tag-1' } })) },
    classroom: {
      findById: vi.fn(async () => ({ id: 'class-1', slug: 'cs1-25f', git_organization: ORG })),
    },
    team: {
      findBySlugAndClassroomId: (...a: unknown[]) => mocks.findBySlug(...a),
      findUserTeamByTag: (...a: unknown[]) => mocks.findUserTeamByTag(...a),
      findById: (...a: unknown[]) => mocks.findById(...a),
      createWithMembershipAndTag: (...a: unknown[]) => mocks.createWithMembershipAndTag(...a),
    },
    teamMembership: {
      addMemberToTeam: (...a: unknown[]) => mocks.addMemberToTeam(...a),
      removeMemberFromTeam: (...a: unknown[]) => mocks.removeMemberFromTeam(...a),
    },
    teamAdmin: {
      createGithubTeam: (...a: unknown[]) => mocks.createGithubTeam(...a),
      requireOwnProviderTeam: (...a: unknown[]) => mocks.requireOwnProviderTeam(...a),
    },
  },
  getGitProvider: () => ({
    addTeamMember: (...a: unknown[]) => mocks.addTeamMember(...a),
    removeTeamMember: (...a: unknown[]) => mocks.removeTeamMember(...a),
    deleteTeam: (...a: unknown[]) => mocks.deleteTeam(...a),
  }),
  isReservedSlug: (slug: string) => slug.endsWith('-students') || slug.endsWith('-assistants'),
  TeamServiceError: mocks.TeamServiceError,
  teamServiceErrorText: (error: Error) => error.message.replace(/^\[team\]\s*/, ''),
}));

vi.mock('@classmoji/database', () => ({
  default: () => ({
    user: { findUnique: vi.fn(async () => ({ login: 'ada', accounts: undefined })) },
  }),
  GIT_IDENTITY: {},
}));
vi.mock('@classmoji/utils/error-report', () => ({ reportError: vi.fn() }));
vi.mock('@trigger.dev/sdk/v3', () => ({
  tasks: { trigger: (...a: unknown[]) => mocks.trigger(...a) },
}));
vi.mock('@trigger.dev/sdk', () => ({
  auth: { createPublicToken: vi.fn(async () => 'tok') },
  tasks: { trigger: (...a: unknown[]) => mocks.trigger(...a) },
}));
vi.mock('@classmoji/ui-components', () => ({ useCallout: () => ({ show: vi.fn() }) }));
vi.mock('~/utils/classroomStatusModals', () => ({ useClassroomStatusModals: () => ({}) }));

const { action } = await import('../route.tsx');

const post = (intent: string, fields: Record<string, string>) => {
  const body = new FormData();
  for (const [k, v] of Object.entries(fields)) body.set(k, v);
  return action({
    params: { class: 'cs1-25f', repo: 'lab' },
    request: new Request(`http://localhost/student/cs1-25f/repos/lab/team?/${intent}`, {
      method: 'POST',
      body,
    }),
  } as never);
};

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(console, 'error').mockImplementation(() => {});
  mocks.findBySlug.mockResolvedValue(null);
  mocks.findUserTeamByTag.mockResolvedValue(null);
  mocks.createWithMembershipAndTag.mockResolvedValue({ team: { id: 'team-b' } });
});

describe('creating a team', () => {
  it('stores the slug Github gave its own team, and uses it for the member and the repo', async () => {
    // Another class's "blue-team" holds the name: the class-specific one is used.
    mocks.createGithubTeam.mockResolvedValue({
      team: { id: 8, slug: 'blue-team-cs1-25f', name: 'blue-team cs1-25f' },
      classSpecific: true,
    });

    const result = await post('create', { teamName: 'Blue Team' });

    expect(mocks.createGithubTeam).toHaveBeenCalledWith(
      expect.objectContaining({
        orgLogin: 'cs1-org',
        classroomId: 'class-1',
        classroomSlug: 'cs1-25f',
        name: 'blue-team',
      })
    );
    expect(mocks.createWithMembershipAndTag).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'Blue Team', slug: 'blue-team-cs1-25f', providerId: 8 }),
      null
    );
    expect(mocks.addTeamMember).toHaveBeenCalledWith('cs1-org', 'blue-team-cs1-25f', 'ada');
    expect(mocks.trigger).toHaveBeenCalledWith(
      'create_git_repos',
      expect.objectContaining({ logins: ['blue-team-cs1-25f'] }),
      expect.anything()
    );
    expect(mocks.deleteTeam).not.toHaveBeenCalled();
    expect(result).toMatchObject({ success: expect.any(String) });
  });

  it('says why, writing nothing, when no name of the team is free', async () => {
    mocks.createGithubTeam.mockRejectedValue(
      new mocks.TeamServiceError(
        'name_collision',
        '[team] "blue-team" is taken by another team in the Github organization cs1-org, and so is its class-specific name "blue-team cs1-25f". Choose another name.'
      )
    );

    const result = await post('create', { teamName: 'Blue Team' });

    expect(result).toEqual({
      error:
        '"blue-team" is taken by another team in the Github organization cs1-org, and so is its class-specific name "blue-team cs1-25f". Choose another name.',
    });
    expect(mocks.createWithMembershipAndTag).not.toHaveBeenCalled();
    expect(mocks.addTeamMember).not.toHaveBeenCalled();
  });

  it('deletes the team it made when another request of the class took the name first', async () => {
    mocks.createGithubTeam.mockResolvedValue({
      team: { id: 8, slug: 'blue-team', name: 'blue-team' },
      classSpecific: false,
    });
    mocks.createWithMembershipAndTag.mockRejectedValue(
      Object.assign(new Error('unique'), { code: 'P2002' })
    );

    const result = await post('create', { teamName: 'Blue Team' });

    expect(mocks.deleteTeam).toHaveBeenCalledWith('cs1-org', 'blue-team');
    expect(result).toEqual({ error: 'A team with this name already exists' });
    expect(mocks.addTeamMember).not.toHaveBeenCalled();
  });
});

describe('joining and leaving', () => {
  const TEAM = {
    id: 'team-1',
    classroom_id: 'class-1',
    name: 'Blue Team',
    slug: 'blue-team',
    provider_id: '7',
    tags: [{ tag_id: 'tag-1' }],
    memberships: [],
  };

  it("joins the team's own Github team", async () => {
    mocks.findById.mockResolvedValue(TEAM);
    mocks.requireOwnProviderTeam.mockResolvedValue({ slug: 'blue-team', name: 'Blue Team' });

    await post('join', { teamId: 'team-1' });

    expect(mocks.requireOwnProviderTeam).toHaveBeenCalledWith(
      expect.anything(),
      'cs1-org',
      ORG,
      TEAM
    );
    expect(mocks.addTeamMember).toHaveBeenCalledWith('cs1-org', 'blue-team', 'ada');
  });

  it('joins no Github team when the team on its slug is not its own', async () => {
    mocks.findById.mockResolvedValue(TEAM);
    mocks.requireOwnProviderTeam.mockRejectedValue(
      new mocks.TeamServiceError('provider_team_mismatch', 'not its own')
    );

    const result = await post('join', { teamId: 'team-1' });

    expect(mocks.addMemberToTeam).toHaveBeenCalled();
    expect(mocks.addTeamMember).not.toHaveBeenCalled();
    expect(result).toMatchObject({ success: expect.any(String) });
  });

  it('leaves no Github team when the team on its slug is not its own', async () => {
    mocks.findUserTeamByTag.mockResolvedValue(TEAM);
    mocks.requireOwnProviderTeam.mockRejectedValue(
      new mocks.TeamServiceError('provider_team_mismatch', 'not its own')
    );

    await post('leave', {});

    expect(mocks.removeMemberFromTeam).toHaveBeenCalled();
    expect(mocks.removeTeamMember).not.toHaveBeenCalled();
  });
});
