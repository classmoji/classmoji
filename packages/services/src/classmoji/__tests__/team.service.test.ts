/**
 * Unit tests for teamAdmin — the team management logic extracted from the web
 * admin.$class.teams* actions so the MCP team tools can share it.
 *
 * Prisma, the git provider, the sibling services and the throttle are mocked.
 * The tests pin the two invariants the extraction exists to establish: every
 * mutation resolves its team through the classroom BEFORE anything reaches the
 * provider, and every bulk operation reports its per-item failures instead of
 * swallowing them. They also pin the tag rule: a team is created with at least
 * one tag of its classroom, written with its row, and keeps at least one.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

const teamFindFirst = vi.fn();
// The classroom name check (a lookup by `name`), apart from every other
// team lookup so each test drives it on its own.
const teamNameFindFirst = vi.fn();
const teamRowCreate = vi.fn();
const tagFindMany = vi.fn();
const teamTagFindFirst = vi.fn();
const teamTagCount = vi.fn();
const teamTagRowDelete = vi.fn();
const userFindFirst = vi.fn();
const userFindUnique = vi.fn();
const accountFindFirst = vi.fn();
const accountUpdate = vi.fn();
const queryRaw = vi.fn();
const membershipFindMany = vi.fn();
const transaction = vi.fn((fn: (tx: unknown) => unknown) => fn(client));

// The transaction client exposes the same model methods, so the assertions hold
// whether a call went through `$transaction` or not, plus the raw query used
// for the row lock.
const client = {
  team: {
    findFirst: (...a: unknown[]) =>
      (a[0] as { where?: { name?: unknown } } | undefined)?.where?.name !== undefined
        ? teamNameFindFirst(...a)
        : teamFindFirst(...a),
    create: (...a: unknown[]) => teamRowCreate(...a),
  },
  tag: { findMany: (...a: unknown[]) => tagFindMany(...a) },
  teamTag: {
    findFirst: (...a: unknown[]) => teamTagFindFirst(...a),
    count: (...a: unknown[]) => teamTagCount(...a),
    delete: (...a: unknown[]) => teamTagRowDelete(...a),
  },
  user: {
    findFirst: (...a: unknown[]) => userFindFirst(...a),
    findUnique: (...a: unknown[]) => userFindUnique(...a),
  },
  classroomMembership: { findMany: (...a: unknown[]) => membershipFindMany(...a) },
  account: {
    findFirst: (...a: unknown[]) => accountFindFirst(...a),
    update: (...a: unknown[]) => accountUpdate(...a),
  },
  $queryRaw: (...a: unknown[]) => queryRaw(...a),
  $transaction: (fn: (tx: unknown) => unknown) => transaction(fn),
};
vi.mock('@classmoji/database', async () => ({
  ...(await vi.importActual<typeof import('@classmoji/database/gitIdentity')>(
    '@classmoji/database/gitIdentity'
  )),

  default: () => client,
}));

const getTeam = vi.fn();
const getTeamById = vi.fn();
const createTeam = vi.fn();
const deleteTeam = vi.fn();
const updateTeam = vi.fn();
const updateRepo = vi.fn();
const addTeamMember = vi.fn();
const removeTeamMember = vi.fn();
const getLoginById = vi.fn();
const getRepositoryById = vi.fn();
const deleteRepository = vi.fn();
const deleteRepositoryById = vi.fn();
vi.mock('../../git/index.ts', () => ({
  getGitProvider: () => ({
    getTeam: (...a: unknown[]) => getTeam(...a),
    getTeamById: (...a: unknown[]) => getTeamById(...a),
    createTeam: (...a: unknown[]) => createTeam(...a),
    deleteTeam: (...a: unknown[]) => deleteTeam(...a),
    updateTeam: (...a: unknown[]) => updateTeam(...a),
    updateRepo: (...a: unknown[]) => updateRepo(...a),
    addTeamMember: (...a: unknown[]) => addTeamMember(...a),
    removeTeamMember: (...a: unknown[]) => removeTeamMember(...a),
    getLoginById: (...a: unknown[]) => getLoginById(...a),
    getRepositoryById: (...a: unknown[]) => getRepositoryById(...a),
    deleteRepository: (...a: unknown[]) => deleteRepository(...a),
    deleteRepositoryById: (...a: unknown[]) => deleteRepositoryById(...a),
  }),
}));

// The real audit funnel, watched: a delete that stops part way records its row.
const recordForActor = vi.fn();
vi.mock('../audit.service.ts', async importOriginal => {
  const actual = await importOriginal<typeof import('../audit.service.ts')>();
  recordForActor.mockImplementation(actual.recordForActor);
  return { ...actual, recordForActor: (...a: unknown[]) => recordForActor(...a) };
});

// Real timers would make every queued test wait 250ms per item.
vi.mock('../sleep.ts', () => ({ sleep: vi.fn(async () => {}) }));

const classroomFindById = vi.fn();
vi.mock('../classroom.service.ts', () => ({
  findById: (...a: unknown[]) => classroomFindById(...a),
}));

const teamCreate = vi.fn();
const teamDeleteBySlug = vi.fn();
const teamFindBySlug = vi.fn();
const teamFindByIdWithRepositories = vi.fn();
const teamRenameAndRepos = vi.fn();
const teamCreateWithMembershipAndTag = vi.fn();
vi.mock('../team.service.ts', () => ({
  createWithMembershipAndTag: (...a: unknown[]) => teamCreateWithMembershipAndTag(...a),
  create: (...a: unknown[]) => teamCreate(...a),
  deleteBySlug: (...a: unknown[]) => teamDeleteBySlug(...a),
  findBySlugAndClassroomId: (...a: unknown[]) => teamFindBySlug(...a),
  findByIdWithRepositories: (...a: unknown[]) => teamFindByIdWithRepositories(...a),
  renameAndRepos: (...a: unknown[]) => teamRenameAndRepos(...a),
}));

const addMemberToTeam = vi.fn();
const removeMemberFromTeam = vi.fn();
vi.mock('../teamMembership.service.ts', () => ({
  addMemberToTeam: (...a: unknown[]) => addMemberToTeam(...a),
  removeMemberFromTeam: (...a: unknown[]) => removeMemberFromTeam(...a),
}));

const teamTagCreate = vi.fn();
vi.mock('../teamTag.service.ts', () => ({
  create: (...a: unknown[]) => teamTagCreate(...a),
}));

const teamAdmin = await import('../teamAdmin.service.ts');
const { TeamServiceError } = teamAdmin;
// The real team.service, for the one test of its own write; teamAdmin above
// still gets the mock.
const teamService =
  await vi.importActual<typeof import('../team.service.ts')>('../team.service.ts');

const CLASSROOM = {
  id: 'class-1',
  slug: 'cs1-25f',
  git_organization: {
    id: 'org-1',
    login: 'cs1-org',
    provider: 'GITHUB',
    provider_id: '500',
  },
};

const TEAM = {
  id: 'team-1',
  name: 'Blue Team',
  slug: 'blue-team',
  is_visible: false,
  classroom_id: 'class-1',
  provider: 'GITHUB',
  provider_id: '7',
};

/** What a call with `actor: null` answers about its row: none owed. */
const NO_AUDIT = { written: 0, missed: 0 };

const notFound = (message = 'Not Found') => Object.assign(new Error(message), { status: 404 });
const taken = () => Object.assign(new Error('Validation Failed'), { status: 422 });

/** Github as the existing team sees it: its own team (id 7) on its slug, nothing else. */
const ownGithubTeam = async (_org: string, slug: string) => {
  if (slug === 'blue-team') return { id: 7, slug: 'blue-team', name: 'Blue Team' };
  throw notFound();
};
/** The same team found by its id in the organization (id 500): null for any other. */
const ownGithubTeamById = async (orgId: string, teamId: string) =>
  orgId === '500' && teamId === '7' ? { id: 7, slug: 'blue-team', name: 'Blue Team' } : null;

beforeEach(() => {
  vi.clearAllMocks();
  // The service logs the raw provider/DB error behind every reported failure;
  // the tests assert the reason code, so the log itself is silenced.
  vi.spyOn(console, 'error').mockImplementation(() => {});
  classroomFindById.mockResolvedValue(CLASSROOM);
  // The classroom's members (any role): the users the tests below add.
  membershipFindMany.mockResolvedValue([{ user_id: 'u-1' }, { user_id: 'u-3' }]);
  // No stored Github account by default: the stored login is used as is.
  accountFindFirst.mockResolvedValue(null);
  accountUpdate.mockResolvedValue({});
  teamFindFirst.mockResolvedValue(TEAM);
  teamNameFindFirst.mockResolvedValue(null);
  teamFindBySlug.mockResolvedValue(null);
  teamFindByIdWithRepositories.mockResolvedValue({ git_repos: [] });
  teamRenameAndRepos.mockImplementation(async ({ repoRenames }) => ({
    previousName: 'Blue Team',
    previousSlug: 'blue-team',
    changedRepos: repoRenames,
  }));
  tagFindMany.mockResolvedValue([{ id: 'tag-1' }]);
  teamTagCount.mockResolvedValue(2);
  queryRaw.mockResolvedValue([{ id: 'team-1' }]);
  getTeam.mockImplementation(ownGithubTeam);
  getTeamById.mockImplementation(ownGithubTeamById);
  createTeam.mockResolvedValue({ id: 7, slug: 'blue-team', name: 'Blue Team' });
  teamCreate.mockResolvedValue(TEAM);
  removeMemberFromTeam.mockResolvedValue({ count: 1 });
  addMemberToTeam.mockResolvedValue({ added: true });
});

describe('teamAdmin.createTeam', () => {
  // A new team: Github has no team on its name, and no row holds one.
  beforeEach(() => {
    getTeam.mockReset();
    getTeam.mockRejectedValue(notFound());
    teamFindFirst.mockResolvedValue(null);
  });

  it('creates on the provider then locally, wiring is_visible through honestly', async () => {
    // The stored row is what the result echoes, so the mock has to agree with
    // the flag that was asked for — otherwise the assertion proves nothing.
    teamCreate.mockResolvedValue({ ...TEAM, is_visible: true });

    const result = await teamAdmin.createTeam({
      actor: null,
      classroomId: 'class-1',
      name: '  Blue Team  ',
      isVisible: true,
      tagIds: ['tag-1'],
    });

    expect(createTeam).toHaveBeenCalledWith('cs1-org', 'Blue Team');
    expect(teamCreate).toHaveBeenCalledWith({
      providerId: '7',
      provider: 'GITHUB',
      name: 'Blue Team',
      slug: 'blue-team',
      classroomId: 'class-1',
      isVisible: true,
      tagIds: ['tag-1'],
    });
    expect(result.team).toEqual({
      id: 'team-1',
      name: 'Blue Team',
      slug: 'blue-team',
      isVisible: true,
    });
    expect(result.tagsAdded).toEqual(['tag-1']);
    expect(result.tagsFailed).toEqual([]);
  });

  it('defaults is_visible to false rather than always storing a visible team', async () => {
    await teamAdmin.createTeam({
      actor: null,
      classroomId: 'class-1',
      name: 'Blue Team',
      tagIds: ['tag-1'],
    });

    expect(teamCreate.mock.calls[0][0]).toMatchObject({ isVisible: false });
  });

  it('refuses a name whose slug would collide with the classroom teams', async () => {
    for (const name of ['cs1 25f students', 'CS1-25F-Assistants']) {
      await expect(
        teamAdmin.createTeam({ actor: null, classroomId: 'class-1', name, tagIds: ['tag-1'] })
      ).rejects.toMatchObject({ code: 'reserved_name' });
    }
    expect(getTeam).not.toHaveBeenCalled();
    expect(createTeam).not.toHaveBeenCalled();
  });

  it('rejects an empty name before anything else runs', async () => {
    await expect(
      teamAdmin.createTeam({ actor: null, classroomId: 'class-1', name: '   ', tagIds: ['tag-1'] })
    ).rejects.toMatchObject({ code: 'invalid_name' });
    expect(classroomFindById).not.toHaveBeenCalled();
  });

  describe('a name another team of the Github organization holds', () => {
    // Another class sharing the organization has a "Blue Team" (Github id 3).
    beforeEach(() => {
      getTeam.mockImplementation(async (_org: string, slug: string) => {
        if (slug === 'blue-team') return { id: 3, slug: 'blue-team', name: 'Blue Team' };
        throw notFound();
      });
      createTeam.mockResolvedValue({ id: 8, slug: 'blue-team-cs1-25f', name: 'Blue Team cs1-25f' });
      teamCreate.mockImplementation(async (data: { slug: string; name: string }) => ({
        ...TEAM,
        id: 'team-b',
        slug: data.slug,
        name: data.name,
      }));
    });

    it('makes a team of its own under the class-specific name, never taking the other', async () => {
      const result = await teamAdmin.createTeam({
        actor: null,
        classroomId: 'class-1',
        name: 'Blue Team',
        tagIds: ['tag-1'],
      });

      expect(createTeam).toHaveBeenCalledTimes(1);
      expect(createTeam).toHaveBeenCalledWith('cs1-org', 'Blue Team cs1-25f');
      // The row is this team's own Github team (id 8), under its class-specific
      // slug, and keeps the name it was given.
      expect(teamCreate).toHaveBeenCalledWith(
        expect.objectContaining({ providerId: '8', slug: 'blue-team-cs1-25f', name: 'Blue Team' })
      );
      expect(result.team).toMatchObject({ slug: 'blue-team-cs1-25f', name: 'Blue Team' });
      // The other class's team is never touched.
      expect(deleteTeam).not.toHaveBeenCalled();
      expect(updateTeam).not.toHaveBeenCalled();
    });

    it('records the class-specific name on the create row', async () => {
      await teamAdmin.createTeam({
        actor: { userId: 'u-1', role: 'OWNER', via: 'web', tool: 'web:teams.create' } as never,
        classroomId: 'class-1',
        name: 'Blue Team',
        tagIds: ['tag-1'],
      });
      expect(recordForActor.mock.calls[0][1]).toMatchObject({
        action: 'CREATE',
        data: { slug: 'blue-team-cs1-25f', class_specific_name: true },
      });
    });

    it('takes the class-specific name when Github refuses the usual one and another team holds it', async () => {
      // The lookup missed it (a team made meanwhile); read again after the 422.
      getTeam.mockRejectedValueOnce(notFound());
      createTeam.mockRejectedValueOnce(taken()).mockResolvedValueOnce({
        id: 8,
        slug: 'blue-team-cs1-25f',
        name: 'Blue Team cs1-25f',
      });

      const result = await teamAdmin.createTeam({
        actor: null,
        classroomId: 'class-1',
        name: 'Blue Team',
        tagIds: ['tag-1'],
      });

      expect(createTeam.mock.calls).toEqual([
        ['cs1-org', 'Blue Team'],
        ['cs1-org', 'Blue Team cs1-25f'],
      ]);
      expect(result.team.slug).toBe('blue-team-cs1-25f');
      expect(deleteTeam).not.toHaveBeenCalled();
    });

    it("refuses Github's 422 on the usual name, with no class-specific try, when nobody holds it", async () => {
      // A refusal of the name itself (Github's own validation), not a clash.
      getTeam.mockRejectedValue(notFound());
      createTeam.mockRejectedValue(
        Object.assign(new Error('Validation Failed: name is weird'), {
          status: 422,
        })
      );

      const error = await teamAdmin
        .createTeam({
          actor: null,
          classroomId: 'class-1',
          name: 'Blue Team',
          tagIds: ['tag-1'],
        })
        .catch((e: unknown) => e);

      expect(error).toMatchObject({ code: 'name_refused' });
      // Github folds punctuation into slugs, so the 422 may be a taken name.
      expect(teamAdmin.teamServiceErrorText(error as InstanceType<typeof TeamServiceError>)).toBe(
        'That name is taken or not allowed on Github. Choose another name.'
      );
      expect(createTeam.mock.calls).toEqual([['cs1-org', 'Blue Team']]);
      expect(teamCreate).not.toHaveBeenCalled();
    });

    it('refuses, taking nothing, a name whose Github slug the prediction misses', async () => {
      // Github folds "C++ Team" to the slug c-team, which another class's team
      // holds; the prediction (c++-team) finds nobody, so the 422 reads as a
      // refusal: never the class-specific name, never the other team.
      getTeam.mockImplementation(async (_org: string, slug: string) => {
        if (slug === 'c-team') return { id: 99, slug: 'c-team', name: 'C Team' };
        throw notFound();
      });
      createTeam.mockRejectedValue(taken());

      await expect(
        teamAdmin.createTeam({
          actor: null,
          classroomId: 'class-1',
          name: 'C++ Team',
          tagIds: ['tag-1'],
        })
      ).rejects.toMatchObject({ code: 'name_refused' });
      expect(createTeam.mock.calls).toEqual([['cs1-org', 'C++ Team']]);
      expect(teamCreate).not.toHaveBeenCalled();
    });

    it("refuses as a duplicate when, after Github's 422, the name is this classroom's own team", async () => {
      getTeam
        .mockRejectedValueOnce(notFound())
        .mockResolvedValue({ id: 3, slug: 'blue-team', name: 'Blue Team' });
      createTeam.mockRejectedValue(taken());
      teamFindFirst.mockResolvedValue({ id: 'team-1' });

      const error = await teamAdmin
        .createTeam({
          actor: null,
          classroomId: 'class-1',
          name: 'Blue Team',
          tagIds: ['tag-1'],
        })
        .catch((e: unknown) => e);

      expect(error).toMatchObject({
        code: 'name_collision',
        message: '[team] A team with that name already exists in this classroom.',
      });
      expect(createTeam).toHaveBeenCalledTimes(1);
    });

    it('refuses a usual name longer than Github allows, before asking Github', async () => {
      await expect(
        teamAdmin.createTeam({
          actor: null,
          classroomId: 'class-1',
          name: 'x'.repeat(101),
          tagIds: ['tag-1'],
        })
      ).rejects.toMatchObject({ code: 'invalid_name' });
      expect(getTeam).not.toHaveBeenCalled();
      expect(createTeam).not.toHaveBeenCalled();
    });

    it('refuses, making nothing, when the class-specific name is taken too', async () => {
      getTeam.mockImplementation(async (_org: string, slug: string) => {
        if (slug === 'blue-team') return { id: 3, slug, name: 'Blue Team' };
        if (slug === 'blue-team-cs1-25f') return { id: 4, slug, name: 'Blue Team cs1-25f' };
        throw notFound();
      });

      await expect(
        teamAdmin.createTeam({
          actor: null,
          classroomId: 'class-1',
          name: 'Blue Team',
          tagIds: ['tag-1'],
        })
      ).rejects.toThrow(/so is its class-specific name "Blue Team cs1-25f"/);
      expect(createTeam).not.toHaveBeenCalled();
      expect(teamCreate).not.toHaveBeenCalled();
      expect(deleteTeam).not.toHaveBeenCalled();
    });

    it('refuses when Github refuses the class-specific name and nobody holds it', async () => {
      createTeam.mockRejectedValue(taken());

      await expect(
        teamAdmin.createTeam({
          actor: null,
          classroomId: 'class-1',
          name: 'Blue Team',
          tagIds: ['tag-1'],
        })
      ).rejects.toMatchObject({ code: 'name_refused' });
      expect(teamCreate).not.toHaveBeenCalled();
      expect(deleteTeam).not.toHaveBeenCalled();
    });

    it('refuses as taken when, after the 422, another team holds the class-specific name', async () => {
      let specificReads = 0;
      getTeam.mockImplementation(async (_org: string, slug: string) => {
        if (slug === 'blue-team') return { id: 3, slug, name: 'Blue Team' };
        if (slug === 'blue-team-cs1-25f' && specificReads++ > 0) {
          return { id: 4, slug, name: 'Blue Team cs1-25f' };
        }
        throw notFound();
      });
      createTeam.mockRejectedValue(taken());

      await expect(
        teamAdmin.createTeam({
          actor: null,
          classroomId: 'class-1',
          name: 'Blue Team',
          tagIds: ['tag-1'],
        })
      ).rejects.toThrow(/so is its class-specific name "Blue Team cs1-25f"/);
      expect(teamCreate).not.toHaveBeenCalled();
    });

    it('refuses, making nothing, when the class-specific name is too long', async () => {
      const name = `Blue Team ${'x'.repeat(85)}`;
      getTeam.mockImplementation(async (_org: string, slug: string) => {
        if (slug === name.toLowerCase().replace(/\s+/g, '-')) return { id: 3, slug, name };
        throw notFound();
      });

      await expect(
        teamAdmin.createTeam({ actor: null, classroomId: 'class-1', name, tagIds: ['tag-1'] })
      ).rejects.toThrow(/longer than the 100 characters allowed/);
      expect(createTeam).not.toHaveBeenCalled();
    });

    it("refuses when the team on the name is this classroom's own (it has that team)", async () => {
      teamFindFirst.mockResolvedValue({ id: 'team-1' });

      await expect(
        teamAdmin.createTeam({
          actor: null,
          classroomId: 'class-1',
          name: 'Blue Team',
          tagIds: ['tag-1'],
        })
      ).rejects.toMatchObject({ code: 'name_collision' });
      // Any row of the classroom with the id, its provider Github or not stored.
      expect(teamFindFirst.mock.calls[0][0].where).toEqual({
        classroom_id: 'class-1',
        provider_id: '3',
        OR: [{ provider: 'GITHUB' }, { provider: null }],
      });
      expect(createTeam).not.toHaveBeenCalled();
    });

    it('refuses when this classroom already has a team on the class-specific slug', async () => {
      teamFindBySlug.mockImplementation(async (slug: string) =>
        slug === 'blue-team-cs1-25f' ? { id: 'team-b', slug } : null
      );

      await expect(
        teamAdmin.createTeam({
          actor: null,
          classroomId: 'class-1',
          name: 'Blue Team',
          tagIds: ['tag-1'],
        })
      ).rejects.toMatchObject({ code: 'name_collision' });
      expect(createTeam).not.toHaveBeenCalled();
    });
  });

  it('refuses a name this classroom already uses before asking Github', async () => {
    teamFindBySlug.mockImplementation(async (slug: string) =>
      slug === 'blue-team' ? { id: 'team-1', slug } : null
    );

    await expect(
      teamAdmin.createTeam({
        actor: null,
        classroomId: 'class-1',
        name: 'Blue Team',
        tagIds: ['tag-1'],
      })
    ).rejects.toMatchObject({ code: 'name_collision' });
    expect(getTeam).not.toHaveBeenCalled();
    expect(createTeam).not.toHaveBeenCalled();
  });

  it('propagates a non-404 collision-check failure instead of reading it as "name taken"', async () => {
    getTeam.mockRejectedValue(Object.assign(new Error('rate limited'), { status: 403 }));

    await expect(
      teamAdmin.createTeam({
        actor: null,
        classroomId: 'class-1',
        name: 'Blue Team',
        tagIds: ['tag-1'],
      })
    ).rejects.toThrow('rate limited');
    expect(createTeam).not.toHaveBeenCalled();
  });

  it('validates tag ids against the classroom before the provider write and reports the rest', async () => {
    tagFindMany.mockResolvedValue([{ id: 'tag-ok' }]);

    const result = await teamAdmin.createTeam({
      actor: null,
      classroomId: 'class-1',
      name: 'Blue Team',
      tagIds: ['tag-ok', 'tag-elsewhere'],
    });

    expect(tagFindMany.mock.calls[0][0].where).toEqual({
      id: { in: ['tag-ok', 'tag-elsewhere'] },
      classroom_id: 'class-1',
    });
    expect(tagFindMany.mock.invocationCallOrder[0]).toBeLessThan(
      getTeam.mock.invocationCallOrder[0]
    );
    // The out-of-classroom id never reaches a write; the valid one goes in with
    // the team row, not as a separate write afterwards.
    expect(teamCreate.mock.calls[0][0]).toMatchObject({ tagIds: ['tag-ok'] });
    expect(teamTagCreate).not.toHaveBeenCalled();
    expect(result.tagsAdded).toEqual(['tag-ok']);
    expect(result.tagsFailed).toEqual([{ tagId: 'tag-elsewhere', error: 'invalid' }]);
  });

  it('refuses with tag_required before any provider call when no tag is given', async () => {
    await expect(
      teamAdmin.createTeam({ actor: null, classroomId: 'class-1', name: 'Blue Team', tagIds: [] })
    ).rejects.toMatchObject({ code: 'tag_required' });

    expect(getTeam).not.toHaveBeenCalled();
    expect(createTeam).not.toHaveBeenCalled();
    expect(teamCreate).not.toHaveBeenCalled();
  });

  it('refuses with tag_required when no requested tag belongs to the classroom', async () => {
    tagFindMany.mockResolvedValue([]);

    await expect(
      teamAdmin.createTeam({
        actor: null,
        classroomId: 'class-1',
        name: 'Blue Team',
        tagIds: ['tag-elsewhere'],
      })
    ).rejects.toMatchObject({ code: 'tag_required' });

    expect(getTeam).not.toHaveBeenCalled();
    expect(createTeam).not.toHaveBeenCalled();
    expect(teamCreate).not.toHaveBeenCalled();
  });

  it('deletes the provider team again when the local write fails, and rethrows', async () => {
    const writeError = Object.assign(new Error('foreign key'), { code: 'P2003' });
    teamCreate.mockRejectedValue(writeError);

    await expect(
      teamAdmin.createTeam({
        actor: null,
        classroomId: 'class-1',
        name: 'Blue Team',
        tagIds: ['tag-1'],
      })
    ).rejects.toBe(writeError);

    expect(deleteTeam).toHaveBeenCalledWith('cs1-org', 'blue-team');
    expect(createTeam.mock.invocationCallOrder[0]).toBeLessThan(
      deleteTeam.mock.invocationCallOrder[0]
    );
  });

  it('rethrows the write error even when the rollback fails too', async () => {
    const writeError = Object.assign(new Error('connection lost'), { code: 'P1001' });
    teamCreate.mockRejectedValue(writeError);
    deleteTeam.mockRejectedValueOnce(new Error('rollback failed'));

    await expect(
      teamAdmin.createTeam({
        actor: null,
        classroomId: 'class-1',
        name: 'Blue Team',
        tagIds: ['tag-1'],
      })
    ).rejects.toBe(writeError);
    expect(deleteTeam).toHaveBeenCalledWith('cs1-org', 'blue-team');
  });

  it('deletes the team it made when another local row took the slug first', async () => {
    // Two requests racing on one name: on Github each makes a team of its own
    // (the create never hands back an existing one), so the loser's goes.
    teamCreate.mockRejectedValue(Object.assign(new Error('unique'), { code: 'P2002' }));

    await expect(
      teamAdmin.createTeam({
        actor: null,
        classroomId: 'class-1',
        name: 'Blue Team',
        tagIds: ['tag-1'],
      })
    ).rejects.toMatchObject({ code: 'name_collision' });
    expect(deleteTeam).toHaveBeenCalledWith('cs1-org', 'blue-team');
  });

  it('throws no_org_configured when the classroom has no git organization', async () => {
    classroomFindById.mockResolvedValue({ ...CLASSROOM, git_organization: null });

    await expect(
      teamAdmin.createTeam({
        actor: null,
        classroomId: 'class-1',
        name: 'Blue Team',
        tagIds: ['tag-1'],
      })
    ).rejects.toMatchObject({ code: 'no_org_configured' });
  });

  // The prediction collapses whitespace only; GitHub also folds punctuation, so
  // a name whose PREDICTED slug passes the pre-flight checks can still land on
  // an authoritative slug that fails them. Both checks therefore run again on
  // the slug the provider returns.
  it('refuses a reserved authoritative slug and deletes the team it just created', async () => {
    // Predicted: 'cs1-25f-students!' — not reserved. GitHub: 'cs1-25f-students'.
    createTeam.mockResolvedValue({ id: 9, slug: 'cs1-25f-students', name: 'CS1-25F Students!' });

    await expect(
      teamAdmin.createTeam({
        actor: null,
        classroomId: 'class-1',
        name: 'CS1-25F Students!',
        tagIds: ['tag-1'],
      })
    ).rejects.toMatchObject({ code: 'reserved_name' });

    expect(deleteTeam).toHaveBeenCalledWith('cs1-org', 'cs1-25f-students');
    expect(teamCreate).not.toHaveBeenCalled();
  });

  it('refuses an authoritative slug already used locally and rolls the team back', async () => {
    createTeam.mockResolvedValue({ id: 9, slug: 'blue-team', name: 'Blue Team!' });
    teamFindBySlug.mockImplementation(async (slug: string) =>
      slug === 'blue-team' ? { id: 'other-team', slug: 'blue-team' } : null
    );

    await expect(
      teamAdmin.createTeam({
        actor: null,
        classroomId: 'class-1',
        name: 'Blue Team!',
        tagIds: ['tag-1'],
      })
    ).rejects.toMatchObject({ code: 'name_collision' });

    expect(teamFindBySlug).toHaveBeenCalledWith('blue-team', 'class-1');
    expect(deleteTeam).toHaveBeenCalledWith('cs1-org', 'blue-team');
    expect(teamCreate).not.toHaveBeenCalled();
  });

  it('still refuses when the rollback itself fails', async () => {
    // Predicted: 'cs1-25f.assistants' — not reserved. GitHub: 'cs1-25f-assistants'.
    createTeam.mockResolvedValue({ id: 9, slug: 'cs1-25f-assistants', name: 'CS1 25F.Assistants' });
    deleteTeam.mockRejectedValueOnce(new Error('rollback failed'));

    await expect(
      teamAdmin.createTeam({
        actor: null,
        classroomId: 'class-1',
        name: 'CS1 25F.Assistants',
        tagIds: ['tag-1'],
      })
    ).rejects.toMatchObject({ code: 'reserved_name' });
    expect(teamCreate).not.toHaveBeenCalled();
  });
});

describe('team.create', () => {
  it('writes the team row and its tags in one nested create', async () => {
    teamRowCreate.mockResolvedValue(TEAM);

    await teamService.create({
      providerId: 7,
      provider: 'GITHUB',
      name: 'Blue Team',
      slug: 'blue-team',
      classroomId: 'class-1',
      tagIds: ['tag-a', 'tag-b'],
    });

    // One create call carries the tags, so Prisma writes the row and the
    // TeamTag rows in a single transaction.
    expect(teamRowCreate).toHaveBeenCalledTimes(1);
    expect(teamRowCreate).toHaveBeenCalledWith({
      data: {
        provider_id: '7',
        provider: 'GITHUB',
        name: 'Blue Team',
        slug: 'blue-team',
        classroom_id: 'class-1',
        is_visible: false,
        tags: { create: [{ tag_id: 'tag-a' }, { tag_id: 'tag-b' }] },
      },
    });
    expect(teamTagCreate).not.toHaveBeenCalled();
  });
});

describe('teamAdmin.createStudentTeam', () => {
  const ARGS = {
    classroomId: 'class-1',
    userId: 'u-1',
    tagId: 'tag-1',
    actor: null,
  };
  beforeEach(() => {
    // No row of this classroom stores the id of a team Github shows.
    teamFindFirst.mockImplementation(async (args?: { where?: { provider_id?: string } }) =>
      args?.where?.provider_id === undefined ? TEAM : null
    );
    teamCreateWithMembershipAndTag.mockImplementation(async ({ slug }: { slug: string }) => ({
      team: { ...TEAM, id: 'team-new', slug },
      audit: NO_AUDIT,
    }));
  });

  it("makes its own Github team on the name's slug and records it with its first member", async () => {
    createTeam.mockResolvedValue({
      id: 9,
      slug: 'green-team',
      name: 'green-team',
    });

    const result = await teamAdmin.createStudentTeam({
      ...ARGS,
      name: 'Green Team',
    });

    expect(createTeam).toHaveBeenCalledWith('cs1-org', 'green-team');
    expect(teamCreateWithMembershipAndTag).toHaveBeenCalledWith(
      {
        name: 'Green Team',
        slug: 'green-team',
        classroomId: 'class-1',
        providerId: '9',
        provider: 'GITHUB',
        userId: 'u-1',
        tagId: 'tag-1',
        classSpecificName: false,
      },
      null
    );
    expect(result).toMatchObject({
      team: { slug: 'green-team' },
      classSpecific: false,
    });
  });

  it("takes the class-specific name when another class's team holds the name, and says so", async () => {
    // "blue-team" on Github is team 7, which no row of this classroom stores.
    createTeam.mockResolvedValue({
      id: 8,
      slug: 'blue-team-cs1-25f',
      name: 'blue-team cs1-25f',
    });
    teamFindBySlug.mockResolvedValue(null);

    const result = await teamAdmin.createStudentTeam({
      ...ARGS,
      name: 'Blue Team',
    });

    expect(createTeam.mock.calls).toEqual([['cs1-org', 'blue-team cs1-25f']]);
    expect(teamCreateWithMembershipAndTag).toHaveBeenCalledWith(
      expect.objectContaining({
        name: 'Blue Team',
        slug: 'blue-team-cs1-25f',
        providerId: '8',
        classSpecificName: true,
      }),
      null
    );
    expect(result.classSpecific).toBe(true);
    expect(deleteTeam).not.toHaveBeenCalled();
  });

  it('refuses a name this classroom has, before Github is asked', async () => {
    teamFindBySlug.mockResolvedValue({ id: 'other-team', slug: 'green-team' });

    await expect(
      teamAdmin.createStudentTeam({ ...ARGS, name: 'Green Team' })
    ).rejects.toMatchObject({
      code: 'name_collision',
    });
    expect(createTeam).not.toHaveBeenCalled();
  });

  it('refuses a reserved name, before Github is asked', async () => {
    await expect(
      teamAdmin.createStudentTeam({ ...ARGS, name: 'cs1-25f students' })
    ).rejects.toMatchObject({ code: 'reserved_name' });
    expect(createTeam).not.toHaveBeenCalled();
  });

  it('deletes the Github team it made when another request of the class took the slug first', async () => {
    createTeam.mockResolvedValue({
      id: 9,
      slug: 'green-team',
      name: 'green-team',
    });
    teamCreateWithMembershipAndTag.mockRejectedValue(
      Object.assign(new Error('unique'), { code: 'P2002' })
    );

    await expect(
      teamAdmin.createStudentTeam({ ...ARGS, name: 'Green Team' })
    ).rejects.toMatchObject({
      code: 'name_collision',
    });
    expect(deleteTeam).toHaveBeenCalledWith('cs1-org', 'green-team');
  });

  it('deletes the Github team it made when its slug is one this classroom has', async () => {
    createTeam.mockResolvedValue({
      id: 9,
      slug: 'green-team-2',
      name: 'green-team',
    });
    teamFindBySlug.mockImplementation(async (slug: string) =>
      slug === 'green-team-2' ? { id: 'other-team', slug } : null
    );

    await expect(
      teamAdmin.createStudentTeam({ ...ARGS, name: 'Green Team' })
    ).rejects.toMatchObject({
      code: 'name_collision',
      message: '[team] A team with that name already exists in this classroom.',
    });
    expect(deleteTeam).toHaveBeenCalledWith('cs1-org', 'green-team-2');
    expect(teamCreateWithMembershipAndTag).not.toHaveBeenCalled();
  });
});

describe('teamAdmin.deleteTeam', () => {
  // clearAllMocks keeps implementations: each test starts from a provider
  // where every call succeeds.
  beforeEach(() => {
    for (const mock of [deleteTeam, getRepositoryById, deleteRepository, deleteRepositoryById]) {
      mock.mockReset();
    }
  });

  it('leaves the provider team alone unless asked, and removes the local row', async () => {
    const result = await teamAdmin.deleteTeam({
      actor: null,
      classroomId: 'class-1',
      slugOrId: 'blue-team',
    });
    expect(deleteTeam).not.toHaveBeenCalled();
    expect(teamDeleteBySlug).toHaveBeenCalledWith('class-1', 'blue-team');
    expect(result.removedFromProvider).toBe(false);
  });

  it('deletes on the provider and locally once the local row resolves', async () => {
    const result = await teamAdmin.deleteTeam({
      actor: null,
      classroomId: 'class-1',
      slugOrId: 'blue-team',
      deleteOnProvider: true,
    });

    expect(deleteTeam).toHaveBeenCalledWith('cs1-org', 'blue-team');
    expect(teamDeleteBySlug).toHaveBeenCalledWith('class-1', 'blue-team');
    expect(result).toEqual({
      id: 'team-1',
      name: 'Blue Team',
      slug: 'blue-team',
      removedFromProvider: true,
      reposDeleted: 0,
      deletedRepoNames: [],
      providerReposDeleted: 0,
      providerReposLeft: {},
      providerTeamLeft: false,
      audit: NO_AUDIT,
    });
  });

  it('counts the linked repo records that go with the team, before the delete', async () => {
    teamFindByIdWithRepositories.mockResolvedValue({
      git_repos: [
        { id: 'r1', name: 'hw1-blue-team' },
        { id: 'r2', name: 'hw2-blue-team' },
      ],
    });

    const result = await teamAdmin.deleteTeam({
      actor: null,
      classroomId: 'class-1',
      slugOrId: 'blue-team',
    });

    expect(result.reposDeleted).toBe(2);
    expect(result.deletedRepoNames).toEqual(['hw1-blue-team', 'hw2-blue-team']);
  });

  it('caps the reported repo names at 20 while still counting them all', async () => {
    teamFindByIdWithRepositories.mockResolvedValue({
      git_repos: Array.from({ length: 25 }, (_, i) => ({ id: `r${i}`, name: `hw${i}-blue-team` })),
    });

    const result = await teamAdmin.deleteTeam({
      actor: null,
      classroomId: 'class-1',
      slugOrId: 'blue-team',
    });

    expect(result.reposDeleted).toBe(25);
    expect(result.deletedRepoNames).toHaveLength(20);
  });

  it('resolves first: an unknown slug is rejected with ZERO provider calls', async () => {
    teamFindFirst.mockResolvedValue(null);

    await expect(
      teamAdmin.deleteTeam({
        actor: null,
        classroomId: 'class-1',
        slugOrId: 'cs1-25f-students',
        deleteOnProvider: true,
      })
    ).rejects.toMatchObject({ code: 'team_not_found' });

    expect(deleteTeam).not.toHaveBeenCalled();
    expect(teamDeleteBySlug).not.toHaveBeenCalled();
  });

  it('scopes the lookup to the classroom, by slug or id', async () => {
    await teamAdmin.deleteTeam({
      actor: null,
      classroomId: 'class-1',
      slugOrId: 'blue-team',
      deleteOnProvider: true,
    });

    expect(teamFindFirst.mock.calls[0][0].where).toEqual({
      classroom_id: 'class-1',
      OR: [{ slug: 'blue-team' }, { id: 'blue-team' }],
    });
  });

  it('tolerates a provider 404 and still removes the local row', async () => {
    deleteTeam.mockRejectedValue(notFound());

    const result = await teamAdmin.deleteTeam({
      actor: null,
      classroomId: 'class-1',
      slugOrId: 'blue-team',
      deleteOnProvider: true,
    });

    expect(deleteTeam).toHaveBeenCalledWith('cs1-org', 'blue-team');
    expect(teamDeleteBySlug).toHaveBeenCalledWith('class-1', 'blue-team');
    expect(result.removedFromProvider).toBe(false);
  });

  describe('only its own Github team', () => {
    it('deletes its own Github team, found by id, under the slug Github has now', async () => {
      // Renamed by hand on Github; another class's team now sits on the old slug.
      getTeamById.mockResolvedValue({
        id: 7,
        slug: 'blue-renamed',
        name: 'Blue Renamed',
      });
      getTeam.mockResolvedValue({
        id: 99,
        slug: 'blue-team',
        name: 'Blue Team',
      });

      const result = await teamAdmin.deleteTeam({
        actor: null,
        classroomId: 'class-1',
        slugOrId: 'blue-team',
        deleteOnProvider: true,
      });

      expect(getTeamById).toHaveBeenCalledWith('500', '7');
      expect(deleteTeam).toHaveBeenCalledWith('cs1-org', 'blue-renamed');
      expect(deleteTeam).not.toHaveBeenCalledWith('cs1-org', 'blue-team');
      expect(result).toMatchObject({
        removedFromProvider: true,
        providerTeamLeft: false,
      });
    });

    it('touches nothing on Github for a team with no stored Github id, and says so', async () => {
      teamFindFirst.mockResolvedValue({
        ...TEAM,
        provider: null,
        provider_id: null,
      });

      const result = await teamAdmin.deleteTeam({
        actor: {
          userId: 'u-1',
          role: 'OWNER',
          via: 'web',
          tool: 'web:teams.delete',
        } as never,
        classroomId: 'class-1',
        slugOrId: 'blue-team',
        deleteOnProvider: true,
      });

      expect(getTeam).not.toHaveBeenCalled();
      expect(getTeamById).not.toHaveBeenCalled();
      expect(deleteTeam).not.toHaveBeenCalled();
      expect(teamDeleteBySlug).toHaveBeenCalledWith('class-1', 'blue-team');
      expect(result).toMatchObject({
        removedFromProvider: false,
        providerTeamLeft: true,
      });
      expect(recordForActor.mock.calls[0][1]).toMatchObject({
        data: { removed_from_provider: false, provider_team_left: true },
      });
    });

    it('treats its Github team being gone as already deleted', async () => {
      getTeamById.mockResolvedValue(null);

      const result = await teamAdmin.deleteTeam({
        actor: null,
        classroomId: 'class-1',
        slugOrId: 'blue-team',
        deleteOnProvider: true,
      });

      expect(deleteTeam).not.toHaveBeenCalled();
      expect(result).toMatchObject({ removedFromProvider: false, providerTeamLeft: false });
    });
  });

  it('deletes each team repo by the id on its row, never by the stored name', async () => {
    // r1 was renamed on Github; its old name now belongs to another repo.
    teamFindByIdWithRepositories.mockResolvedValue({
      git_repos: [
        { id: 'r1', name: 'hw1-blue-team', provider_id: '111' },
        { id: 'r2', name: 'hw2-blue-team', provider_id: '222' },
      ],
    });
    getRepositoryById.mockImplementation(async (id: string) =>
      id === '111'
        ? { name: 'hw1-blue-renamed', namespace: 'cs1-org', pendingDeletion: false }
        : null
    );

    await teamAdmin.deleteTeam({
      actor: null,
      classroomId: 'class-1',
      slugOrId: 'blue-team',
      deleteOnProvider: true,
    });

    // Every lookup first, then 111 again just before its delete by name.
    expect(getRepositoryById.mock.calls).toEqual([['111'], ['222'], ['111']]);
    // r2 is already gone from Github: nothing is deleted for it.
    expect(deleteRepository.mock.calls).toEqual([['cs1-org', 'hw1-blue-renamed']]);
    expect(teamDeleteBySlug).toHaveBeenCalledWith('class-1', 'blue-team');
  });

  it('leaves a team repo that moved to another organization', async () => {
    teamFindByIdWithRepositories.mockResolvedValue({
      git_repos: [{ id: 'r1', name: 'hw1-blue-team', provider_id: '111' }],
    });
    getRepositoryById.mockResolvedValue({
      name: 'hw1-blue-team',
      namespace: 'other-org',
      pendingDeletion: false,
    });

    await teamAdmin.deleteTeam({
      actor: null,
      classroomId: 'class-1',
      slugOrId: 'blue-team',
      deleteOnProvider: true,
    });

    expect(deleteRepository).not.toHaveBeenCalled();
    expect(teamDeleteBySlug).toHaveBeenCalledWith('class-1', 'blue-team');
  });

  it('keeps the local rows when a team repo lookup fails any other way', async () => {
    teamFindByIdWithRepositories.mockResolvedValue({
      git_repos: [{ id: 'r1', name: 'hw1-blue-team', provider_id: '111' }],
    });
    getRepositoryById.mockRejectedValue(Object.assign(new Error('bad gateway'), { status: 502 }));

    await expect(
      teamAdmin.deleteTeam({
        actor: null,
        classroomId: 'class-1',
        slugOrId: 'blue-team',
        deleteOnProvider: true,
      })
    ).rejects.toThrow('bad gateway');
    expect(deleteRepository).not.toHaveBeenCalled();
    expect(teamDeleteBySlug).not.toHaveBeenCalled();
  });

  it('propagates a non-404 provider failure and leaves the local row alone', async () => {
    deleteTeam.mockRejectedValue(Object.assign(new Error('forbidden'), { status: 403 }));

    await expect(
      teamAdmin.deleteTeam({
        actor: null,
        classroomId: 'class-1',
        slugOrId: 'blue-team',
        deleteOnProvider: true,
      })
    ).rejects.toThrow('forbidden');
    expect(teamDeleteBySlug).not.toHaveBeenCalled();
  });

  it('looks every repo up first: a failed second lookup leaves the first repo and the team', async () => {
    teamFindByIdWithRepositories.mockResolvedValue({
      git_repos: [
        { id: 'r1', name: 'hw1-blue-team', provider_id: '111' },
        { id: 'r2', name: 'hw2-blue-team', provider_id: '222' },
      ],
    });
    getRepositoryById.mockImplementation(async (id: string) => {
      if (id === '111') return { name: 'hw1-blue-team', namespace: 'cs1-org' };
      throw Object.assign(new Error('bad gateway'), { status: 502 });
    });

    await expect(
      teamAdmin.deleteTeam({
        actor: null,
        classroomId: 'class-1',
        slugOrId: 'blue-team',
        deleteOnProvider: true,
      })
    ).rejects.toThrow('bad gateway');
    expect(getRepositoryById.mock.calls).toEqual([['111'], ['222']]);
    expect(deleteTeam).not.toHaveBeenCalled();
    expect(deleteRepository).not.toHaveBeenCalled();
    expect(teamDeleteBySlug).not.toHaveBeenCalled();
  });

  it('compares the owner by the Github organization id, so a renamed organization still matches', async () => {
    classroomFindById.mockResolvedValue({
      ...CLASSROOM,
      git_organization: { ...CLASSROOM.git_organization, provider_id: '9001' },
    });
    teamFindByIdWithRepositories.mockResolvedValue({
      git_repos: [
        { id: 'r1', name: 'hw1-blue-team', provider_id: '111' },
        { id: 'r2', name: 'hw2-blue-team', provider_id: '222' },
      ],
    });
    getRepositoryById.mockImplementation(async (id: string) =>
      id === '111'
        ? // The organization was renamed: the stored login is stale, the id is not.
          { name: 'hw1-blue-team', namespace: 'cs1-org-2026', namespaceId: '9001' }
        : // Same login, another organization: not this class's.
          { name: 'hw2-blue-team', namespace: 'cs1-org', namespaceId: '5555' }
    );

    const result = await teamAdmin.deleteTeam({
      actor: null,
      classroomId: 'class-1',
      slugOrId: 'blue-team',
      deleteOnProvider: true,
    });

    expect(deleteRepository.mock.calls).toEqual([['cs1-org-2026', 'hw1-blue-team']]);
    expect(result.providerReposDeleted).toBe(1);
    expect(result.providerReposLeft).toEqual({ elsewhere: 1 });
  });

  describe('looked up again just before each Github delete', () => {
    const TWO_REPOS = {
      git_repos: [
        { id: 'r1', name: 'hw1-blue-team', provider_id: '111' },
        { id: 'r2', name: 'hw2-blue-team', provider_id: '222' },
      ],
    };

    it('follows a rename since the first lookup', async () => {
      teamFindByIdWithRepositories.mockResolvedValue({ git_repos: [TWO_REPOS.git_repos[0]] });
      getRepositoryById
        .mockResolvedValueOnce({ name: 'hw1-blue-team', namespace: 'cs1-org' })
        .mockResolvedValueOnce({ name: 'hw1-renamed', namespace: 'cs1-org' });

      const result = await teamAdmin.deleteTeam({
        actor: null,
        classroomId: 'class-1',
        slugOrId: 'blue-team',
        deleteOnProvider: true,
      });

      expect(deleteRepository.mock.calls).toEqual([['cs1-org', 'hw1-renamed']]);
      expect(result.providerReposDeleted).toBe(1);
    });

    it('leaves one that went, moved or began waiting to be deleted since, and counts it', async () => {
      teamFindByIdWithRepositories.mockResolvedValue({
        git_repos: [
          { id: 'r1', name: 'hw1', provider_id: '111' },
          { id: 'r2', name: 'hw2', provider_id: '222' },
          { id: 'r3', name: 'hw3', provider_id: '333' },
        ],
      });
      const here = (name: string) => ({ name, namespace: 'cs1-org' });
      getRepositoryById
        // The lookups before any delete: all three deletable.
        .mockResolvedValueOnce(here('hw1'))
        .mockResolvedValueOnce(here('hw2'))
        .mockResolvedValueOnce(here('hw3'))
        // Just before each delete.
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce({ name: 'hw2', namespace: 'other-org' })
        .mockResolvedValueOnce({ ...here('hw3'), pendingDeletion: true });

      const result = await teamAdmin.deleteTeam({
        actor: null,
        classroomId: 'class-1',
        slugOrId: 'blue-team',
        deleteOnProvider: true,
      });

      expect(deleteRepository).not.toHaveBeenCalled();
      expect(result.providerReposDeleted).toBe(0);
      expect(result.providerReposLeft).toEqual({
        not_found: 1,
        elsewhere: 1,
        pending_deletion: 1,
      });
      expect(teamDeleteBySlug).toHaveBeenCalledWith('class-1', 'blue-team');
    });
  });

  describe('a delete that stops part way', () => {
    const partialRow = () =>
      recordForActor.mock.calls.find(
        ([, row]) => (row as { data: { partial?: boolean } }).data.partial
      )?.[1];

    it('records what it did on the provider, keeps the local rows and throws', async () => {
      teamFindByIdWithRepositories.mockResolvedValue({
        git_repos: [
          { id: 'r0', name: 'hw0', provider_id: '100' },
          { id: 'r1', name: 'hw1', provider_id: '111' },
          { id: 'r2', name: 'hw2', provider_id: '222' },
          { id: 'r3', name: 'hw3', provider_id: '333' },
        ],
      });
      // 100 is already waiting to be deleted: left, before the failure.
      getRepositoryById.mockImplementation(async (id: string) => ({
        name: `hw-${id}`,
        namespace: 'cs1-org',
        pendingDeletion: id === '100',
      }));
      const forbidden = Object.assign(new Error('forbidden'), { status: 403 });
      deleteRepository.mockResolvedValueOnce(undefined).mockRejectedValueOnce(forbidden);

      await expect(
        teamAdmin.deleteTeam({
          actor: null,
          classroomId: 'class-1',
          slugOrId: 'blue-team',
          deleteOnProvider: true,
        })
      ).rejects.toBe(forbidden);

      expect(deleteTeam).toHaveBeenCalledWith('cs1-org', 'blue-team');
      expect(deleteRepository.mock.calls).toEqual([
        ['cs1-org', 'hw-111'],
        ['cs1-org', 'hw-222'],
      ]);
      expect(teamDeleteBySlug).not.toHaveBeenCalled();
      expect(recordForActor).toHaveBeenCalledTimes(1);
      expect(partialRow()).toEqual({
        classroomId: 'class-1',
        resourceType: 'TEAMS',
        resourceId: 'team-1',
        action: 'DELETE',
        data: {
          team_id: 'team-1',
          slug: 'blue-team',
          partial: true,
          step_failed: 'provider_repo_delete',
          removed_from_provider: true,
          provider_repos_deleted: 1,
          provider_repos_left: { pending_deletion: 1 },
          // The one that failed and the one after it.
          provider_repos_not_reached: 2,
        },
      });
    });

    it('records it when the local delete fails after the provider delete', async () => {
      const lost = new Error('connection reset');
      teamDeleteBySlug.mockRejectedValueOnce(lost);

      await expect(
        teamAdmin.deleteTeam({
          actor: null,
          classroomId: 'class-1',
          slugOrId: 'blue-team',
          deleteOnProvider: true,
        })
      ).rejects.toBe(lost);

      expect(partialRow()).toMatchObject({
        data: {
          partial: true,
          step_failed: 'local_delete',
          removed_from_provider: true,
          provider_repos_deleted: 0,
          provider_repos_not_reached: 0,
        },
      });
    });

    it('records nothing when it stopped before changing anything on the provider', async () => {
      teamFindByIdWithRepositories.mockResolvedValue({
        git_repos: [{ id: 'r1', name: 'hw1', provider_id: '111' }],
      });
      // The team was already gone, and the first repo delete is refused.
      deleteTeam.mockRejectedValue(notFound());
      getRepositoryById.mockResolvedValue({ name: 'hw1', namespace: 'cs1-org' });
      deleteRepository.mockRejectedValue(Object.assign(new Error('forbidden'), { status: 403 }));

      await expect(
        teamAdmin.deleteTeam({
          actor: null,
          classroomId: 'class-1',
          slugOrId: 'blue-team',
          deleteOnProvider: true,
        })
      ).rejects.toThrow('forbidden');
      expect(recordForActor).not.toHaveBeenCalled();
      expect(teamDeleteBySlug).not.toHaveBeenCalled();
    });

    it('records nothing for a local delete failure with no provider delete asked', async () => {
      teamDeleteBySlug.mockRejectedValueOnce(new Error('connection reset'));

      await expect(
        teamAdmin.deleteTeam({ actor: null, classroomId: 'class-1', slugOrId: 'blue-team' })
      ).rejects.toThrow('connection reset');
      expect(recordForActor).not.toHaveBeenCalled();
    });
  });

  describe('on Gitlab', () => {
    const GITLAB_CLASSROOM = {
      id: 'class-1',
      slug: 'cs1-25f',
      git_namespace: 'school/cs1-25f',
      git_organization: {
        id: 'org-1',
        login: 'school',
        provider: 'GITLAB',
        provider_id: 'inst-1:42',
        gitlab_instance_id: 'inst-1',
      },
    };
    beforeEach(() => classroomFindById.mockResolvedValue(GITLAB_CLASSROOM));

    it('deletes by id in the projects subgroup, and counts what it left and why', async () => {
      teamFindByIdWithRepositories.mockResolvedValue({
        git_repos: [
          { id: 'r1', name: 'hw1-blue-team', provider_id: 'inst-1:111' },
          { id: 'r2', name: 'hw2-blue-team', provider_id: 'inst-1:222' },
          { id: 'r3', name: 'hw3-blue-team', provider_id: 'inst-1:333' },
          { id: 'r4', name: 'hw4-blue-team', provider_id: 'inst-1:444' },
          { id: 'r5', name: 'hw5-blue-team', provider_id: 'inst-1:555' },
        ],
      });
      getRepositoryById.mockImplementation(async (id: string) => {
        if (id === '111') return { name: 'hw1-renamed', namespace: 'School/CS1-25f/projects' };
        if (id === '222')
          return { name: 'hw2', namespace: 'school/cs1-25f/projects', pendingDeletion: true };
        if (id === '333') return { name: 'hw3', namespace: 'school/other/projects' };
        if (id === '444') return { name: 'hw4', namespace: 'school/cs1-25f/projects' };
        return null;
      });
      // 444 went between the lookup and the delete.
      deleteRepositoryById.mockImplementation(async (id: string) => {
        if (id === '444') throw notFound();
      });

      const result = await teamAdmin.deleteTeam({
        actor: null,
        classroomId: 'class-1',
        slugOrId: 'blue-team',
        deleteOnProvider: true,
      });

      expect(getRepositoryById.mock.calls).toEqual([['111'], ['222'], ['333'], ['444'], ['555']]);
      expect(deleteTeam).toHaveBeenCalledWith('school/cs1-25f/teams', 'blue-team');
      expect(deleteRepositoryById.mock.calls).toEqual([['111'], ['444']]);
      expect(deleteRepository).not.toHaveBeenCalled();
      expect(teamDeleteBySlug).toHaveBeenCalledWith('class-1', 'blue-team');
      expect(result.providerReposDeleted).toBe(1);
      expect(result.providerReposLeft).toEqual({
        pending_deletion: 1,
        elsewhere: 1,
        not_found: 2,
      });
    });

    it('refuses a repo id of another Gitlab instance before anything is deleted', async () => {
      teamFindByIdWithRepositories.mockResolvedValue({
        git_repos: [
          { id: 'r1', name: 'hw1-blue-team', provider_id: 'inst-1:111' },
          // A gitlab.com id on a self-managed classroom.
          { id: 'r2', name: 'hw2-blue-team', provider_id: '222' },
        ],
      });
      getRepositoryById.mockResolvedValue({ name: 'hw1', namespace: 'school/cs1-25f/projects' });

      await expect(
        teamAdmin.deleteTeam({
          actor: null,
          classroomId: 'class-1',
          slugOrId: 'blue-team',
          deleteOnProvider: true,
        })
      ).rejects.toThrow("not one of this organization's Gitlab instance");
      expect(getRepositoryById.mock.calls).toEqual([['111']]);
      expect(deleteTeam).not.toHaveBeenCalled();
      expect(deleteRepositoryById).not.toHaveBeenCalled();
      expect(teamDeleteBySlug).not.toHaveBeenCalled();
    });
  });
});

describe('teamAdmin.renameTeam', () => {
  beforeEach(() => {
    updateTeam.mockResolvedValue({ id: 7, slug: 'green-team', name: 'Green Team' });
  });

  it('runs the local collision check BEFORE the provider rename', async () => {
    teamFindBySlug.mockResolvedValue({ id: 'other-team', slug: 'green-team' });

    await expect(
      teamAdmin.renameTeam({
        actor: null,
        classroomId: 'class-1',
        slugOrId: 'blue-team',
        newName: 'Green Team',
      })
    ).rejects.toMatchObject({ code: 'name_collision' });

    // The predicted slug is what catches it — GitHub is never asked to rename.
    expect(teamFindBySlug).toHaveBeenCalledWith('green-team', 'class-1');
    expect(updateTeam).not.toHaveBeenCalled();
  });

  it('still checks the slug GitHub actually returns', async () => {
    // Predicted 'green-team' is free; GitHub hands back 'green-team-2', taken.
    updateTeam.mockResolvedValue({ id: 7, slug: 'green-team-2', name: 'Green Team' });
    teamFindBySlug.mockResolvedValueOnce(null).mockResolvedValueOnce({ id: 'other-team' });

    await expect(
      teamAdmin.renameTeam({
        actor: null,
        classroomId: 'class-1',
        slugOrId: 'blue-team',
        newName: 'Green Team',
      })
    ).rejects.toMatchObject({ code: 'name_collision' });
    expect(teamRenameAndRepos).not.toHaveBeenCalled();
  });

  it('renames its Github team found by id, under the slug it has there now', async () => {
    getTeamById.mockResolvedValue({
      id: 7,
      slug: 'blue-renamed',
      name: 'Blue Renamed',
    });

    await teamAdmin.renameTeam({
      actor: null,
      classroomId: 'class-1',
      slugOrId: 'blue-team',
      newName: 'Green Team',
    });

    expect(getTeamById).toHaveBeenCalledWith('500', '7');
    expect(updateTeam).toHaveBeenCalledWith('cs1-org', 'blue-renamed', {
      name: 'Green Team',
    });
  });

  it.each([
    [
      'not_own',
      'with no stored Github id',
      () => {
        teamFindFirst.mockResolvedValue({
          ...TEAM,
          provider: null,
          provider_id: null,
        });
      },
    ],
    [
      'gone',
      'whose Github team was deleted',
      () => {
        getTeamById.mockResolvedValue(null);
      },
    ],
  ])(
    'renames a team %s (%s) in Classmoji only, slug and repositories kept',
    async (skip, _label, arrange) => {
      arrange();

      const result = await teamAdmin.renameTeam({
        actor: null,
        classroomId: 'class-1',
        slugOrId: 'blue-team',
        newName: 'Green Team',
      });

      expect(updateTeam).not.toHaveBeenCalled();
      expect(updateRepo).not.toHaveBeenCalled();
      expect(teamRenameAndRepos).toHaveBeenCalledWith({
        teamId: 'team-1',
        newName: 'Green Team',
        newSlug: 'blue-team',
        repoRenames: [],
      });
      expect(result).toMatchObject({
        newName: 'Green Team',
        newSlug: 'blue-team',
        renamedRepos: [],
        providerSkipped: skip,
      });
    }
  );

  describe('onto a name another team of the Github organization holds', () => {
    // A team of another classroom (id 99): no row of this classroom stores its id.
    beforeEach(() => {
      teamFindFirst.mockImplementation(async (args?: { where?: { provider_id?: string } }) =>
        args?.where?.provider_id === undefined ? TEAM : null
      );
    });
    /** Github answers 404 for `slug` until `after` calls, then team 99 holds it. */
    const heldAfter = (held: Record<string, number>) => {
      const calls: Record<string, number> = {};
      getTeam.mockImplementation(async (_org: string, slug: string) => {
        calls[slug] = (calls[slug] ?? 0) + 1;
        if (slug in held && calls[slug] > held[slug]) return { id: 99, slug, name: slug };
        throw notFound();
      });
    };

    it('takes the class-specific name straight away when Github already shows the holder', async () => {
      heldAfter({ 'green-team': 0 });
      updateTeam.mockResolvedValue({
        id: 7,
        slug: 'green-team-cs1-25f',
        name: 'Green Team cs1-25f',
      });

      const result = await teamAdmin.renameTeam({
        actor: null,
        classroomId: 'class-1',
        slugOrId: 'blue-team',
        newName: 'Green Team',
      });

      expect(updateTeam.mock.calls).toEqual([
        ['cs1-org', 'blue-team', { name: 'Green Team cs1-25f' }],
      ]);
      expect(result).toMatchObject({
        newName: 'Green Team',
        newSlug: 'green-team-cs1-25f',
      });
    });

    it('takes the class-specific name after a 422, keeping the name given', async () => {
      heldAfter({ 'green-team': 1 });
      updateTeam.mockRejectedValueOnce(taken()).mockResolvedValueOnce({
        id: 7,
        slug: 'green-team-cs1-25f',
        name: 'Green Team cs1-25f',
      });

      const result = await teamAdmin.renameTeam({
        actor: null,
        classroomId: 'class-1',
        slugOrId: 'blue-team',
        newName: 'Green Team',
      });

      // Both renames are of its own team, by its own slug: the holder of
      // "Green Team" is never touched.
      expect(updateTeam.mock.calls).toEqual([
        ['cs1-org', 'blue-team', { name: 'Green Team' }],
        ['cs1-org', 'blue-team', { name: 'Green Team cs1-25f' }],
      ]);
      expect(teamFindBySlug).toHaveBeenCalledWith('green-team-cs1-25f', 'class-1');
      expect(teamRenameAndRepos).toHaveBeenCalledWith(
        expect.objectContaining({ newName: 'Green Team', newSlug: 'green-team-cs1-25f' })
      );
      expect(result).toMatchObject({ newName: 'Green Team', newSlug: 'green-team-cs1-25f' });
    });

    it('refuses, with nothing written, when the class-specific name is taken too', async () => {
      heldAfter({ 'green-team': 0, 'green-team-cs1-25f': 1 });
      updateTeam.mockRejectedValue(taken());

      await expect(
        teamAdmin.renameTeam({
          actor: null,
          classroomId: 'class-1',
          slugOrId: 'blue-team',
          newName: 'Green Team',
        })
      ).rejects.toThrow(/so is its class-specific name "Green Team cs1-25f"/);
      expect(updateTeam).toHaveBeenCalledTimes(1);
      expect(teamRenameAndRepos).not.toHaveBeenCalled();
      expect(deleteTeam).not.toHaveBeenCalled();
    });

    it('refuses before the second rename when this classroom has the class-specific slug', async () => {
      heldAfter({ 'green-team': 1 });
      updateTeam.mockRejectedValueOnce(taken());
      teamFindBySlug.mockImplementation(async (slug: string) =>
        slug === 'green-team-cs1-25f' ? { id: 'other-team', slug } : null
      );

      await expect(
        teamAdmin.renameTeam({
          actor: null,
          classroomId: 'class-1',
          slugOrId: 'blue-team',
          newName: 'Green Team',
        })
      ).rejects.toMatchObject({ code: 'name_collision' });
      expect(updateTeam).toHaveBeenCalledTimes(1);
    });

    it('answers a 422 with nobody on the name as Github refusing it, with no class-specific try', async () => {
      heldAfter({});
      updateTeam.mockRejectedValue(taken());

      await expect(
        teamAdmin.renameTeam({
          actor: null,
          classroomId: 'class-1',
          slugOrId: 'blue-team',
          newName: 'Green Team',
        })
      ).rejects.toMatchObject({
        code: 'name_refused',
        message: '[team] That name is taken or not allowed on Github. Choose another name.',
      });
      expect(updateTeam).toHaveBeenCalledTimes(1);
      expect(teamRenameAndRepos).not.toHaveBeenCalled();
    });
  });

  it('puts back the name the team had on Github, not its Classmoji name', async () => {
    // A team made under the class-specific name: "Blue Team" on Classmoji,
    // "Blue Team cs1-25f" on Github.
    teamFindFirst.mockResolvedValue({ ...TEAM, slug: 'blue-team-cs1-25f' });
    getTeamById.mockResolvedValue({
      id: 7,
      slug: 'blue-team-cs1-25f',
      name: 'Blue Team cs1-25f',
    });
    updateTeam.mockResolvedValue({
      id: 7,
      slug: 'cs1-25f-students',
      name: 'CS1-25F Students!',
    });

    await expect(
      teamAdmin.renameTeam({
        actor: null,
        classroomId: 'class-1',
        slugOrId: 'blue-team-cs1-25f',
        newName: 'CS1-25F Students!',
      })
    ).rejects.toMatchObject({ code: 'reserved_name' });
    expect(updateTeam).toHaveBeenLastCalledWith('cs1-org', 'cs1-25f-students', {
      name: 'Blue Team cs1-25f',
    });
  });

  it('refuses an unsupported provider before resolving anything', async () => {
    classroomFindById.mockResolvedValue({
      ...CLASSROOM,
      git_organization: { ...CLASSROOM.git_organization, provider: 'GITEA' },
    });

    await expect(
      teamAdmin.renameTeam({
        actor: null,
        classroomId: 'class-1',
        slugOrId: 'blue-team',
        newName: 'Green Team',
      })
    ).rejects.toMatchObject({ code: 'provider_unsupported' });
    expect(updateTeam).not.toHaveBeenCalled();
  });

  it('rejects an unknown team with no provider call', async () => {
    teamFindFirst.mockResolvedValue(null);

    await expect(
      teamAdmin.renameTeam({
        actor: null,
        classroomId: 'class-1',
        slugOrId: 'nope',
        newName: 'Green Team',
      })
    ).rejects.toMatchObject({ code: 'team_not_found' });
    expect(updateTeam).not.toHaveBeenCalled();
  });

  it('cascades the new slug onto matching repos and persists only the successes', async () => {
    teamFindByIdWithRepositories.mockResolvedValue({
      git_repos: [
        { id: 'r1', name: 'hw1-blue-team' },
        { id: 'r2', name: 'hw2-blue-team' },
        { id: 'r3', name: 'unrelated-repo' },
      ],
    });
    updateRepo.mockResolvedValueOnce({}).mockRejectedValueOnce(new Error('repo is archived'));

    const result = await teamAdmin.renameTeam({
      actor: null,
      classroomId: 'class-1',
      slugOrId: 'blue-team',
      newName: 'Green Team',
    });

    // The unrelated repo is skipped, so only two provider calls happen.
    expect(updateRepo).toHaveBeenCalledTimes(2);
    expect(updateRepo).toHaveBeenNthCalledWith(1, 'cs1-org', 'hw1-blue-team', {
      name: 'hw1-green-team',
    });

    // A failed repo must not be written to the DB as if it had been renamed.
    expect(teamRenameAndRepos).toHaveBeenCalledWith({
      teamId: 'team-1',
      newName: 'Green Team',
      newSlug: 'green-team',
      repoRenames: [{ id: 'r1', name: 'hw1-green-team' }],
    });
    expect(result.renamedRepos).toEqual(['hw1-green-team']);
    // The reason is reported; the provider's own message stays in the log.
    expect(result.failed).toEqual([{ name: 'hw2-blue-team', error: 'provider_error' }]);
  });

  it('renames only the trailing team segment of a repo name', async () => {
    teamFindByIdWithRepositories.mockResolvedValue({
      git_repos: [
        // The repository's slug contains the team's slug too.
        { id: 'r1', name: 'blue-team-lab-blue-team' },
        // A class-specific name: the class slug sits before the team's.
        { id: 'r2', name: 'lab-cs1-blue-team-blue-team' },
        // The slug inside the name, but not at its end: not this team's.
        { id: 'r3', name: 'lab-blue-team-x' },
      ],
    });
    updateRepo.mockResolvedValue({});

    const result = await teamAdmin.renameTeam({
      actor: null,
      classroomId: 'class-1',
      slugOrId: 'blue-team',
      newName: 'Green Team',
    });

    expect(updateRepo).toHaveBeenCalledTimes(2);
    expect(updateRepo).toHaveBeenNthCalledWith(1, 'cs1-org', 'blue-team-lab-blue-team', {
      name: 'blue-team-lab-green-team',
    });
    expect(updateRepo).toHaveBeenNthCalledWith(2, 'cs1-org', 'lab-cs1-blue-team-blue-team', {
      name: 'lab-cs1-blue-team-green-team',
    });
    expect(result.renamedRepos).toEqual([
      'blue-team-lab-green-team',
      'lab-cs1-blue-team-green-team',
    ]);
  });

  it('refuses a reserved authoritative slug and puts the provider name back', async () => {
    // Predicted: 'cs1-25f-students!' — not reserved. GitHub: 'cs1-25f-students'.
    updateTeam.mockResolvedValue({ id: 7, slug: 'cs1-25f-students', name: 'CS1-25F Students!' });

    await expect(
      teamAdmin.renameTeam({
        actor: null,
        classroomId: 'class-1',
        slugOrId: 'blue-team',
        newName: 'CS1-25F Students!',
      })
    ).rejects.toMatchObject({ code: 'reserved_name' });

    // Best-effort revert on the provider; nothing local was written.
    expect(updateTeam).toHaveBeenLastCalledWith('cs1-org', 'cs1-25f-students', {
      name: 'Blue Team',
    });
    expect(updateRepo).not.toHaveBeenCalled();
    expect(teamRenameAndRepos).not.toHaveBeenCalled();
  });

  it('rejects renaming onto a reserved classroom-team name', async () => {
    await expect(
      teamAdmin.renameTeam({
        actor: null,
        classroomId: 'class-1',
        slugOrId: 'blue-team',
        newName: 'cs1 25f students',
      })
    ).rejects.toMatchObject({ code: 'reserved_name' });
    expect(updateTeam).not.toHaveBeenCalled();
  });

  it('rejects an empty new name', async () => {
    await expect(
      teamAdmin.renameTeam({
        actor: null,
        classroomId: 'class-1',
        slugOrId: 'blue-team',
        newName: '  ',
      })
    ).rejects.toMatchObject({ code: 'invalid_name' });
  });
});

describe('teamAdmin.addTeamMembers', () => {
  it.each([
    [
      'not_own',
      'with no stored Github id',
      () => {
        teamFindFirst.mockResolvedValue({
          ...TEAM,
          provider: null,
          provider_id: null,
        });
      },
    ],
    [
      'gone',
      'whose Github team was deleted',
      () => {
        getTeamById.mockResolvedValue(null);
      },
    ],
  ])(
    'adds to a team %s (%s) in Classmoji only, saying Github was skipped',
    async (skip, _label, arrange) => {
      userFindFirst.mockResolvedValue({ id: 'u-1', login: 'ada' });
      arrange();

      const result = await teamAdmin.addTeamMembers({
        actor: null,
        classroomId: 'class-1',
        slugOrId: 'blue-team',
        logins: ['ada'],
      });

      expect(addTeamMember).not.toHaveBeenCalled();
      expect(addMemberToTeam).toHaveBeenCalledTimes(1);
      expect(result).toMatchObject({
        succeeded: [{ login: 'ada' }],
        failed: [],
        providerSkipped: skip,
      });
      expect(recordForActor.mock.calls[0][1]).toMatchObject({
        action: 'UPDATE',
        data: { provider_skipped: skip },
      });
    }
  );

  it('asks Github for the team by its id, adding under the slug it has there now', async () => {
    userFindFirst.mockResolvedValue({ id: 'u-1', login: 'ada' });
    getTeamById.mockResolvedValue({
      id: 7,
      slug: 'blue-renamed',
      name: 'Blue Renamed',
    });

    const result = await teamAdmin.addTeamMembers({
      actor: null,
      classroomId: 'class-1',
      slugOrId: 'blue-team',
      logins: ['ada'],
    });

    expect(getTeamById).toHaveBeenCalledWith('500', '7');
    expect(getTeam).not.toHaveBeenCalled();
    expect(addTeamMember).toHaveBeenCalledWith('cs1-org', 'blue-renamed', 'ada');
    expect(result.providerSkipped).toBeNull();
  });

  it('adds each login to the provider team and the local membership', async () => {
    userFindFirst.mockResolvedValue({ id: 'u-1', login: 'ada' });

    const result = await teamAdmin.addTeamMembers({
      actor: null,
      classroomId: 'class-1',
      slugOrId: 'blue-team',
      logins: ['ada'],
    });

    expect(addTeamMember).toHaveBeenCalledWith('cs1-org', 'blue-team', 'ada');
    expect(addMemberToTeam).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'team-1' }),
      'u-1',
      null
    );
    expect(result).toEqual({
      succeeded: [{ login: 'ada', user_id: 'u-1' }],
      failed: [],
      providerSkipped: null,
      providerAdded: ['ada'],
      providerSkippedLogins: [],
      noGitAccountUserIds: [],
      audit: NO_AUDIT,
    });
  });

  it('reports per-member failures instead of swallowing them, and keeps going', async () => {
    userFindFirst
      .mockResolvedValueOnce({ id: 'u-1', login: 'ada' })
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ id: 'u-3', login: 'grace' });
    addTeamMember.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('not in org'));

    const result = await teamAdmin.addTeamMembers({
      actor: null,
      classroomId: 'class-1',
      slugOrId: 'blue-team',
      logins: ['ada', 'ghost', 'grace'],
    });

    expect(result.succeeded).toEqual([{ login: 'ada', user_id: 'u-1' }]);
    expect(result.failed).toEqual([
      { login: 'ghost', error: 'not_found' },
      { login: 'grace', error: 'provider_error' },
    ]);
    expect(JSON.stringify(result.failed)).not.toContain('not in org');
    // The membership row is only written when the provider call succeeded.
    expect(addMemberToTeam).toHaveBeenCalledTimes(1);
  });

  it('adds only members of this classroom: anyone else is `invalid`, with no provider call', async () => {
    userFindFirst
      .mockResolvedValueOnce({ id: 'u-1', login: 'ada' })
      .mockResolvedValueOnce({ id: 'u-other-class', login: 'lin' });

    const result = await teamAdmin.addTeamMembers({
      actor: null,
      classroomId: 'class-1',
      slugOrId: 'blue-team',
      logins: ['ada', 'lin'],
    });

    // Each login's user is checked by its own id, never by a read of the classroom.
    expect(membershipFindMany.mock.calls).toEqual([
      [{ where: { classroom_id: 'class-1', user_id: { in: ['u-1'] } }, select: { user_id: true } }],
      [
        {
          where: { classroom_id: 'class-1', user_id: { in: ['u-other-class'] } },
          select: { user_id: true },
        },
      ],
    ]);
    expect(result).toEqual({
      succeeded: [{ login: 'ada', user_id: 'u-1' }],
      failed: [{ login: 'lin', error: 'invalid' }],
      providerSkipped: null,
      providerAdded: ['ada'],
      providerSkippedLogins: [],
      noGitAccountUserIds: [],
      audit: NO_AUDIT,
    });
    expect(addTeamMember).toHaveBeenCalledTimes(1);
    expect(addTeamMember).toHaveBeenCalledWith('cs1-org', 'blue-team', 'ada');
    expect(getLoginById).not.toHaveBeenCalled();
    expect(addMemberToTeam).toHaveBeenCalledTimes(1);
  });

  it("reads the memberships of the ids asked only, once, never the classroom's", async () => {
    // A team set's run adds team after team: each add reads its own members only.
    membershipFindMany.mockResolvedValue([{ user_id: 'u-1' }]);
    // No git account on the classroom's provider: added in Classmoji only.
    userFindUnique.mockResolvedValue({ id: 'u-1', accounts: [] });

    const result = await teamAdmin.addTeamMembers({
      actor: null,
      classroomId: 'class-1',
      slugOrId: 'blue-team',
      userIds: ['u-1', 'u-elsewhere', 'u-1'],
    });

    expect(membershipFindMany.mock.calls).toEqual([
      [
        {
          where: { classroom_id: 'class-1', user_id: { in: ['u-1', 'u-elsewhere'] } },
          select: { user_id: true },
        },
      ],
    ]);
    expect(result.succeeded).toEqual([{ login: null, user_id: 'u-1' }]);
    expect(result.failed).toEqual([{ login: null, user_id: 'u-elsewhere', error: 'invalid' }]);
    expect(addTeamMember).not.toHaveBeenCalled();
  });

  it('rejects an unknown team with no provider call', async () => {
    teamFindFirst.mockResolvedValue(null);

    await expect(
      teamAdmin.addTeamMembers({
        actor: null,
        classroomId: 'class-1',
        slugOrId: 'nope',
        logins: ['ada'],
      })
    ).rejects.toMatchObject({ code: 'team_not_found' });
    expect(addTeamMember).not.toHaveBeenCalled();
  });
});

describe('teamAdmin.removeTeamMember', () => {
  it('removes the membership in Classmoji only when the team has no stored Github id', async () => {
    userFindFirst.mockResolvedValue({ id: 'u-1', login: 'ada' });
    teamFindFirst.mockResolvedValue({
      ...TEAM,
      provider: null,
      provider_id: null,
    });

    const result = await teamAdmin.removeTeamMember({
      actor: null,
      classroomId: 'class-1',
      slugOrId: 'blue-team',
      login: 'ada',
    });

    expect(removeTeamMember).not.toHaveBeenCalled();
    expect(removeMemberFromTeam).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ removed: true, providerSkipped: 'not_own' });
  });

  it('writes no row when nothing was removed and Github was skipped', async () => {
    userFindFirst.mockResolvedValue({ id: 'u-1', login: 'ada' });
    getTeamById.mockResolvedValue(null);
    removeMemberFromTeam.mockResolvedValue({ count: 0 });

    const result = await teamAdmin.removeTeamMember({
      actor: null,
      classroomId: 'class-1',
      slugOrId: 'blue-team',
      login: 'ada',
    });

    expect(removeTeamMember).not.toHaveBeenCalled();
    expect(result).toMatchObject({ removed: false, providerSkipped: 'gone' });
    expect(recordForActor).not.toHaveBeenCalled();
  });

  it('resolves the user BEFORE the provider removal', async () => {
    userFindFirst.mockResolvedValue(null);

    await expect(
      teamAdmin.removeTeamMember({
        actor: null,
        classroomId: 'class-1',
        slugOrId: 'blue-team',
        login: 'ghost',
      })
    ).rejects.toMatchObject({ code: 'user_not_found' });
    expect(removeTeamMember).not.toHaveBeenCalled();
  });

  it('is idempotent when the membership row is already gone', async () => {
    userFindFirst.mockResolvedValue({ id: 'u-1', login: 'ada' });
    removeMemberFromTeam.mockResolvedValue({ count: 0 });

    const result = await teamAdmin.removeTeamMember({
      actor: null,
      classroomId: 'class-1',
      slugOrId: 'blue-team',
      login: 'ada',
    });

    expect(removeTeamMember).toHaveBeenCalledWith('cs1-org', 'blue-team', 'ada');
    expect(result).toEqual({
      teamId: 'team-1',
      login: 'ada',
      userId: 'u-1',
      removed: false,
      providerSkipped: null,
      audit: NO_AUDIT,
    });
  });

  it('uses the stored login casing for the provider call', async () => {
    userFindFirst.mockResolvedValue({ id: 'u-1', login: 'ada' });

    await teamAdmin.removeTeamMember({
      actor: null,
      classroomId: 'class-1',
      slugOrId: 'blue-team',
      login: 'Ada',
    });

    expect(userFindFirst.mock.calls[0][0].where).toEqual({
      accounts: {
        some: { provider_id: 'github', username: { equals: 'Ada', mode: 'insensitive' } },
      },
    });
    expect(removeTeamMember).toHaveBeenCalledWith('cs1-org', 'blue-team', 'ada');
  });
});

describe('teamAdmin.addTeamTags', () => {
  it('resolves the team through the classroom rather than trusting a caller id', async () => {
    tagFindMany.mockResolvedValue([{ id: 'tag-ok' }]);

    await teamAdmin.addTeamTags({
      actor: null,
      classroomId: 'class-1',
      slugOrId: 'blue-team',
      tagIds: ['tag-ok'],
    });

    expect(teamFindFirst.mock.calls[0][0].where.classroom_id).toBe('class-1');
    expect(teamTagCreate).toHaveBeenCalledWith('team-1', 'tag-ok');
  });

  it('rejects a tag id from another classroom and still attaches the valid ones', async () => {
    tagFindMany.mockResolvedValue([{ id: 'tag-ok' }]);

    const result = await teamAdmin.addTeamTags({
      actor: null,
      classroomId: 'class-1',
      slugOrId: 'blue-team',
      tagIds: ['tag-ok', 'tag-elsewhere'],
    });

    expect(teamTagCreate).toHaveBeenCalledTimes(1);
    expect(result.added).toEqual(['tag-ok']);
    expect(result.failed).toEqual([{ tagId: 'tag-elsewhere', error: 'invalid' }]);
  });

  it('treats an already-attached tag as added', async () => {
    tagFindMany.mockResolvedValue([{ id: 'tag-ok' }]);
    teamTagCreate.mockRejectedValue(Object.assign(new Error('unique'), { code: 'P2002' }));

    const result = await teamAdmin.addTeamTags({
      actor: null,
      classroomId: 'class-1',
      slugOrId: 'blue-team',
      tagIds: ['tag-ok'],
    });

    expect(result).toEqual({ added: ['tag-ok'], failed: [], audit: NO_AUDIT });
  });

  it('rejects an unknown team', async () => {
    teamFindFirst.mockResolvedValue(null);

    await expect(
      teamAdmin.addTeamTags({
        actor: null,
        classroomId: 'class-1',
        slugOrId: 'nope',
        tagIds: ['tag-ok'],
      })
    ).rejects.toMatchObject({ code: 'team_not_found' });
    expect(teamTagCreate).not.toHaveBeenCalled();
  });
});

describe('teamAdmin.removeTeamTag', () => {
  it('resolves the TeamTag row through its team classroom before deleting', async () => {
    teamTagFindFirst.mockResolvedValue({ id: 'tt-1', team_id: 'team-1', tag_id: 'tag-1' });

    const result = await teamAdmin.removeTeamTag({
      actor: null,
      classroomId: 'class-1',
      teamTagId: 'tt-1',
    });

    expect(teamTagFindFirst.mock.calls[0][0].where).toEqual({
      id: 'tt-1',
      team: { classroom_id: 'class-1' },
    });
    expect(teamTagRowDelete).toHaveBeenCalledWith({ where: { id: 'tt-1' } });
    expect(result).toEqual({
      teamTagId: 'tt-1',
      teamId: 'team-1',
      tagId: 'tag-1',
      audit: NO_AUDIT,
    });
  });

  it('does not delete a TeamTag that lives in another classroom', async () => {
    teamTagFindFirst.mockResolvedValue(null);

    await expect(
      teamAdmin.removeTeamTag({ actor: null, classroomId: 'class-1', teamTagId: 'tt-elsewhere' })
    ).rejects.toMatchObject({ code: 'tag_not_found' });
    expect(teamTagRowDelete).not.toHaveBeenCalled();
  });

  it("refuses to remove the team's last tag", async () => {
    teamTagFindFirst.mockResolvedValue({ id: 'tt-1', team_id: 'team-1', tag_id: 'tag-1' });
    teamTagCount.mockResolvedValue(1);

    await expect(
      teamAdmin.removeTeamTag({ actor: null, classroomId: 'class-1', teamTagId: 'tt-1' })
    ).rejects.toMatchObject({ code: 'tag_required' });
    expect(teamTagCount).toHaveBeenCalledWith({ where: { team_id: 'team-1' } });
    expect(teamTagRowDelete).not.toHaveBeenCalled();
  });

  it('counts the tags inside the transaction, behind a row lock on the team', async () => {
    teamTagFindFirst.mockResolvedValue({ id: 'tt-1', team_id: 'team-1', tag_id: 'tag-1' });

    await teamAdmin.removeTeamTag({ actor: null, classroomId: 'class-1', teamTagId: 'tt-1' });

    expect(transaction).toHaveBeenCalledTimes(1);
    const [strings, ...values] = queryRaw.mock.calls[0] as [string[], ...unknown[]];
    expect(strings.join('?')).toContain('FOR UPDATE');
    expect(values).toEqual(['team-1']);
    // The lock is taken BEFORE the count that authorizes the delete, and the
    // delete happens after both.
    expect(queryRaw.mock.invocationCallOrder[0]).toBeLessThan(
      teamTagCount.mock.invocationCallOrder[0]
    );
    expect(teamTagCount.mock.invocationCallOrder[0]).toBeLessThan(
      teamTagRowDelete.mock.invocationCallOrder[0]
    );
  });
});

describe('teamTag.service', () => {
  it('has no delete: removeTeamTag, with its last-tag rule, is the only way a tag comes off', async () => {
    const teamTagService =
      await vi.importActual<typeof import('../teamTag.service.ts')>('../teamTag.service.ts');

    expect(Object.keys(teamTagService)).toEqual(['create']);
  });
});

describe('TeamServiceError', () => {
  it('carries a code callers can switch on', () => {
    const error = new TeamServiceError('team_not_found', 'nope');
    expect(error).toBeInstanceOf(Error);
    expect(error.name).toBe('TeamServiceError');
    expect(error.code).toBe('team_not_found');
  });
});

describe('describeTeamFailureReason', () => {
  it('gives every reason in the closed vocabulary a phrase', () => {
    for (const reason of ['provider_error', 'not_found', 'db_error', 'invalid'] as const) {
      expect(teamAdmin.describeTeamFailureReason(reason)).toBeTruthy();
    }
  });
});

describe('isReservedSlug', () => {
  it('matches the classroom membership-team suffixes only', () => {
    expect(teamAdmin.isReservedSlug('cs1-25f-students')).toBe(true);
    expect(teamAdmin.isReservedSlug('cs1-25f-assistants')).toBe(true);
    expect(teamAdmin.isReservedSlug('blue-team')).toBe(false);
    expect(teamAdmin.isReservedSlug('cs1-25f-students-2')).toBe(false);
  });
});

describe('teamAdmin — a stale Github login', () => {
  beforeEach(() => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    userFindFirst.mockResolvedValue({ id: 'u-1', login: 'ada' });
    accountFindFirst.mockResolvedValue({ id: 'acct-1', account_id: '42', username: 'ada' });
  });

  it('adds whoever holds the account id now after a rename', async () => {
    getLoginById.mockResolvedValue('ada-renamed');

    const result = await teamAdmin.addTeamMembers({
      actor: null,
      classroomId: 'class-1',
      slugOrId: 'blue-team',
      logins: ['ada'],
    });

    expect(getLoginById).toHaveBeenCalledWith('42');
    expect(addTeamMember).toHaveBeenCalledWith('cs1-org', 'blue-team', 'ada-renamed');
    expect(result.succeeded).toEqual([{ login: 'ada-renamed', user_id: 'u-1' }]);
  });

  it('adds nobody when Github no longer has the account', async () => {
    getLoginById.mockResolvedValue(null);

    const result = await teamAdmin.addTeamMembers({
      actor: null,
      classroomId: 'class-1',
      slugOrId: 'blue-team',
      logins: ['ada'],
    });

    expect(addTeamMember).not.toHaveBeenCalled();
    expect(addMemberToTeam).not.toHaveBeenCalled();
    expect(result.failed).toEqual([{ login: 'ada', error: 'not_found' }]);
  });

  it('still removes the local membership when Github no longer has the account', async () => {
    getLoginById.mockResolvedValue(null);
    removeMemberFromTeam.mockResolvedValue({ count: 1 });

    const result = await teamAdmin.removeTeamMember({
      actor: null,
      classroomId: 'class-1',
      slugOrId: 'blue-team',
      login: 'ada',
    });

    expect(removeTeamMember).not.toHaveBeenCalled();
    expect(removeMemberFromTeam).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'team-1' }),
      'u-1',
      null
    );
    expect(result).toEqual({
      teamId: 'team-1',
      login: 'ada',
      userId: 'u-1',
      removed: true,
      providerSkipped: null,
      audit: NO_AUDIT,
    });
  });
});

describe('teamAdmin.checkProviderTeam', () => {
  const GITHUB_ORG = { provider: 'GITHUB', provider_id: '500' };

  it('refuses a row whose provider is another one than Github, with no lookup', async () => {
    const check = await teamAdmin.checkProviderTeam({ getTeamById }, GITHUB_ORG, {
      slug: 'blue-team',
      provider: 'GITLAB',
      provider_id: '7',
    });
    expect(check).toEqual({ state: 'not_own' });
    expect(getTeamById).not.toHaveBeenCalled();
  });

  it('looks up a row with no stored provider but an id, by that id', async () => {
    const check = await teamAdmin.checkProviderTeam({ getTeamById }, GITHUB_ORG, {
      slug: 'blue-team',
      provider: null,
      provider_id: '7',
    });
    expect(check).toEqual({ state: 'own', slug: 'blue-team', name: 'Blue Team' });
    expect(getTeamById).toHaveBeenCalledWith('500', '7');
  });
});

describe('a name another team of this classroom has', () => {
  const HELD = { id: 'team-2' };

  it('refuses a create, ignoring case, before anything reaches Github', async () => {
    teamNameFindFirst.mockResolvedValue(HELD);

    await expect(
      teamAdmin.createTeam({
        actor: null,
        classroomId: 'class-1',
        name: 'blue TEAM',
        tagIds: ['tag-1'],
      })
    ).rejects.toMatchObject({
      code: 'name_collision',
      message: '[team] A team with that name already exists in this classroom.',
    });
    expect(teamNameFindFirst.mock.calls[0][0].where).toEqual({
      classroom_id: 'class-1',
      name: { equals: 'blue TEAM', mode: 'insensitive' },
    });
    expect(getTeam).not.toHaveBeenCalled();
    expect(createTeam).not.toHaveBeenCalled();
    expect(teamCreate).not.toHaveBeenCalled();
  });

  it("refuses a student's own team in the same words, before anything reaches Github", async () => {
    teamNameFindFirst.mockResolvedValue(HELD);
    getTeam.mockRejectedValue(notFound());

    await expect(
      teamAdmin.createStudentTeam({
        actor: null,
        classroomId: 'class-1',
        name: 'Blue Team',
        userId: 'u-1',
        tagId: 'tag-1',
      })
    ).rejects.toMatchObject({
      code: 'name_collision',
      message: '[team] A team with that name already exists in this classroom.',
    });
    expect(teamNameFindFirst.mock.calls[0][0].where).toEqual({
      classroom_id: 'class-1',
      name: { equals: 'Blue Team', mode: 'insensitive' },
    });
    expect(getTeam).not.toHaveBeenCalled();
    expect(createTeam).not.toHaveBeenCalled();
    expect(teamCreateWithMembershipAndTag).not.toHaveBeenCalled();
  });

  it('refuses a rename onto it, leaving out the team being renamed', async () => {
    teamNameFindFirst.mockResolvedValue(HELD);

    await expect(
      teamAdmin.renameTeam({
        actor: null,
        classroomId: 'class-1',
        slugOrId: 'blue-team',
        newName: 'Red Team',
      })
    ).rejects.toMatchObject({ code: 'name_collision' });
    expect(teamNameFindFirst.mock.calls[0][0].where).toEqual({
      classroom_id: 'class-1',
      name: { equals: 'Red Team', mode: 'insensitive' },
      id: { not: 'team-1' },
    });
    expect(getTeamById).not.toHaveBeenCalled();
    expect(updateTeam).not.toHaveBeenCalled();
    expect(teamRenameAndRepos).not.toHaveBeenCalled();
  });
});

describe('teamAdmin.renameTeam to the name the team has', () => {
  it('changes nothing: no Github call, no repository rename, no row', async () => {
    // Its usual Github name has come free: still nothing is done.
    getTeam.mockRejectedValue(notFound());
    teamFindByIdWithRepositories.mockResolvedValue({
      git_repos: [{ id: 'repo-1', name: 'hw1-blue-team', repository_id: 'r-1' }],
    });

    const result = await teamAdmin.renameTeam({
      actor: { userId: 'u-owner', role: 'OWNER', via: 'web', tool: 'web:teams.rename' } as never,
      classroomId: 'class-1',
      slugOrId: 'blue-team',
      newName: '  Blue Team ',
    });

    expect(result).toEqual({
      teamId: 'team-1',
      newName: 'Blue Team',
      newSlug: 'blue-team',
      renamedRepos: [],
      failed: [],
      providerSkipped: null,
      unchanged: true,
      audit: NO_AUDIT,
    });
    expect(getTeamById).not.toHaveBeenCalled();
    expect(updateTeam).not.toHaveBeenCalled();
    expect(updateRepo).not.toHaveBeenCalled();
    expect(teamRenameAndRepos).not.toHaveBeenCalled();
    expect(recordForActor).not.toHaveBeenCalled();
  });
});

describe('teamAdmin.addTeamMembers when an add answers 404', () => {
  const twoMembers = () => {
    userFindFirst
      .mockResolvedValueOnce({ id: 'u-1', login: 'ada' })
      .mockResolvedValueOnce({ id: 'u-3', login: 'grace' });
  };

  it('checks the team again once and follows it to its new slug', async () => {
    twoMembers();
    getTeamById
      .mockResolvedValueOnce({ id: 7, slug: 'blue-team', name: 'Blue Team' })
      .mockResolvedValueOnce({ id: 7, slug: 'blue-renamed', name: 'Blue Renamed' });
    addTeamMember.mockImplementation(async (_org: string, slug: string) => {
      if (slug === 'blue-team') throw notFound();
    });

    const result = await teamAdmin.addTeamMembers({
      actor: null,
      classroomId: 'class-1',
      slugOrId: 'blue-team',
      logins: ['ada', 'grace'],
    });

    expect(getTeamById).toHaveBeenCalledTimes(2);
    expect(addTeamMember.mock.calls).toEqual([
      ['cs1-org', 'blue-team', 'ada'],
      ['cs1-org', 'blue-renamed', 'ada'],
      ['cs1-org', 'blue-renamed', 'grace'],
    ]);
    expect(result).toMatchObject({
      succeeded: [{ login: 'ada' }, { login: 'grace' }],
      failed: [],
      providerSkipped: null,
    });
    expect(addMemberToTeam).toHaveBeenCalledTimes(2);
  });

  it('adds that login and the rest in Classmoji only when the team is gone', async () => {
    twoMembers();
    getTeamById
      .mockResolvedValueOnce({ id: 7, slug: 'blue-team', name: 'Blue Team' })
      .mockResolvedValueOnce(null);
    addTeamMember.mockRejectedValue(notFound());

    const result = await teamAdmin.addTeamMembers({
      actor: null,
      classroomId: 'class-1',
      slugOrId: 'blue-team',
      logins: ['ada', 'grace'],
    });

    expect(addTeamMember).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({
      succeeded: [{ login: 'ada' }, { login: 'grace' }],
      failed: [],
      providerSkipped: 'gone',
      providerAdded: [],
      providerSkippedLogins: ['ada', 'grace'],
    });
    expect(addMemberToTeam).toHaveBeenCalledTimes(2);
  });

  it('says which logins reached Github when the team goes partway through', async () => {
    twoMembers();
    getTeamById
      .mockResolvedValueOnce({ id: 7, slug: 'blue-team', name: 'Blue Team' })
      .mockResolvedValueOnce(null);
    // ada reaches Github; grace's add answers 404 and the team is gone.
    addTeamMember.mockResolvedValueOnce(undefined).mockRejectedValueOnce(notFound());

    const result = await teamAdmin.addTeamMembers({
      actor: { userId: 'u-9', role: 'OWNER', via: 'web', tool: 'web:teams.add_members' } as never,
      classroomId: 'class-1',
      slugOrId: 'blue-team',
      logins: ['ada', 'grace'],
    });

    expect(result).toMatchObject({
      succeeded: [{ login: 'ada' }, { login: 'grace' }],
      providerSkipped: 'gone',
      providerAdded: ['ada'],
      providerSkippedLogins: ['grace'],
    });
    // The row names people by user id, never by Github login.
    expect(recordForActor.mock.calls[0][1]).toMatchObject({
      data: { provider_skipped: 'gone', provider_skipped_user_ids: ['u-3'] },
    });
    expect(recordForActor.mock.calls[0][1].data).not.toHaveProperty('provider_skipped_logins');
  });

  it('lists as added in Classmoji only just the members this call put on the team', async () => {
    twoMembers();
    getTeamById
      .mockResolvedValueOnce({ id: 7, slug: 'blue-team', name: 'Blue Team' })
      .mockResolvedValueOnce(null);
    addTeamMember.mockResolvedValueOnce(undefined).mockRejectedValueOnce(notFound());
    // grace was already on the team: nothing was added for her.
    addMemberToTeam.mockResolvedValueOnce({ added: true }).mockResolvedValueOnce({ added: false });

    const result = await teamAdmin.addTeamMembers({
      actor: { userId: 'u-9', role: 'OWNER', via: 'web', tool: 'web:teams.add_members' } as never,
      classroomId: 'class-1',
      slugOrId: 'blue-team',
      logins: ['ada', 'grace'],
    });

    expect(result).toMatchObject({ providerAdded: ['ada'], providerSkippedLogins: [] });
    expect(recordForActor.mock.calls[0][1].data).toMatchObject({ provider_skipped_user_ids: [] });
  });

  it('names no one on the row when no login reached Github', async () => {
    twoMembers();
    getTeamById.mockResolvedValueOnce(null);

    await teamAdmin.addTeamMembers({
      actor: { userId: 'u-9', role: 'OWNER', via: 'web', tool: 'web:teams.add_members' } as never,
      classroomId: 'class-1',
      slugOrId: 'blue-team',
      logins: ['ada', 'grace'],
    });

    expect(addTeamMember).not.toHaveBeenCalled();
    expect(recordForActor.mock.calls[0][1].data).toMatchObject({ provider_skipped: 'gone' });
    expect(recordForActor.mock.calls[0][1].data).not.toHaveProperty('provider_skipped_user_ids');
  });

  it("fails only that login when the team is still on its slug (the 404 was the login's)", async () => {
    twoMembers();
    addTeamMember.mockRejectedValueOnce(notFound()).mockRejectedValueOnce(notFound());

    const result = await teamAdmin.addTeamMembers({
      actor: null,
      classroomId: 'class-1',
      slugOrId: 'blue-team',
      logins: ['ada', 'grace'],
    });

    // One check, one re-check: the second 404 is not checked again.
    expect(getTeamById).toHaveBeenCalledTimes(2);
    expect(addTeamMember).toHaveBeenCalledTimes(2);
    expect(result).toMatchObject({
      succeeded: [],
      failed: [
        { login: 'ada', error: 'not_found' },
        { login: 'grace', error: 'not_found' },
      ],
      providerSkipped: null,
    });
    expect(addMemberToTeam).not.toHaveBeenCalled();
  });
});
