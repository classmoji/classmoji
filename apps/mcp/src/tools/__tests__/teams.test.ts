/**
 * Unit tests for the team tools.
 *
 * Security focus: the classroomId handed to every service call comes from the
 * ToolContext, never from args; an unknown or foreign team/tag is the uniform
 * scopedNotFound with no further service call; team_members_add refuses logins
 * that are not classroom members BEFORE anything reaches the team service; no
 * mutation is left un-audited, and every audit row names the team; and no
 * response echoes a raw service row (team.findByClassroomId carries full
 * member User records).
 *
 * `@classmoji/services` is mocked (factory idiom) INCLUDING TeamServiceError,
 * so the handlers' `instanceof` mapping runs against the same class the tests
 * throw — no real GitHub calls.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ToolContext } from '../../mcp/registry.ts';

const mocks = vi.hoisted(() => ({
  createTeam: vi.fn(),
  deleteTeam: vi.fn(),
  renameTeam: vi.fn(),
  addTeamMembers: vi.fn(),
  removeTeamMember: vi.fn(),
  addTeamTags: vi.fn(),
  removeTeamTag: vi.fn(),
  findTeamsByClassroomId: vi.fn(),
  findMembershipsByClassroomId: vi.fn(),
  auditCreate: vi.fn(),
  tagFindOrCreate: vi.fn(),
}));

vi.mock('@classmoji/services', () => {
  // Same shape as the real service error; the tools branch on `instanceof`, so
  // the class the handler imports must be the class the test constructs.
  class TeamServiceError extends Error {
    code: string;
    constructor(code: string, message: string) {
      super(message);
      this.name = 'TeamServiceError';
      this.code = code;
    }
  }
  return {
    TeamServiceError,
    // The reason→phrase mapper is pure; the tools only need it to produce a
    // non-empty phrase per code, so the fake keeps the test independent of the
    // exact wording.
    describeTeamFailureReason: (reason: string) => `reason:${reason}`,
    // The real text rule: the message without its `[team]` tag, capitalized.
    teamServiceErrorText: (error: Error) => {
      const text = error.message.replace(/^\[team\]\s*/, '');
      return text.charAt(0).toUpperCase() + text.slice(1);
    },
    ClassmojiService: {
      teamAdmin: {
        createTeam: (...a: unknown[]) => mocks.createTeam(...a),
        deleteTeam: (...a: unknown[]) => mocks.deleteTeam(...a),
        renameTeam: (...a: unknown[]) => mocks.renameTeam(...a),
        addTeamMembers: (...a: unknown[]) => mocks.addTeamMembers(...a),
        removeTeamMember: (...a: unknown[]) => mocks.removeTeamMember(...a),
        addTeamTags: (...a: unknown[]) => mocks.addTeamTags(...a),
        removeTeamTag: (...a: unknown[]) => mocks.removeTeamTag(...a),
      },
      team: { findByClassroomId: (...a: unknown[]) => mocks.findTeamsByClassroomId(...a) },
      classroomMembership: {
        findByClassroomId: (...a: unknown[]) => mocks.findMembershipsByClassroomId(...a),
      },
      audit: {
        create: (...a: unknown[]) => mocks.auditCreate(...a),
        record: (row: unknown) =>
          import('../../__tests__/support/auditRecord.ts').then(m =>
            m.recordThrough(r => mocks.auditCreate(r))(row)
          ),
      },
      organizationTag: { findOrCreate: (...a: unknown[]) => mocks.tagFindOrCreate(...a) },
    },
  };
});

const { TeamServiceError } = await import('@classmoji/services');
const {
  teamCreateTool,
  teamDeleteTool,
  teamRenameTool,
  teamMembersAddTool,
  teamMemberRemoveTool,
  teamTagAddTool,
  teamTagRemoveTool,
  tagCreateTool,
  TAG_NAME_MAX_LENGTH,
  TAG_REQUIRED_MESSAGES,
} = await import('../teams.ts');

const CTX: ToolContext = {
  viewer: { userId: 'owner-1', clientId: 'c', scopes: new Set(['read', 'write']) },
  classroom: {
    classroomId: 'class-1',
    role: 'OWNER',
    status: 'ACTIVE',
    membership: { id: 'm-1', role: 'OWNER' },
    classroom: { settings: {} },
  },
} as unknown as ToolContext;

function parse(result: { content: Array<{ text: string }> }) {
  return JSON.parse(result.content[0].text);
}

/** What the team service answers about the row it wrote for the call. */
const WRITTEN = { written: 1, missed: 0 };

/** The actor `serviceActor` builds for CTX: the team service records each change for it. */
const actorFor = (tool: string) => ({
  userId: 'owner-1',
  role: 'OWNER',
  tool,
  impersonatedBy: null,
  clientId: 'c',
  via: 'mcp',
});

/**
 * A team row shaped like team.findByClassroomId returns it — memberships carry
 * FULL User records (contact PII), which is exactly what must never be echoed.
 */
const TEAM_ROW = {
  id: 'team-1',
  name: 'Team Rocket',
  slug: 'team-rocket',
  is_visible: false,
  created_at: new Date('2026-01-01T00:00:00Z'),
  memberships: [
    { id: 'tm-1', user: { id: 'u-1', login: 'ada', email: 'ada@x.edu', school_id: 'S1' } },
  ],
  tags: [
    { id: 'tt-1', tag_id: 'tag-1', tag: { id: 'tag-1', name: 'frontend' } },
    { id: 'tt-2', tag_id: 'tag-2', tag: { id: 'tag-2', name: 'week-3' } },
  ],
};

/** No response may carry member PII or raw relation rows from a service row. */
function expectNoServiceRowLeak(payload: unknown) {
  const text = JSON.stringify(payload);
  expect(text).not.toContain('memberships');
  expect(text).not.toContain('ada@x.edu');
  expect(text).not.toContain('school_id');
  expect(text).not.toContain('created_at');
}

/** Every teamAdmin mutation mock, for "the service was never reached" asserts. */
const teamAdminMocks = () => [
  mocks.createTeam,
  mocks.deleteTeam,
  mocks.renameTeam,
  mocks.addTeamMembers,
  mocks.removeTeamMember,
  mocks.addTeamTags,
  mocks.removeTeamTag,
];

beforeEach(() => {
  for (const m of Object.values(mocks)) m.mockReset();
  mocks.auditCreate.mockResolvedValue(undefined);
  mocks.findTeamsByClassroomId.mockResolvedValue([TEAM_ROW]);
  mocks.findMembershipsByClassroomId.mockResolvedValue([
    { role: 'STUDENT', user: { id: 'u-1', login: 'ada', email: 'ada@x.edu' } },
    { role: 'ASSISTANT', user: { id: 'u-2', login: 'Grace' } },
    { role: 'STUDENT', user: null },
  ]);
});

describe('team_create', () => {
  const ARGS = { classroom: 'org/w26', name: 'Team Rocket', tag_ids: ['tag-1'] };

  it('creates via the service using ctx classroomId; the service records it', async () => {
    mocks.createTeam.mockResolvedValue({
      audit: WRITTEN,
      team: { id: 'team-1', name: 'Team Rocket', slug: 'team-rocket', isVisible: false },
      tagsAdded: ['tag-1'],
      tagsFailed: [{ tagId: 'tag-9', error: 'invalid' }],
    });

    const payload = parse(await teamCreateTool.handler(ARGS, CTX));
    expect(payload).toEqual({
      success: true,
      team: { id: 'team-1', name: 'Team Rocket', slug: 'team-rocket', is_visible: false },
      tags_added: ['tag-1'],
      // The service's closed reason vocabulary, plus its phrase.
      tags_failed: [{ tag_id: 'tag-9', error: 'invalid', error_description: expect.any(String) }],
    });

    // classroomId comes from ctx, never from args; is_visible defaults to false.
    expect(mocks.createTeam).toHaveBeenCalledWith({
      actor: actorFor('team_create'),
      classroomId: 'class-1',
      name: 'Team Rocket',
      isVisible: false,
      tagIds: ['tag-1'],
    });

    // The service writes the row, for the actor above; the tool writes none.
    expect(mocks.auditCreate).not.toHaveBeenCalled();
  });

  it('passes is_visible through when set', async () => {
    mocks.createTeam.mockResolvedValue({
      audit: WRITTEN,
      team: { id: 'team-1', name: 'Team Rocket', slug: 'team-rocket', isVisible: true },
      tagsAdded: ['tag-1'],
      tagsFailed: [],
    });

    const payload = parse(await teamCreateTool.handler({ ...ARGS, is_visible: true }, CTX));
    expect(payload.team.is_visible).toBe(true);
    expect(mocks.createTeam).toHaveBeenCalledWith(
      expect.objectContaining({ isVisible: true, tagIds: ['tag-1'] })
    );
  });

  it('requires tag_ids with at least one id in the schema', () => {
    // The registry validates inputSchema before the handler runs, so a call
    // without a tag never reaches the service.
    const tagIds = teamCreateTool.inputSchema.tag_ids;
    expect(tagIds.safeParse(undefined).success).toBe(false);
    expect(tagIds.safeParse([]).success).toBe(false);
    expect(tagIds.safeParse(['']).success).toBe(false);
    expect(tagIds.safeParse(['tag-1']).success).toBe(true);
  });

  it('maps tag_required to invalid_params with its fixed sentence and audits nothing', async () => {
    // Every id the caller sent belongs to another classroom (or none exists):
    // the service refuses before any GitHub call.
    mocks.createTeam.mockRejectedValue(
      new TeamServiceError('tag_required', '[team] a team needs at least one tag of this classroom')
    );

    const error = await teamCreateTool
      .handler({ ...ARGS, tag_ids: ['foreign-tag'] }, CTX)
      .catch((e: unknown) => e);
    expect(error).toMatchObject({
      kind: 'invalid_params',
      code: 'tag_required',
      message: TAG_REQUIRED_MESSAGES.create,
    });
    // The fixed sentence, never the service's own text.
    expect((error as Error).message).not.toContain('[team]');
    expect(mocks.auditCreate).not.toHaveBeenCalled();
  });

  it('maps a tag deleted mid-create (a foreign-key violation) to tag_required, and audits nothing', async () => {
    // The service checked the tags, then one was deleted before the team's
    // write; the write fails P2003 and the service removes the GitHub team.
    mocks.createTeam.mockRejectedValue(
      Object.assign(new Error('Foreign key constraint violated'), { code: 'P2003' })
    );

    const error = await teamCreateTool.handler(ARGS, CTX).catch((e: unknown) => e);
    expect(error).toMatchObject({
      kind: 'invalid_params',
      code: 'tag_required',
      message: TAG_REQUIRED_MESSAGES.create_tag_gone,
    });
    expect((error as Error).message).not.toContain('Foreign key');
    expect(mocks.auditCreate).not.toHaveBeenCalled();
  });

  it('maps reserved_name to invalid_params and audits nothing', async () => {
    mocks.createTeam.mockRejectedValue(
      new TeamServiceError('reserved_name', '[team] "w26-students" is reserved for classroom teams')
    );

    await expect(teamCreateTool.handler(ARGS, CTX)).rejects.toMatchObject({
      kind: 'invalid_params',
      message: '"w26-students" is reserved for classroom teams',
    });
    expect(mocks.auditCreate).not.toHaveBeenCalled();
  });

  it('maps name_collision to invalid_params', async () => {
    mocks.createTeam.mockRejectedValue(
      new TeamServiceError('name_collision', '[team] a team named "Team Rocket" already exists')
    );

    await expect(teamCreateTool.handler(ARGS, CTX)).rejects.toMatchObject({
      kind: 'invalid_params',
      message: 'A team named "Team Rocket" already exists',
    });
  });

  it('maps no_org_configured to invalid_params without echoing the internal id', async () => {
    mocks.createTeam.mockRejectedValue(
      new TeamServiceError('no_org_configured', '[team] classroom class-1 has no git organization')
    );

    await expect(teamCreateTool.handler(ARGS, CTX)).rejects.toMatchObject({
      kind: 'invalid_params',
      message:
        'This classroom has no linked Github organization or Gitlab group — teams cannot be managed',
    });
  });

  it('carries a tighter rate-limit bucket than the default (each call creates a GitHub team)', () => {
    expect(teamCreateTool.rateLimit).toEqual({ capacity: 5, refillPerSecond: 0.05 });
  });

  it('lets an unexpected service failure through for the generic wrapper', async () => {
    mocks.createTeam.mockRejectedValue(new Error('boom'));
    await expect(teamCreateTool.handler(ARGS, CTX)).rejects.toThrow('boom');
  });
});

describe('team_delete', () => {
  const ARGS = { classroom: 'org/w26', team: 'team-rocket', confirm: true as const };

  it('deletes via the service, which records it for the caller', async () => {
    mocks.deleteTeam.mockResolvedValue({
      audit: WRITTEN,
      id: 'team-1',
      name: 'Team Rocket',
      slug: 'team-rocket',
      removedFromProvider: true,
      reposDeleted: 0,
      deletedRepoNames: [],
    });

    const payload = parse(await teamDeleteTool.handler(ARGS, CTX));
    expect(payload).toMatchObject({
      success: true,
      id: 'team-1',
      slug: 'team-rocket',
      removed_from_provider: true,
      repos_deleted: 0,
    });

    expect(mocks.deleteTeam).toHaveBeenCalledWith({
      actor: actorFor('team_delete'),
      classroomId: 'class-1',
      slugOrId: 'team-rocket',
      deleteOnProvider: false,
    });

    // The service writes the row, for the actor above; the tool writes none.
    expect(mocks.auditCreate).not.toHaveBeenCalled();
  });

  it('reports removed_from_provider:false when the GitHub team was already gone', async () => {
    mocks.deleteTeam.mockResolvedValue({
      audit: WRITTEN,
      id: 'team-1',
      name: 'Team Rocket',
      slug: 'team-rocket',
      removedFromProvider: false,
      reposDeleted: 0,
      deletedRepoNames: [],
    });

    const payload = parse(await teamDeleteTool.handler(ARGS, CTX));
    expect(payload.removed_from_provider).toBe(false);
  });

  it('carries the blast radius into the response and the message', async () => {
    mocks.deleteTeam.mockResolvedValue({
      audit: WRITTEN,
      id: 'team-1',
      name: 'Team Rocket',
      slug: 'team-rocket',
      removedFromProvider: true,
      reposDeleted: 3,
      deletedRepoNames: ['hw1-team-rocket', 'hw2-team-rocket', 'hw3-team-rocket'],
    });

    const payload = parse(await teamDeleteTool.handler(ARGS, CTX));
    expect(payload.repos_deleted).toBe(3);
    expect(payload.deleted_repo_names).toEqual([
      'hw1-team-rocket',
      'hw2-team-rocket',
      'hw3-team-rocket',
    ]);
    expect(payload.message).toBe(
      "Team 'team-rocket' was removed from Classmoji; the Github team and repositories were " +
        'left in place. 3 linked repository record(s) were deleted with it, along with their ' +
        'submissions, grades and analytics.'
    );
    expect(payload).not.toHaveProperty('provider_repos_deleted');
  });

  it('with delete_on_github, says how many repos went on Github and why the rest were left', async () => {
    mocks.deleteTeam.mockResolvedValue({
      audit: WRITTEN,
      id: 'team-1',
      name: 'Team Rocket',
      slug: 'team-rocket',
      removedFromProvider: true,
      reposDeleted: 3,
      deletedRepoNames: ['hw1-team-rocket', 'hw2-team-rocket', 'hw3-team-rocket'],
      providerReposDeleted: 1,
      providerReposLeft: { not_found: 1, elsewhere: 1 },
    });

    const payload = parse(await teamDeleteTool.handler({ ...ARGS, delete_on_github: true }, CTX));
    expect(payload).toMatchObject({
      provider_repos_deleted: 1,
      provider_repos_left: { not_found: 1, elsewhere: 1 },
    });
    // The provider part is the note the web Teams page shows (teamProviderDeleteNote).
    expect(payload.message).toBe(
      "Team 'team-rocket' was removed from Classmoji. 3 linked repository record(s) were " +
        'deleted with it, along with their submissions, grades and analytics. ' +
        'The team was deleted on Github. ' +
        "One of the team's repositories was deleted on Github. " +
        "Classmoji can't find one of the team's repositories on Github (it was deleted, or " +
        'Classmoji lost access to it). ' +
        "One of the team's repositories is in another organization now, so it was left there."
    );
  });

  it("with delete_on_github, says when the team isn't linked to a Github team, so none was deleted", async () => {
    mocks.deleteTeam.mockResolvedValue({
      audit: WRITTEN,
      id: 'team-1',
      name: 'Team Rocket',
      slug: 'team-rocket',
      removedFromProvider: false,
      reposDeleted: 0,
      deletedRepoNames: [],
      providerReposDeleted: 0,
      providerReposLeft: {},
      providerTeamLeft: true,
    });

    const payload = parse(await teamDeleteTool.handler({ ...ARGS, delete_on_github: true }, CTX));
    expect(payload).toMatchObject({ removed_from_provider: false, provider_team_left: true });
    expect(payload.message).toBe(
      "Team 'team-rocket' was removed from Classmoji. This team isn't linked to a Github team, " +
        'so nothing was changed on Github.'
    );
  });

  it('with delete_on_github, says when the team was already gone there', async () => {
    mocks.deleteTeam.mockResolvedValue({
      audit: WRITTEN,
      id: 'team-1',
      name: 'Team Rocket',
      slug: 'team-rocket',
      removedFromProvider: false,
      reposDeleted: 0,
      deletedRepoNames: [],
      providerReposDeleted: 0,
      providerReposLeft: {},
    });

    const payload = parse(await teamDeleteTool.handler({ ...ARGS, delete_on_github: true }, CTX));
    expect(payload.removed_from_provider).toBe(false);
    expect(payload.message).toBe(
      "Team 'team-rocket' was removed from Classmoji. The team was already gone on Github."
    );
  });

  it('uses Gitlab words on a Gitlab classroom', async () => {
    mocks.deleteTeam.mockResolvedValue({
      audit: WRITTEN,
      id: 'team-1',
      name: 'Team Rocket',
      slug: 'team-rocket',
      removedFromProvider: true,
      reposDeleted: 2,
      deletedRepoNames: ['hw1-team-rocket', 'hw2-team-rocket'],
      providerReposDeleted: 0,
      providerReposLeft: { elsewhere: 2 },
    });
    const gitlabCtx = {
      ...CTX,
      classroom: {
        ...CTX.classroom,
        classroom: { settings: {}, git_organization: { provider: 'GITLAB' } },
      },
    } as unknown as ToolContext;

    const payload = parse(
      await teamDeleteTool.handler({ ...ARGS, delete_on_github: true }, gitlabCtx)
    );
    expect(payload.message).toContain(
      'The team was deleted on Gitlab. ' +
        "None of the team's repositories were deleted on Gitlab. " +
        "2 of the team's repositories are in another group now, so they were left there."
    );
  });

  it('refuses an unknown / cross-classroom team and audits nothing', async () => {
    mocks.deleteTeam.mockRejectedValue(
      new TeamServiceError('team_not_found', '[team] no team "nope" in classroom class-1')
    );

    await expect(teamDeleteTool.handler(ARGS, CTX)).rejects.toMatchObject({
      kind: 'not_found',
      message: 'Team not found in this classroom',
    });
    expect(mocks.auditCreate).not.toHaveBeenCalled();
  });

  it('requires confirm:true in the schema (destructive gate)', () => {
    // The registry validates inputSchema before the handler runs, so the gate
    // lives in the schema: only the literal `true` is accepted.
    const confirm = teamDeleteTool.inputSchema.confirm;
    expect(confirm.safeParse(true).success).toBe(true);
    expect(confirm.safeParse(false).success).toBe(false);
    expect(confirm.safeParse(undefined).success).toBe(false);
  });
});

describe('team_rename', () => {
  const ARGS = { classroom: 'org/w26', team: 'team-rocket', new_name: 'Team Magma' };

  it('renames via the service, which records it for the caller', async () => {
    mocks.renameTeam.mockResolvedValue({
      audit: WRITTEN,
      teamId: 'team-1',
      newName: 'Team Magma',
      newSlug: 'team-magma',
      renamedRepos: ['hw1-team-magma'],
      failed: [],
    });

    const payload = parse(await teamRenameTool.handler(ARGS, CTX));
    expect(payload).toMatchObject({
      success: true,
      team_id: 'team-1',
      new_name: 'Team Magma',
      new_slug: 'team-magma',
      renamed_repos: ['hw1-team-magma'],
      failed: [],
      failed_count: 0,
    });
    expect(payload.warning).toBeUndefined();

    expect(mocks.renameTeam).toHaveBeenCalledWith({
      actor: actorFor('team_rename'),
      classroomId: 'class-1',
      slugOrId: 'team-rocket',
      newName: 'Team Magma',
    });

    // The service writes the row, for the actor above; the tool writes none.
    expect(mocks.auditCreate).not.toHaveBeenCalled();
  });

  it('surfaces failed repository renames prominently (they cannot be retried)', async () => {
    mocks.renameTeam.mockResolvedValue({
      audit: WRITTEN,
      teamId: 'team-1',
      newName: 'Team Magma',
      newSlug: 'team-magma',
      renamedRepos: ['hw1-team-magma'],
      failed: [{ name: 'hw2-team-rocket', error: 'provider_error' }],
    });

    const payload = parse(await teamRenameTool.handler(ARGS, CTX));
    // The service's closed reason vocabulary, plus its phrase — never a raw
    // provider message.
    expect(payload.failed).toEqual([
      {
        name: 'hw2-team-rocket',
        error: 'provider_error',
        error_description: expect.any(String),
      },
    ]);
    expect(payload.failed_count).toBe(1);
    // Top-level, not buried: the client must not miss a partial rename.
    expect(payload.warning).toContain('hw2-team-rocket');
    expect(payload.warning).toContain('by hand');
    expect(payload.message).toContain('old name');
  });

  it('refuses an unknown / cross-classroom team and audits nothing', async () => {
    mocks.renameTeam.mockRejectedValue(
      new TeamServiceError('team_not_found', '[team] no team "nope" in classroom class-1')
    );

    await expect(teamRenameTool.handler(ARGS, CTX)).rejects.toMatchObject({
      kind: 'not_found',
      message: 'Team not found in this classroom',
    });
    expect(mocks.auditCreate).not.toHaveBeenCalled();
  });

  it('maps provider_unsupported to invalid_params', async () => {
    mocks.renameTeam.mockRejectedValue(
      new TeamServiceError(
        'provider_unsupported',
        '[team] renaming a team is only supported for GitHub organizations'
      )
    );

    await expect(teamRenameTool.handler(ARGS, CTX)).rejects.toMatchObject({
      kind: 'invalid_params',
      message: 'Renaming a team is only supported for GitHub organizations',
    });
  });

  it('maps name_refused (taken or not allowed on Github) to invalid_params, in its own words', async () => {
    mocks.renameTeam.mockRejectedValue(
      new TeamServiceError(
        'name_refused',
        '[team] That name is taken or not allowed on Github. Choose another name.'
      )
    );

    await expect(teamRenameTool.handler(ARGS, CTX)).rejects.toMatchObject({
      kind: 'invalid_params',
      message: 'That name is taken or not allowed on Github. Choose another name.',
    });
    expect(mocks.auditCreate).not.toHaveBeenCalled();
  });

  it('says so when the team is not linked to a Github team: renamed in Classmoji only', async () => {
    mocks.renameTeam.mockResolvedValue({
      teamId: 'team-1',
      newName: 'Team Blast',
      newSlug: 'team-rocket',
      renamedRepos: [],
      failed: [],
      providerSkipped: 'not_own',
      unchanged: false,
      audit: WRITTEN,
    });

    const result = parse(await teamRenameTool.handler(ARGS, CTX));
    expect(result.provider_skipped).toBe('not_own');
    expect(result.message).toBe(
      "Team renamed to 'Team Blast' in Classmoji; its Github team and repositories keep their " +
        "names. This team isn't linked to a Github team, so nothing was changed on Github."
    );
    expect(String(result.message)).not.toMatch(/slug/);
  });

  it('says nothing changed when the team already has the name', async () => {
    mocks.renameTeam.mockResolvedValue({
      teamId: 'team-1',
      newName: 'Team Rocket',
      newSlug: 'team-rocket',
      renamedRepos: [],
      failed: [],
      providerSkipped: null,
      unchanged: true,
      audit: { written: 0, missed: 0 },
    });

    const result = parse(await teamRenameTool.handler(ARGS, CTX));
    expect(result).toMatchObject({
      unchanged: true,
      message: 'The team already has that name; nothing was changed.',
    });
  });

  it('refuses a name another team of the classroom has, in the words every surface uses', async () => {
    mocks.renameTeam.mockRejectedValue(
      new TeamServiceError(
        'name_collision',
        '[team] A team with that name already exists in this classroom.'
      )
    );

    await expect(teamRenameTool.handler(ARGS, CTX)).rejects.toMatchObject({
      kind: 'invalid_params',
      message: 'A team with that name already exists in this classroom.',
    });
  });
});

describe('team_members_add', () => {
  const ARGS = { classroom: 'org/w26', team: 'team-rocket', logins: ['ada', 'Grace'] };

  it('adds classroom members via the service, which records it for the caller', async () => {
    mocks.addTeamMembers.mockResolvedValue({
      audit: WRITTEN,
      succeeded: [{ login: 'ada', user_id: 'u-1' }],
      failed: [{ login: 'Grace', error: 'provider_error' }],
      noGitAccountUserIds: [],
    });

    const payload = parse(await teamMembersAddTool.handler(ARGS, CTX));
    expect(payload).toEqual({
      success: true,
      team_id: 'team-1',
      team_slug: 'team-rocket',
      succeeded: ['ada'],
      succeeded_user_ids: ['u-1'],
      succeeded_count: 1,
      failed: [{ login: 'Grace', error: 'provider_error', error_description: expect.any(String) }],
      failed_count: 1,
    });
    expectNoServiceRowLeak(payload);

    expect(mocks.addTeamMembers).toHaveBeenCalledWith({
      actor: actorFor('team_members_add'),
      classroomId: 'class-1',
      slugOrId: 'team-rocket',
      logins: ['ada', 'Grace'],
      userIds: [],
    });

    // The service writes the row, for the actor above; the tool writes none.
    expect(mocks.auditCreate).not.toHaveBeenCalled();
  });

  it('says nothing changed on Github only when no login reached it', async () => {
    mocks.addTeamMembers.mockResolvedValue({
      audit: WRITTEN,
      succeeded: [
        { login: 'ada', user_id: 'u-1' },
        { login: 'Grace', user_id: 'u-2' },
      ],
      failed: [],
      noGitAccountUserIds: [],
      providerSkipped: 'gone',
      providerAdded: [],
      providerSkippedLogins: ['ada', 'Grace'],
    });

    const payload = parse(await teamMembersAddTool.handler(ARGS, CTX));
    expect(payload.provider_skipped).toBe('gone');
    expect(payload).not.toHaveProperty('provider_skipped_logins');
    expect(payload.message).toContain('so nothing was changed on Github');
  });

  it('names the logins added in Classmoji only when the Github team went partway through', async () => {
    mocks.addTeamMembers.mockResolvedValue({
      audit: WRITTEN,
      succeeded: [
        { login: 'ada', user_id: 'u-1' },
        { login: 'Grace', user_id: 'u-2' },
      ],
      failed: [],
      noGitAccountUserIds: [],
      providerSkipped: 'gone',
      providerAdded: ['ada'],
      providerSkippedLogins: ['Grace'],
    });

    const payload = parse(await teamMembersAddTool.handler(ARGS, CTX));
    expect(payload.provider_skipped).toBe('gone');
    expect(payload.provider_skipped_logins).toEqual(['Grace']);
    expect(payload.message).toContain('Grace was added in Classmoji only');
    expect(payload.message).not.toContain('nothing was changed');
  });

  it('rejects logins that are not classroom members BEFORE any service call', async () => {
    await expect(
      teamMembersAddTool.handler({ ...ARGS, logins: ['ada', 'mallory'] }, CTX)
    ).rejects.toMatchObject({
      kind: 'invalid_params',
      data: { logins: ['mallory'] },
    });

    // Nothing was attempted: no GitHub call, no membership write, no audit row.
    for (const mock of teamAdminMocks()) expect(mock).not.toHaveBeenCalled();
    expect(mocks.auditCreate).not.toHaveBeenCalled();
  });

  it('takes a member’s user id only where students need no git account', async () => {
    mocks.addTeamMembers.mockResolvedValue({
      audit: WRITTEN,
      succeeded: [],
      failed: [],
      noGitAccountUserIds: [],
    });
    const userId = '5c1d8e0b-3f47-4a62-9b8e-7d2c6a1f4e90';
    mocks.findMembershipsByClassroomId.mockResolvedValue([
      { role: 'STUDENT', user_id: userId, user: { id: userId, login: null } },
    ]);

    // A classroom whose students have git accounts: a user id names no one.
    await expect(
      teamMembersAddTool.handler({ ...ARGS, logins: [userId] }, CTX)
    ).rejects.toMatchObject({ kind: 'invalid_params', data: { logins: [userId] } });
    expect(mocks.addTeamMembers).not.toHaveBeenCalled();

    const NO_GIT_CTX = {
      ...CTX,
      classroom: {
        ...(CTX.classroom as object),
        classroom: { settings: {}, students_use_git: false },
      },
    } as unknown as ToolContext;
    await teamMembersAddTool.handler({ ...ARGS, logins: [userId] }, NO_GIT_CTX);
    expect(mocks.addTeamMembers).toHaveBeenCalledWith(
      expect.objectContaining({ classroomId: 'class-1', logins: [], userIds: [userId] })
    );
    // Someone who is no member of the classroom is still refused there.
    await expect(
      teamMembersAddTool.handler({ ...ARGS, logins: ['not-a-member-id'] }, NO_GIT_CTX)
    ).rejects.toMatchObject({ kind: 'invalid_params' });
  });

  it('matches classroom membership case-insensitively and dedupes repeats', async () => {
    mocks.addTeamMembers.mockResolvedValue({
      audit: WRITTEN,
      succeeded: [{ login: 'ada', user_id: 'u-1' }],
      failed: [],
      noGitAccountUserIds: [],
    });

    // 'Ada', '@ada' and 'ada' are one person; 'grace' matches the stored 'Grace'.
    await teamMembersAddTool.handler({ ...ARGS, logins: ['Ada', '@ada', 'grace'] }, CTX);

    expect(mocks.addTeamMembers).toHaveBeenCalledWith(
      expect.objectContaining({ logins: ['Ada', 'grace'] })
    );
  });

  describe('by user id', () => {
    const LEARNER = '7d0f5a2e-4b1c-4e8a-9f3d-2a6b8c1e0f11';
    const OUTSIDER = '0b8e7c6d-5a4f-4e3d-8c2b-1a0f9e8d7c6b';
    beforeEach(() => {
      mocks.findMembershipsByClassroomId.mockResolvedValue([
        { role: 'STUDENT', user_id: 'u-1', user: { id: 'u-1', login: 'ada' } },
        // An LMS learner: a member with no git login.
        { role: 'STUDENT', user_id: LEARNER, user: { id: LEARNER, login: null } },
      ]);
    });

    it('adds a learner with no git account by id, in Classmoji only', async () => {
      mocks.addTeamMembers.mockResolvedValue({
        audit: WRITTEN,
        succeeded: [
          { login: 'ada', user_id: 'u-1' },
          { login: null, user_id: LEARNER },
        ],
        failed: [],
        noGitAccountUserIds: [LEARNER],
      });

      const payload = parse(
        await teamMembersAddTool.handler(
          {
            classroom: 'org/w26',
            team: 'team-rocket',
            logins: ['ada'],
            user_ids: [LEARNER, LEARNER],
          },
          CTX
        )
      );
      expect(payload).toMatchObject({
        succeeded: ['ada'],
        succeeded_user_ids: ['u-1', LEARNER],
        succeeded_count: 2,
        no_git_account_user_ids: [LEARNER],
      });
      // Repeated ids are one person; the service gets each id once.
      expect(mocks.addTeamMembers).toHaveBeenCalledWith({
        actor: actorFor('team_members_add'),
        classroomId: 'class-1',
        slugOrId: 'team-rocket',
        logins: ['ada'],
        userIds: [LEARNER],
      });
      expect(mocks.auditCreate).not.toHaveBeenCalled();
    });

    it('refuses an id that is not a classroom member BEFORE any service call', async () => {
      await expect(
        teamMembersAddTool.handler(
          { classroom: 'org/w26', team: 'team-rocket', user_ids: [LEARNER, OUTSIDER] },
          CTX
        )
      ).rejects.toMatchObject({
        kind: 'invalid_params',
        data: { logins: [], user_ids: [OUTSIDER] },
      });
      for (const mock of teamAdminMocks()) expect(mock).not.toHaveBeenCalled();
      expect(mocks.auditCreate).not.toHaveBeenCalled();
    });

    it('needs at least one person and at most 100 in all', async () => {
      await expect(
        teamMembersAddTool.handler({ classroom: 'org/w26', team: 'team-rocket' }, CTX)
      ).rejects.toMatchObject({ kind: 'invalid_params' });
      const logins = Array.from({ length: 60 }, (_, i) => `l${i}`);
      const ids = Array.from(
        { length: 41 },
        (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`
      );
      await expect(
        teamMembersAddTool.handler(
          { classroom: 'org/w26', team: 'team-rocket', logins, user_ids: ids },
          CTX
        )
      ).rejects.toMatchObject({ kind: 'invalid_params' });
      for (const mock of teamAdminMocks()) expect(mock).not.toHaveBeenCalled();
    });

    it('counts a member named by id and by login once toward the 100', async () => {
      const id = (i: number) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`;
      mocks.findMembershipsByClassroomId.mockResolvedValue(
        Array.from({ length: 101 }, (_, i) => ({
          role: 'STUDENT',
          user_id: id(i),
          user: { id: id(i), login: `m${i}` },
        }))
      );
      mocks.addTeamMembers.mockResolvedValue({
        audit: WRITTEN,
        succeeded: [],
        failed: [],
        noGitAccountUserIds: [],
      });
      const ids = Array.from({ length: 60 }, (_, i) => id(i));
      // The same 60 people by login (one as '@M0'), plus 40 others: 100 in all.
      const logins = [
        '@M0',
        ...Array.from({ length: 59 }, (_, i) => `m${i + 1}`),
        ...Array.from({ length: 40 }, (_, i) => `m${i + 60}`),
      ];
      await teamMembersAddTool.handler(
        { classroom: 'org/w26', team: 'team-rocket', logins, user_ids: ids },
        CTX
      );
      expect(mocks.addTeamMembers).toHaveBeenCalledWith(
        expect.objectContaining({ logins: logins.slice(60), userIds: ids })
      );

      // One more person past the 100 is refused, before any service call.
      mocks.addTeamMembers.mockClear();
      await expect(
        teamMembersAddTool.handler(
          {
            classroom: 'org/w26',
            team: 'team-rocket',
            logins: [...logins.slice(60), 'm100'],
            user_ids: ids,
          },
          CTX
        )
      ).rejects.toMatchObject({ kind: 'invalid_params' });
      expect(mocks.addTeamMembers).not.toHaveBeenCalled();
    });

    it('takes only uuid ids in the schema', () => {
      const userIds = teamMembersAddTool.inputSchema.user_ids;
      expect(userIds.safeParse(['not-a-uuid']).success).toBe(false);
      expect(userIds.safeParse([LEARNER]).success).toBe(true);
      expect(teamMemberRemoveTool.inputSchema.user_id.safeParse('u-1').success).toBe(false);
    });
  });

  it('refuses an unknown / cross-classroom team before the membership check', async () => {
    mocks.findTeamsByClassroomId.mockResolvedValue([TEAM_ROW]);

    await expect(
      teamMembersAddTool.handler({ ...ARGS, team: 'not-a-team' }, CTX)
    ).rejects.toMatchObject({
      kind: 'not_found',
      message: 'Team not found in this classroom',
    });

    // The team lookup is classroom-scoped, and nothing else ran — not even the
    // membership check, which is what "before" means here.
    expect(mocks.findTeamsByClassroomId).toHaveBeenCalledWith('class-1');
    expect(mocks.findMembershipsByClassroomId).not.toHaveBeenCalled();
    for (const mock of teamAdminMocks()) expect(mock).not.toHaveBeenCalled();
    expect(mocks.auditCreate).not.toHaveBeenCalled();
  });
});

describe('team_member_remove', () => {
  const ARGS = { classroom: 'org/w26', team: 'team-rocket', login: 'ada' };

  it('removes via the service, which records it for the caller', async () => {
    mocks.removeTeamMember.mockResolvedValue({
      audit: WRITTEN,
      teamId: 'team-1',
      login: 'ada',
      removed: true,
    });

    const payload = parse(await teamMemberRemoveTool.handler(ARGS, CTX));
    expect(payload).toMatchObject({
      success: true,
      team_id: 'team-1',
      login: 'ada',
      removed: true,
    });

    expect(mocks.removeTeamMember).toHaveBeenCalledWith({
      actor: actorFor('team_member_remove'),
      classroomId: 'class-1',
      slugOrId: 'team-rocket',
      login: 'ada',
    });

    // The service writes the row, for the actor above; the tool writes none.
    expect(mocks.auditCreate).not.toHaveBeenCalled();
  });

  it('is idempotent: a non-member still succeeds and reports removed:false', async () => {
    mocks.removeTeamMember.mockResolvedValue({
      audit: WRITTEN,
      teamId: 'team-1',
      login: 'ada',
      removed: false,
    });

    const payload = parse(await teamMemberRemoveTool.handler(ARGS, CTX));
    expect(payload).toMatchObject({ success: true, removed: false });
    expect(payload.message).toContain('no membership row');
    expect(teamMemberRemoveTool.annotations).toMatchObject({ idempotent: true });
  });

  it('keeps mapping the service user_not_found as a backstop', async () => {
    // The pre-check makes this branch unreachable through the tool, but the
    // mapping stays: the service is the shared path, not a private one.
    mocks.removeTeamMember.mockRejectedValue(
      new TeamServiceError('user_not_found', '[team] no user with login nope')
    );

    await expect(teamMemberRemoveTool.handler(ARGS, CTX)).rejects.toMatchObject({
      kind: 'not_found',
      message: 'No Classmoji user with that login',
    });
    expect(mocks.auditCreate).not.toHaveBeenCalled();
  });

  it('refuses a login that is not a classroom member BEFORE any service call', async () => {
    await expect(
      teamMemberRemoveTool.handler({ ...ARGS, login: 'mallory' }, CTX)
    ).rejects.toMatchObject({
      kind: 'invalid_params',
      data: { logins: ['mallory'] },
    });

    for (const mock of teamAdminMocks()) expect(mock).not.toHaveBeenCalled();
    expect(mocks.auditCreate).not.toHaveBeenCalled();
  });

  it('answers a login with no Classmoji user exactly as it answers a non-member', async () => {
    // Both refusals must look identical, so the tool never reports whether an
    // account exists on the platform.
    const nonMember = await teamMemberRemoveTool
      .handler({ ...ARGS, login: 'grace-from-another-class' }, CTX)
      .catch((e: unknown) => e);
    const unknownUser = await teamMemberRemoveTool
      .handler({ ...ARGS, login: 'nobody-at-all' }, CTX)
      .catch((e: unknown) => e);

    const shape = (e: unknown) => ({
      kind: (e as { kind: string }).kind,
      message: (e as { message: string }).message.replace(/: .*$/, ''),
    });
    expect(shape(nonMember)).toEqual(shape(unknownUser));
    expect(shape(nonMember).kind).toBe('invalid_params');
  });

  it('matches classroom membership case-insensitively', async () => {
    mocks.removeTeamMember.mockResolvedValue({
      audit: WRITTEN,
      teamId: 'team-1',
      login: 'Grace',
      removed: true,
    });

    // The roster stores 'Grace'; '@grace' is the same person.
    await teamMemberRemoveTool.handler({ ...ARGS, login: '@grace' }, CTX);

    expect(mocks.removeTeamMember).toHaveBeenCalledWith(
      expect.objectContaining({ login: '@grace' })
    );
  });

  describe('by user id', () => {
    const LEARNER = '7d0f5a2e-4b1c-4e8a-9f3d-2a6b8c1e0f11';
    const OUTSIDER = '0b8e7c6d-5a4f-4e3d-8c2b-1a0f9e8d7c6b';
    const BY_ID = { classroom: 'org/w26', team: 'team-rocket', user_id: LEARNER };
    beforeEach(() => {
      mocks.findMembershipsByClassroomId.mockResolvedValue([
        { role: 'STUDENT', user_id: LEARNER, user: { id: LEARNER, login: null } },
      ]);
    });

    it('removes a learner with no login by id', async () => {
      mocks.removeTeamMember.mockResolvedValue({
        audit: WRITTEN,
        teamId: 'team-1',
        login: null,
        userId: LEARNER,
        removed: true,
      });

      const payload = parse(await teamMemberRemoveTool.handler(BY_ID, CTX));
      expect(payload).toMatchObject({ login: null, user_id: LEARNER, removed: true });
      expect(payload.message).toBe('The member was removed from the team.');
      expect(mocks.removeTeamMember).toHaveBeenCalledWith({
        actor: actorFor('team_member_remove'),
        classroomId: 'class-1',
        slugOrId: 'team-rocket',
        userId: LEARNER,
      });
    });

    it('refuses an id that is not a classroom member BEFORE any service call', async () => {
      await expect(
        teamMemberRemoveTool.handler({ ...BY_ID, user_id: OUTSIDER }, CTX)
      ).rejects.toMatchObject({ kind: 'invalid_params', data: { user_ids: [OUTSIDER] } });
      for (const mock of teamAdminMocks()) expect(mock).not.toHaveBeenCalled();
    });

    it('removes someone who left the classroom but is still on the team', async () => {
      mocks.findTeamsByClassroomId.mockResolvedValue([
        { ...TEAM_ROW, memberships: [{ id: 'tm-2', user_id: OUTSIDER, user: { id: OUTSIDER } }] },
      ]);
      mocks.removeTeamMember.mockResolvedValue({
        audit: WRITTEN,
        teamId: 'team-1',
        login: null,
        userId: OUTSIDER,
        removed: true,
      });

      const payload = parse(
        await teamMemberRemoveTool.handler({ ...BY_ID, user_id: OUTSIDER }, CTX)
      );
      expect(payload).toMatchObject({ user_id: OUTSIDER, removed: true });
      expect(mocks.removeTeamMember).toHaveBeenCalledWith(
        expect.objectContaining({ userId: OUTSIDER })
      );
    });

    it('takes exactly one of login and user_id', async () => {
      await expect(
        teamMemberRemoveTool.handler({ ...BY_ID, login: 'ada' }, CTX)
      ).rejects.toMatchObject({ kind: 'invalid_params' });
      await expect(
        teamMemberRemoveTool.handler({ classroom: 'org/w26', team: 'team-rocket' }, CTX)
      ).rejects.toMatchObject({ kind: 'invalid_params' });
      for (const mock of teamAdminMocks()) expect(mock).not.toHaveBeenCalled();
    });
  });

  it('refuses an unknown / cross-classroom team', async () => {
    mocks.removeTeamMember.mockRejectedValue(
      new TeamServiceError('team_not_found', '[team] no team "nope" in classroom class-1')
    );

    await expect(teamMemberRemoveTool.handler(ARGS, CTX)).rejects.toMatchObject({
      kind: 'not_found',
      message: 'Team not found in this classroom',
    });
  });
});

describe('team_tag_add', () => {
  const ARGS = { classroom: 'org/w26', team: 'team-rocket', tag_ids: ['tag-1', 'tag-9'] };

  it('attaches tags via the service, which records it for the caller', async () => {
    mocks.addTeamTags.mockResolvedValue({
      audit: WRITTEN,
      added: ['tag-1'],
      failed: [{ tagId: 'tag-9', error: 'invalid' }],
    });

    const payload = parse(await teamTagAddTool.handler(ARGS, CTX));
    expect(payload).toEqual({
      success: true,
      team_id: 'team-1',
      team_slug: 'team-rocket',
      added: ['tag-1'],
      added_count: 1,
      failed: [{ tag_id: 'tag-9', error: 'invalid', error_description: expect.any(String) }],
      failed_count: 1,
    });
    expectNoServiceRowLeak(payload);

    expect(mocks.addTeamTags).toHaveBeenCalledWith({
      actor: actorFor('team_tag_add'),
      classroomId: 'class-1',
      slugOrId: 'team-rocket',
      tagIds: ['tag-1', 'tag-9'],
    });

    // The service writes the row, for the actor above; the tool writes none.
    expect(mocks.auditCreate).not.toHaveBeenCalled();
  });

  it('refuses an unknown / cross-classroom team with zero service calls', async () => {
    await expect(
      teamTagAddTool.handler({ ...ARGS, team: 'other-class-team' }, CTX)
    ).rejects.toMatchObject({ kind: 'not_found', message: 'Team not found in this classroom' });
    for (const mock of teamAdminMocks()) expect(mock).not.toHaveBeenCalled();
    expect(mocks.auditCreate).not.toHaveBeenCalled();
  });
});

describe('team_tag_remove', () => {
  const REMOVED = { teamTagId: 'tt-1', teamId: 'team-1', tagId: 'tag-1', audit: WRITTEN };

  it('resolves the TeamTag row from a tag name and detaches it via the service', async () => {
    mocks.removeTeamTag.mockResolvedValue(REMOVED);

    const payload = parse(
      await teamTagRemoveTool.handler(
        { classroom: 'org/w26', team: 'team-rocket', tag_name: 'frontend' },
        CTX
      )
    );
    expect(payload).toEqual({
      success: true,
      team_id: 'team-1',
      team_slug: 'team-rocket',
      tag_id: 'tag-1',
      tag_name: 'frontend',
      team_tag_id: 'tt-1',
    });
    expectNoServiceRowLeak(payload);

    // The row id is resolved in-handler (list_teams exposes tag names only) and
    // the service stays the single mutation path.
    expect(mocks.removeTeamTag).toHaveBeenCalledWith({
      actor: actorFor('team_tag_remove'),
      classroomId: 'class-1',
      teamTagId: 'tt-1',
    });

    // The service writes the row, for the actor above; the tool writes none.
    expect(mocks.auditCreate).not.toHaveBeenCalled();
  });

  it('accepts a tag id as well', async () => {
    mocks.removeTeamTag.mockResolvedValue({
      ...REMOVED,
      teamTagId: 'tt-2',
      tagId: 'tag-2',
    });

    const payload = parse(
      await teamTagRemoveTool.handler(
        { classroom: 'org/w26', team: 'team-1', tag_id: 'tag-2' },
        CTX
      )
    );
    expect(payload).toMatchObject({ tag_id: 'tag-2', team_tag_id: 'tt-2' });
    expect(mocks.removeTeamTag).toHaveBeenCalledWith({
      actor: actorFor('team_tag_remove'),
      classroomId: 'class-1',
      teamTagId: 'tt-2',
    });
  });

  it('falls back to a case-insensitive name match', async () => {
    mocks.removeTeamTag.mockResolvedValue(REMOVED);

    await teamTagRemoveTool.handler(
      { classroom: 'org/w26', team: 'team-rocket', tag_name: 'FrontEnd' },
      CTX
    );
    expect(mocks.removeTeamTag).toHaveBeenCalledWith({
      actor: actorFor('team_tag_remove'),
      classroomId: 'class-1',
      teamTagId: 'tt-1',
    });
  });

  it('refuses an ambiguous case-insensitive name instead of guessing', async () => {
    mocks.findTeamsByClassroomId.mockResolvedValue([
      {
        ...TEAM_ROW,
        tags: [
          { id: 'tt-1', tag_id: 'tag-1', tag: { id: 'tag-1', name: 'frontend' } },
          { id: 'tt-3', tag_id: 'tag-3', tag: { id: 'tag-3', name: 'Frontend' } },
        ],
      },
    ]);

    await expect(
      teamTagRemoveTool.handler(
        { classroom: 'org/w26', team: 'team-rocket', tag_name: 'FRONTEND' },
        CTX
      )
    ).rejects.toMatchObject({ kind: 'invalid_params' });
    expect(mocks.removeTeamTag).not.toHaveBeenCalled();
  });

  it('prefers the exact name when a case-variant also exists', async () => {
    mocks.findTeamsByClassroomId.mockResolvedValue([
      {
        ...TEAM_ROW,
        tags: [
          { id: 'tt-1', tag_id: 'tag-1', tag: { id: 'tag-1', name: 'frontend' } },
          { id: 'tt-3', tag_id: 'tag-3', tag: { id: 'tag-3', name: 'Frontend' } },
        ],
      },
    ]);
    mocks.removeTeamTag.mockResolvedValue({
      ...REMOVED,
      teamTagId: 'tt-3',
      tagId: 'tag-3',
    });

    await teamTagRemoveTool.handler(
      { classroom: 'org/w26', team: 'team-rocket', tag_name: 'Frontend' },
      CTX
    );
    expect(mocks.removeTeamTag).toHaveBeenCalledWith({
      actor: actorFor('team_tag_remove'),
      classroomId: 'class-1',
      teamTagId: 'tt-3',
    });
  });

  it('refuses a tag that is not on this team (uniform scopedNotFound)', async () => {
    await expect(
      teamTagRemoveTool.handler(
        { classroom: 'org/w26', team: 'team-rocket', tag_name: 'backend' },
        CTX
      )
    ).rejects.toMatchObject({ kind: 'not_found', message: 'Tag not found in this classroom' });
    expect(mocks.removeTeamTag).not.toHaveBeenCalled();
    expect(mocks.auditCreate).not.toHaveBeenCalled();
  });

  it('refuses an unknown / cross-classroom team with zero service calls', async () => {
    await expect(
      teamTagRemoveTool.handler(
        { classroom: 'org/w26', team: 'other-class-team', tag_name: 'frontend' },
        CTX
      )
    ).rejects.toMatchObject({ kind: 'not_found', message: 'Team not found in this classroom' });
    expect(mocks.findTeamsByClassroomId).toHaveBeenCalledWith('class-1');
    for (const mock of teamAdminMocks()) expect(mock).not.toHaveBeenCalled();
  });

  it("maps tag_required (the team's last tag) to invalid_params and audits nothing", async () => {
    // The service counts the team's tags under a row lock and refuses the last
    // one; the handler does not pre-check, so the mock decides.
    mocks.removeTeamTag.mockRejectedValue(
      new TeamServiceError('tag_required', "[team] a team's last tag cannot be removed")
    );

    const error = await teamTagRemoveTool
      .handler({ classroom: 'org/w26', team: 'team-rocket', tag_name: 'frontend' }, CTX)
      .catch((e: unknown) => e);
    expect(error).toMatchObject({
      kind: 'invalid_params',
      code: 'tag_required',
      message: TAG_REQUIRED_MESSAGES.remove,
    });
    expect((error as Error).message).not.toContain('[team]');
    expect(mocks.removeTeamTag).toHaveBeenCalledWith({
      actor: actorFor('team_tag_remove'),
      classroomId: 'class-1',
      teamTagId: 'tt-1',
    });
    expect(mocks.auditCreate).not.toHaveBeenCalled();
  });

  it('requires one of tag_name / tag_id', async () => {
    await expect(
      teamTagRemoveTool.handler({ classroom: 'org/w26', team: 'team-rocket' }, CTX)
    ).rejects.toMatchObject({ kind: 'invalid_params', message: 'Provide tag_name or tag_id' });
    expect(mocks.findTeamsByClassroomId).not.toHaveBeenCalled();
  });
});

describe('tag_create', () => {
  const ARGS = { classroom: 'org/cs1-w26', name: 'workshop-pairs' };
  const WRITTEN = { written: 1, missed: 0 };
  const NONE = { written: 0, missed: 0 };
  /** serviceActor for this tool: the tag service writes the TAGS row. */
  const TAG_ACTOR = expect.objectContaining({ tool: 'tag_create', via: 'mcp', role: 'OWNER' });

  it('creates the tag in the ctx classroom, recorded by the service for its actor', async () => {
    mocks.tagFindOrCreate.mockResolvedValue({
      tag: { id: 'tag-9', name: 'workshop-pairs', classroom_id: 'class-1' },
      created: true,
      audit: WRITTEN,
    });

    const payload = parse(await tagCreateTool.handler(ARGS, CTX));

    expect(mocks.tagFindOrCreate).toHaveBeenCalledExactlyOnceWith(
      'class-1',
      'workshop-pairs',
      TAG_ACTOR
    );
    expect(payload).toMatchObject({
      success: true,
      created: true,
      tag: { id: 'tag-9', name: 'workshop-pairs' },
    });
    // Allow-listed: the raw row (classroom_id etc.) is never echoed.
    expect(payload.tag).toEqual({ id: 'tag-9', name: 'workshop-pairs' });
    // The tool writes no row of its own.
    expect(mocks.auditCreate).not.toHaveBeenCalled();
  });

  it('marks the call when the service could not write its row', async () => {
    mocks.tagFindOrCreate.mockResolvedValue({
      tag: { id: 'tag-9', name: 'workshop-pairs' },
      created: true,
      audit: { written: 0, missed: 1 },
    });
    const ctx = { ...CTX } as typeof CTX;
    await tagCreateTool.handler(ARGS, ctx);
    expect((ctx as { auditIncomplete?: boolean }).auditIncomplete).toBe(true);
  });

  it('returns an existing tag with created:false and writes no audit row', async () => {
    mocks.tagFindOrCreate.mockResolvedValue({
      tag: { id: 'tag-1', name: 'workshop-pairs' },
      created: false,
      audit: NONE,
    });

    const payload = parse(await tagCreateTool.handler(ARGS, CTX));

    expect(payload).toMatchObject({ created: false, tag: { id: 'tag-1', name: 'workshop-pairs' } });
    expect(mocks.auditCreate).not.toHaveBeenCalled();
  });

  it('trims the name, on the wire and in the handler', async () => {
    mocks.tagFindOrCreate.mockResolvedValue({
      tag: { id: 'tag-9', name: 'Section A' },
      created: true,
      audit: WRITTEN,
    });

    expect(tagCreateTool.inputSchema.name.parse('  Section A  ')).toBe('Section A');
    await tagCreateTool.handler({ ...ARGS, name: '  Section A  ' }, CTX);
    expect(mocks.tagFindOrCreate).toHaveBeenCalledWith('class-1', 'Section A', TAG_ACTOR);
  });

  it('keeps the case the caller sent (names are case-sensitive, as in the web)', async () => {
    mocks.tagFindOrCreate.mockResolvedValue({
      tag: { id: 't', name: 'Frontend' },
      created: true,
      audit: WRITTEN,
    });
    await tagCreateTool.handler({ ...ARGS, name: 'Frontend' }, CTX);
    expect(mocks.tagFindOrCreate).toHaveBeenCalledWith('class-1', 'Frontend', TAG_ACTOR);
  });

  it('rejects an empty or whitespace-only name', async () => {
    expect(tagCreateTool.inputSchema.name.safeParse('').success).toBe(false);
    expect(tagCreateTool.inputSchema.name.safeParse('   ').success).toBe(false);
    await expect(tagCreateTool.handler({ ...ARGS, name: '   ' }, CTX)).rejects.toMatchObject({
      kind: 'invalid_params',
    });
    expect(mocks.tagFindOrCreate).not.toHaveBeenCalled();
  });

  it(`rejects a name longer than ${TAG_NAME_MAX_LENGTH} characters`, async () => {
    const tooLong = 'x'.repeat(TAG_NAME_MAX_LENGTH + 1);
    expect(tagCreateTool.inputSchema.name.safeParse(tooLong).success).toBe(false);
    expect(tagCreateTool.inputSchema.name.safeParse('x'.repeat(TAG_NAME_MAX_LENGTH)).success).toBe(
      true
    );
    await expect(tagCreateTool.handler({ ...ARGS, name: tooLong }, CTX)).rejects.toMatchObject({
      kind: 'invalid_params',
    });
    expect(mocks.tagFindOrCreate).not.toHaveBeenCalled();
  });

  it('is an OWNER-only, idempotent, non-destructive, closed-world write', () => {
    expect(tagCreateTool.roles).toEqual(['OWNER']);
    expect(tagCreateTool.scope).toBe('write');
    expect(tagCreateTool.annotations).toEqual({
      destructive: false,
      idempotent: true,
      openWorld: false,
    });
  });

  it('keeps its description under the 1,500 bytes a client will keep', () => {
    expect(new TextEncoder().encode(tagCreateTool.description).length).toBeLessThan(1500);
  });
});

describe('tool declarations', () => {
  const TOOLS = [
    teamCreateTool,
    teamDeleteTool,
    teamRenameTool,
    teamMembersAddTool,
    teamMemberRemoveTool,
    teamTagAddTool,
    teamTagRemoveTool,
    tagCreateTool,
  ];

  it('are all OWNER-only write tools taking a classroom argument', () => {
    for (const tool of TOOLS) {
      expect(tool.scope).toBe('write');
      expect(tool.roles).toEqual(['OWNER']);
      expect(tool.inputSchema.classroom).toBeDefined();
    }
  });

  it('declare the GitHub-touching tools as openWorld and the tag tools as local', () => {
    for (const tool of [
      teamCreateTool,
      teamDeleteTool,
      teamRenameTool,
      teamMembersAddTool,
      teamMemberRemoveTool,
    ]) {
      expect(tool.annotations?.openWorld).toBe(true);
    }
    expect(teamTagAddTool.annotations?.openWorld).toBe(false);
    expect(teamTagRemoveTool.annotations?.openWorld).toBe(false);
  });

  it('keep every description under the 1,500 UTF-8 bytes a client will keep', () => {
    for (const tool of TOOLS) {
      expect(new TextEncoder().encode(tool.description).length, tool.name).toBeLessThan(1500);
    }
  });

  it('state the tag rule in team_create and team_tag_remove', () => {
    expect(teamCreateTool.description).toContain('tag_ids is required');
    expect(teamTagRemoveTool.description).toContain('tag_required');
  });

  it('flag the removals as destructive and the additions as not', () => {
    expect(teamDeleteTool.annotations?.destructive).toBe(true);
    expect(teamMemberRemoveTool.annotations?.destructive).toBe(true);
    expect(teamTagRemoveTool.annotations?.destructive).toBe(true);
    expect(teamCreateTool.annotations?.destructive).toBe(false);
    expect(teamRenameTool.annotations?.destructive).toBe(false);
    expect(teamMembersAddTool.annotations?.destructive).toBe(false);
    expect(teamTagAddTool.annotations?.destructive).toBe(false);
  });
});
