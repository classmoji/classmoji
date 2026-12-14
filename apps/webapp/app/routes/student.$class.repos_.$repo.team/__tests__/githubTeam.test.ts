/**
 * The student team form makes its team through the team admin service
 * (`createStudentTeam`: a Github team of its own, never one the organization
 * already has) and uses the slug it answers. It joins or leaves a team's
 * Github team only when that team's own is found by the id on its row; a team
 * with none is joined or left in Classmoji only, and the student is told so.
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
    addMemberToTeam: vi.fn(),
    removeMemberFromTeam: vi.fn(),
    createStudentTeam: vi.fn(),
    checkProviderTeam: vi.fn(),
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
vi.mock('@classmoji/services/launch-only', () => ({ isLaunchOnlyUser: async () => false }));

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
    },
    teamMembership: {
      addMemberToTeam: (...a: unknown[]) => mocks.addMemberToTeam(...a),
      removeMemberFromTeam: (...a: unknown[]) => mocks.removeMemberFromTeam(...a),
    },
    teamAdmin: {
      createStudentTeam: (...a: unknown[]) => mocks.createStudentTeam(...a),
      checkProviderTeam: (...a: unknown[]) => mocks.checkProviderTeam(...a),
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
const reportError = vi.hoisted(() => vi.fn());
vi.mock('@classmoji/utils/error-report', () => ({ reportError }));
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

const SKIPPED_NOTES = {
  not_own:
    "This team isn't linked to a Github team, so your Github access didn't change. Let your instructor know.",
  gone: "This team's Github team was deleted or can't be reached, so your Github access didn't change. Let your instructor know.",
} as const;
const FAILED_NOTE = "Your Github team access couldn't be updated. Let your instructor know.";

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(console, 'error').mockImplementation(() => {});
  mocks.findBySlug.mockResolvedValue(null);
  mocks.findUserTeamByTag.mockResolvedValue(null);
  mocks.addTeamMember.mockResolvedValue(undefined);
  mocks.removeTeamMember.mockResolvedValue(undefined);
});

describe('creating a team', () => {
  it('makes it through the team admin service, and uses its slug for the member and the repo', async () => {
    // Another class's "blue-team" holds the name: the service used the class-specific one.
    mocks.createStudentTeam.mockResolvedValue({
      team: { id: 'team-b', name: 'Blue Team', slug: 'blue-team-cs1-25f' },
      classSpecific: true,
      audit: { written: 0, missed: 0 },
    });

    const result = await post('create', { teamName: 'Blue Team' });

    expect(mocks.createStudentTeam).toHaveBeenCalledWith({
      classroomId: 'class-1',
      name: 'Blue Team',
      userId: 'user-1',
      tagId: 'tag-1',
      actor: null,
    });
    expect(mocks.addTeamMember).toHaveBeenCalledWith('cs1-org', 'blue-team-cs1-25f', 'ada');
    expect(mocks.trigger).toHaveBeenCalledWith(
      'create_git_repos',
      expect.objectContaining({ logins: ['blue-team-cs1-25f'] }),
      expect.anything()
    );
    expect(mocks.deleteTeam).not.toHaveBeenCalled();
    expect(result).toMatchObject({ success: 'Team "Blue Team" created.' });
    expect((result as { note?: string }).note).toBeUndefined();
  });

  it("answers the service's refusal in its own words, starting nothing", async () => {
    mocks.createStudentTeam.mockRejectedValue(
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
    expect(mocks.addTeamMember).not.toHaveBeenCalled();
    expect(mocks.trigger).not.toHaveBeenCalled();
  });

  it('answers any other failure with a sentence of its own, never the error, and reports it', async () => {
    mocks.createStudentTeam.mockRejectedValue(new Error('secret upstream detail'));

    const result = await post('create', { teamName: 'Blue Team' });

    expect(result).toEqual({
      error: 'Failed to create team on Github. Please try again or contact your instructor.',
    });
    expect(reportError).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({ surface: 'team.create.github' })
    );
    expect(mocks.trigger).not.toHaveBeenCalled();
  });

  it('keeps the team and tells the student when they could not be added on Github', async () => {
    mocks.createStudentTeam.mockResolvedValue({
      team: { id: 'team-b', name: 'Blue Team', slug: 'blue-team' },
      classSpecific: false,
      audit: { written: 0, missed: 0 },
    });
    mocks.addTeamMember.mockRejectedValue(new Error('not in org'));

    const result = await post('create', { teamName: 'Blue Team' });

    expect(result).toMatchObject({
      success: 'Team "Blue Team" created.',
      note: FAILED_NOTE,
    });
    expect(mocks.trigger).toHaveBeenCalled();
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

  it("joins the team's own Github team, found by id, under its current slug", async () => {
    mocks.findById.mockResolvedValue(TEAM);
    mocks.checkProviderTeam.mockResolvedValue({
      state: 'own',
      slug: 'blue-renamed',
      name: 'Blue Renamed',
    });

    const result = await post('join', { teamId: 'team-1' });

    expect(mocks.checkProviderTeam).toHaveBeenCalledWith(expect.anything(), ORG, TEAM);
    expect(mocks.addTeamMember).toHaveBeenCalledWith('cs1-org', 'blue-renamed', 'ada');
    expect(result).toEqual({
      success: 'You have joined "Blue Team"',
      note: undefined,
    });
  });

  it.each(['not_own', 'gone'] as const)(
    'joins in Classmoji only, the row and the student told, when the team has no Github team (%s)',
    async state => {
      mocks.findById.mockResolvedValue(TEAM);
      mocks.checkProviderTeam.mockResolvedValue({ state });

      const result = await post('join', { teamId: 'team-1' });

      // Checked before the membership write, which records the skip.
      expect(mocks.checkProviderTeam.mock.invocationCallOrder[0]).toBeLessThan(
        mocks.addMemberToTeam.mock.invocationCallOrder[0]
      );
      expect(mocks.addMemberToTeam).toHaveBeenCalledWith(TEAM, 'user-1', null, state);
      expect(mocks.addTeamMember).not.toHaveBeenCalled();
      expect(result).toEqual({
        success: 'You have joined "Blue Team"',
        note: SKIPPED_NOTES[state],
      });
    }
  );

  it('joins in Classmoji and tells the student when Github cannot be reached', async () => {
    mocks.findById.mockResolvedValue(TEAM);
    mocks.checkProviderTeam.mockRejectedValue(new Error('rate limited'));

    const result = await post('join', { teamId: 'team-1' });

    // Github was not touched, and the row says why.
    expect(mocks.addMemberToTeam).toHaveBeenCalledWith(TEAM, 'user-1', null, 'unreachable');
    expect(mocks.addTeamMember).not.toHaveBeenCalled();
    expect(result).toEqual({
      success: 'You have joined "Blue Team"',
      note: FAILED_NOTE,
    });
  });

  it('leaves in Classmoji and tells the student when Github cannot be reached', async () => {
    mocks.findUserTeamByTag.mockResolvedValue(TEAM);
    mocks.checkProviderTeam.mockRejectedValue(new Error('rate limited'));

    const result = await post('leave', {});

    expect(mocks.removeMemberFromTeam).toHaveBeenCalledWith(TEAM, 'user-1', null, 'unreachable');
    expect(mocks.removeTeamMember).not.toHaveBeenCalled();
    expect(result).toEqual({
      success: 'You have left "Blue Team"',
      note: FAILED_NOTE,
    });
  });

  it("leaves the team's own Github team", async () => {
    mocks.findUserTeamByTag.mockResolvedValue(TEAM);
    mocks.checkProviderTeam.mockResolvedValue({
      state: 'own',
      slug: 'blue-team',
      name: null,
    });

    await post('leave', {});

    expect(mocks.removeMemberFromTeam).toHaveBeenCalledWith(TEAM, 'user-1', null, null);
    expect(mocks.removeTeamMember).toHaveBeenCalledWith('cs1-org', 'blue-team', 'ada');
  });

  it.each(['not_own', 'gone'] as const)(
    'leaves in Classmoji only, the row and the student told, when the team has no Github team (%s)',
    async state => {
      mocks.findUserTeamByTag.mockResolvedValue(TEAM);
      mocks.checkProviderTeam.mockResolvedValue({ state });

      const result = await post('leave', {});

      expect(mocks.checkProviderTeam.mock.invocationCallOrder[0]).toBeLessThan(
        mocks.removeMemberFromTeam.mock.invocationCallOrder[0]
      );
      expect(mocks.removeMemberFromTeam).toHaveBeenCalledWith(TEAM, 'user-1', null, state);
      expect(mocks.removeTeamMember).not.toHaveBeenCalled();
      expect(result).toEqual({
        success: 'You have left "Blue Team"',
        note: SKIPPED_NOTES[state],
      });
    }
  );
});
