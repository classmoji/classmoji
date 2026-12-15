/**
 * The team services write the audit row of what they saved, against a REAL
 * Postgres: one TEAMS row with exactly the actor's fields (a web actor, and an
 * MCP one under View as), written after the save; the members' user ids on a
 * membership change; no row when nothing was saved (a member already on the
 * team, a tag already attached, a rename to the same name, a member neither
 * the provider nor the team had), and a row with `removed: false` for a
 * provider removal of someone not on the team here; none and no throw for
 * `actor: null`; and a saved change that
 * reports `missed` when its row could not be written (an actor with no user
 * row, which the `audit_logs.user_id` foreign key refuses). Owner A in
 * classroom X cannot create a team under classroom Y's tag nor add Y's student
 * to a team of X, and rows stay in the classroom changed.
 *
 * Covers teamAdmin.createTeam, deleteTeam, renameTeam, addTeamMembers,
 * removeTeamMember, addTeamTags and removeTeamTag, and the self-formed teams
 * of the student team page: team.createWithMembershipAndTag and
 * teamMembership.addMemberToTeam / removeMemberFromTeam.
 *
 * Two classrooms on one Github organization: the second class's team of a
 * name the first holds gets its own Github team under the class-specific name
 * (on create and on rename), a class-specific name too long is refused, and a
 * delete, rename or member change of a team whose Github team is another
 * class's leaves that team alone.
 *
 * The git provider is faked: it keeps the organization's teams by slug and
 * refuses a taken name (422), as Github does; everything else is the
 * database. SAFETY: fixtures are namespaced with a fresh uuid and torn down in
 * afterAll (deleting the git organization cascades classrooms, teams, tags,
 * memberships and audit rows). Skipped unless DATABASE_URL names a LOCAL,
 * non-shared database, like the other integration tests here.
 */

import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { randomUUID } from 'node:crypto';

import getPrisma from '@classmoji/database';
import type { AuditActor } from '../audit.service.ts';

const provider = vi.hoisted(() => ({
  slugOf: (name: string) => name.trim().toLowerCase().replace(/\s+/g, '-'),
  /** Run during a team rename on the provider: another save landing meanwhile. */
  duringUpdateTeam: null as null | (() => Promise<void>),
  /** Github account ids the provider no longer knows. */
  goneAccounts: new Set<string>(),
  removeTeamMember: vi.fn(async () => undefined),
  /** What a lookup by repo id finds; an id not here is not found. */
  reposById: new Map<string, { name: string; namespace: string; pendingDeletion: boolean }>(),
  /** Repo names whose delete the provider refuses. */
  refuseDelete: new Set<string>(),
  /** The organization's teams by slug, as Github keeps them. */
  teams: new Map<string, { id: number; slug: string; name: string }>(),
}));
const teamNotFound = () => Object.assign(new Error('Not Found'), { status: 404 });
const teamNameTaken = () => Object.assign(new Error('Validation Failed'), { status: 422 });
vi.mock('../../git/index.ts', async importOriginal => ({
  ...(await importOriginal<typeof import('../../git/index.ts')>()),
  getGitProvider: () => ({
    getTeam: async (_org: string, slug: string) => {
      const team = provider.teams.get(slug);
      if (!team) throw teamNotFound();
      return team;
    },
    getTeamById: async (_orgId: string, teamId: string) =>
      [...provider.teams.values()].find(team => String(team.id) === teamId) ?? null,
    createTeam: async (_org: string, name: string) => {
      const team = { id: Math.floor(Math.random() * 1e9), name, slug: provider.slugOf(name) };
      if (provider.teams.has(team.slug)) throw teamNameTaken();
      provider.teams.set(team.slug, team);
      return team;
    },
    updateTeam: async (_org: string, slug: string, { name }: { name: string }) => {
      await provider.duringUpdateTeam?.();
      const current = provider.teams.get(slug);
      if (!current) throw teamNotFound();
      const team = { id: current.id, name, slug: provider.slugOf(name) };
      const holder = provider.teams.get(team.slug);
      if (holder && holder.id !== current.id) throw teamNameTaken();
      provider.teams.delete(slug);
      provider.teams.set(team.slug, team);
      return team;
    },
    deleteTeam: async (_org: string, slug: string) => {
      provider.teams.delete(slug);
    },
    deleteRepository: async (_owner: string, name: string) => {
      if (provider.refuseDelete.has(name)) {
        throw Object.assign(new Error('Forbidden'), { status: 403 });
      }
    },
    getRepositoryById: async (id: string) => provider.reposById.get(id) ?? null,
    updateRepo: async () => undefined,
    addTeamMember: async () => undefined,
    removeTeamMember: provider.removeTeamMember,
    // The stored Github login is the current one; a gone account has none.
    getLoginById: async (id: string) => (provider.goneAccounts.has(id) ? null : `login-${id}`),
  }),
}));

const teamAdmin = await import('../teamAdmin.service.ts');
const teamService = await import('../team.service.ts');
const teamMembership = await import('../teamMembership.service.ts');
const audit = await import('../audit.service.ts');

const DATABASE_URL = process.env.DATABASE_URL ?? '';
const isLocal = /@(localhost|127\.0\.0\.1)[:/]/.test(DATABASE_URL);
const isSharedDevDb = /\/classmoji(\?|$)/.test(DATABASE_URL);
const RUN = Boolean(DATABASE_URL) && isLocal && !isSharedDevDb;

describe.skipIf(!RUN)('team services write their audit rows (integration)', () => {
  const suite = randomUUID().slice(0, 8);
  const prisma = getPrisma();
  const userIds: string[] = [];
  let orgId: string;
  let serial = 0;

  interface Person {
    id: string;
    login: string;
  }
  interface Fixture {
    label: string;
    classroomId: string;
    owner: Person;
    student: Person;
    other: Person;
    tagId: string;
  }
  let X: Fixture;
  let Y: Fixture;

  /** A user with a Github account whose stored login is `login-<account id>`. */
  const makeUser = async (label: string): Promise<Person> => {
    const accountId = `${suite}${++serial}`;
    const user = await prisma.user.create({
      data: {
        email: `teamaudit-${label}-${serial}-${suite}@example.test`,
        accounts: {
          create: {
            provider_id: 'github',
            account_id: accountId,
            username: `login-${accountId}`,
          },
        },
      },
      select: { id: true },
    });
    userIds.push(user.id);
    return { id: user.id, login: `login-${accountId}` };
  };

  const makeClassroom = async (label: string): Promise<Fixture> => {
    const row = await prisma.classroom.create({
      data: {
        slug: `teamaudit-${label}-${suite}`,
        git_org_id: orgId,
        name: `Team audit ${label} ${suite}`,
        content_namespace: `teamaudit-${label}-${suite}`,
        content_repo: `content-teamaudit-${label}-${suite}`,
      },
      select: { id: true },
    });
    const owner = await makeUser(`owner-${label}`);
    const student = await makeUser(`student-${label}`);
    const other = await makeUser(`other-${label}`);
    await prisma.classroomMembership.createMany({
      data: [
        { classroom_id: row.id, user_id: owner.id, role: 'OWNER', has_accepted_invite: true },
        { classroom_id: row.id, user_id: student.id, role: 'STUDENT', has_accepted_invite: true },
        { classroom_id: row.id, user_id: other.id, role: 'STUDENT', has_accepted_invite: true },
      ],
    });
    const tag = await prisma.tag.create({
      data: { classroom_id: row.id, name: `Projects ${suite}` },
      select: { id: true },
    });
    return { label, classroomId: row.id, owner, student, other, tagId: tag.id };
  };

  const SELECT = {
    user_id: true,
    classroom_id: true,
    role: true,
    resource_type: true,
    resource_id: true,
    action: true,
    data: true,
  } as const;
  const rowsIn = (classroomId: string) =>
    prisma.auditLog.findMany({
      where: { classroom_id: classroomId },
      orderBy: { timestamp: 'asc' },
      select: SELECT,
    });
  const newRows = async <T>(f: Fixture, fn: () => Promise<T>) => {
    const before = (await rowsIn(f.classroomId)).length;
    const value = await fn();
    return { value, rows: (await rowsIn(f.classroomId)).slice(before) };
  };

  const webActor = (f: Fixture, tool: string): AuditActor => ({
    userId: f.owner.id,
    role: 'OWNER',
    tool,
    impersonatedBy: null,
  });
  const ADMIN = randomUUID();
  const mcpActor = (f: Fixture, tool: string): AuditActor => ({
    userId: f.owner.id,
    role: 'OWNER',
    tool,
    impersonatedBy: ADMIN,
    clientId: 'client-1',
    via: 'mcp',
  });
  const MCP_KEYS = { via: 'mcp', client_id: 'client-1', impersonated_by: ADMIN };
  const ghost = (tool: string): AuditActor => ({ userId: randomUUID(), role: 'OWNER', tool });
  const quietly = async <T>(fn: () => Promise<T>) => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      return await fn();
    } finally {
      logged.mockRestore();
    }
  };

  const createTeam = (f: Fixture, name: string, actor: AuditActor | null) =>
    teamAdmin.createTeam({
      classroomId: f.classroomId,
      name: `${name} ${suite}`,
      tagIds: [f.tagId],
      actor,
    });

  beforeAll(async () => {
    const org = await prisma.gitOrganization.create({
      data: {
        provider: 'GITHUB',
        provider_id: `teamaudit-${suite}`,
        login: `ta-${suite}`,
        github_installation_id: `inst-${suite}`,
      },
    });
    orgId = org.id;
    X = await makeClassroom('x');
    Y = await makeClassroom('y');
  });

  afterAll(async () => {
    if (orgId) await prisma.gitOrganization.delete({ where: { id: orgId } }).catch(() => {});
    await prisma.user.deleteMany({ where: { id: { in: userIds } } }).catch(() => {});
  });

  describe('createTeam', () => {
    it('one TEAMS / CREATE row for a web actor', async () => {
      const { value, rows } = await newRows(X, () =>
        createTeam(X, 'Red', webActor(X, 'web:teams.create'))
      );
      expect(value.audit).toEqual({ written: 1, missed: 0 });
      expect(rows).toEqual([
        {
          user_id: X.owner.id,
          classroom_id: X.classroomId,
          role: 'OWNER',
          resource_type: 'TEAMS',
          resource_id: value.team.id,
          action: 'CREATE',
          data: {
            tool: 'web:teams.create',
            team_id: value.team.id,
            slug: value.team.slug,
            is_visible: false,
            tags_added: 1,
            tags_failed: 0,
          },
        },
      ]);
    });

    it('an MCP actor under View as; a tag of another classroom counts as failed', async () => {
      const { value, rows } = await newRows(X, () =>
        teamAdmin.createTeam({
          classroomId: X.classroomId,
          name: `Blue ${suite}`,
          isVisible: true,
          tagIds: [X.tagId, Y.tagId],
          actor: mcpActor(X, 'team_create'),
        })
      );
      expect(rows).toEqual([
        {
          user_id: X.owner.id,
          classroom_id: X.classroomId,
          role: 'OWNER',
          resource_type: 'TEAMS',
          resource_id: value.team.id,
          action: 'CREATE',
          data: {
            ...MCP_KEYS,
            tool: 'team_create',
            team_id: value.team.id,
            slug: value.team.slug,
            is_visible: true,
            tags_added: 1,
            tags_failed: 1,
          },
        },
      ]);
    });

    it('owner A cannot create a team in X under Y’s tag: refused, no row anywhere', async () => {
      const beforeY = (await rowsIn(Y.classroomId)).length;
      const { rows } = await newRows(X, async () =>
        expect(
          teamAdmin.createTeam({
            classroomId: X.classroomId,
            name: `Foreign ${suite}`,
            tagIds: [Y.tagId],
            actor: webActor(X, 'web:teams.create'),
          })
        ).rejects.toMatchObject({ code: 'tag_required' })
      );
      expect(rows).toEqual([]);
      expect((await rowsIn(Y.classroomId)).length).toBe(beforeY);
    });

    it('no row for actor: null; the team stands when its row cannot be written', async () => {
      const nulled = await newRows(X, () => createTeam(X, 'Quiet', null));
      expect(nulled.value.audit).toEqual({ written: 0, missed: 0 });
      expect(nulled.rows).toEqual([]);

      const lost = await quietly(() => createTeam(X, 'Lost', ghost('web:teams.create')));
      expect(lost.audit).toEqual({ written: 0, missed: 1 });
      expect(await prisma.team.findUnique({ where: { id: lost.team.id } })).not.toBeNull();
    });
  });

  describe('members', () => {
    it('records the user ids it added, and nothing for a member already on the team', async () => {
      const { team } = await createTeam(X, 'Members', null);
      const first = await newRows(X, () =>
        teamAdmin.addTeamMembers({
          classroomId: X.classroomId,
          slugOrId: team.slug,
          logins: [X.student.login],
          actor: mcpActor(X, 'team_members_add'),
        })
      );
      expect(first.value.audit).toEqual({ written: 1, missed: 0 });
      expect(first.rows).toEqual([
        {
          user_id: X.owner.id,
          classroom_id: X.classroomId,
          role: 'OWNER',
          resource_type: 'TEAMS',
          resource_id: team.id,
          action: 'UPDATE',
          data: {
            ...MCP_KEYS,
            tool: 'team_members_add',
            team_id: team.id,
            slug: team.slug,
            succeeded: [X.student.login],
            failed: [],
            user_ids: [X.student.id],
          },
        },
      ]);

      // Again, with a newcomer: only the newcomer is recorded as added.
      const second = await newRows(X, () =>
        teamAdmin.addTeamMembers({
          classroomId: X.classroomId,
          slugOrId: team.slug,
          logins: [X.student.login, X.other.login],
          actor: webActor(X, 'web:teams.add_members'),
        })
      );
      expect(second.rows.map(r => (r.data as { user_ids: string[] }).user_ids)).toEqual([
        [X.other.id],
      ]);

      const repeat = await newRows(X, () =>
        teamAdmin.addTeamMembers({
          classroomId: X.classroomId,
          slugOrId: team.slug,
          logins: [X.student.login],
          actor: webActor(X, 'web:teams.add_members'),
        })
      );
      expect(repeat.value.audit).toEqual({ written: 0, missed: 0 });
      expect(repeat.rows).toEqual([]);
    });

    it('does not add classroom Y’s student to a team of X, and writes no row', async () => {
      const { team } = await createTeam(X, 'Closed', null);
      const { value, rows } = await newRows(X, () =>
        teamAdmin.addTeamMembers({
          classroomId: X.classroomId,
          slugOrId: team.slug,
          logins: [Y.student.login],
          actor: webActor(X, 'web:teams.add_members'),
        })
      );
      expect(value.succeeded).toEqual([]);
      expect(value.failed).toEqual([{ login: Y.student.login, error: 'invalid' }]);
      expect(rows).toEqual([]);
      expect(await prisma.teamMembership.count({ where: { team_id: team.id } })).toBe(0);
    });

    it('records a removal with the user id, and a provider removal with no local row as removed: false', async () => {
      const { team } = await createTeam(X, 'Leaving', null);
      await teamAdmin.addTeamMembers({
        classroomId: X.classroomId,
        slugOrId: team.slug,
        logins: [X.student.login],
        actor: null,
      });
      const removed = await newRows(X, () =>
        teamAdmin.removeTeamMember({
          classroomId: X.classroomId,
          slugOrId: team.slug,
          login: X.student.login,
          actor: webActor(X, 'web:teams.remove_member'),
        })
      );
      expect(removed.rows).toEqual([
        {
          user_id: X.owner.id,
          classroom_id: X.classroomId,
          role: 'OWNER',
          resource_type: 'TEAMS',
          resource_id: team.id,
          action: 'UPDATE',
          data: {
            tool: 'web:teams.remove_member',
            team_id: team.id,
            login: X.student.login,
            removed: true,
            user_id: X.student.id,
          },
        },
      ]);
      const again = await newRows(X, () =>
        teamAdmin.removeTeamMember({
          classroomId: X.classroomId,
          slugOrId: team.slug,
          login: X.student.login,
          actor: webActor(X, 'web:teams.remove_member'),
        })
      );
      // Not on the team here, but the provider removal still ran: recorded.
      expect(again.value.removed).toBe(false);
      expect(again.value.audit).toEqual({ written: 1, missed: 0 });
      expect(again.rows.map(r => [r.resource_id, r.data])).toEqual([
        [
          team.id,
          {
            tool: 'web:teams.remove_member',
            team_id: team.id,
            login: X.student.login,
            removed: false,
            user_id: X.student.id,
          },
        ],
      ]);
    });

    it('writes no row when neither the provider nor the team had the member', async () => {
      const { team } = await createTeam(X, 'Nobody', null);
      const accountId = X.other.login.slice('login-'.length);
      provider.goneAccounts.add(accountId);
      provider.removeTeamMember.mockClear();
      try {
        const none = await newRows(X, () =>
          teamAdmin.removeTeamMember({
            classroomId: X.classroomId,
            slugOrId: team.slug,
            login: X.other.login,
            actor: webActor(X, 'web:teams.remove_member'),
          })
        );
        expect(provider.removeTeamMember).not.toHaveBeenCalled();
        expect(none.value).toMatchObject({ removed: false, audit: { written: 0, missed: 0 } });
        expect(none.rows).toEqual([]);
      } finally {
        provider.goneAccounts.delete(accountId);
      }
    });
  });

  describe('renameTeam and its repositories', () => {
    /** A team of X with two repositories named after its slug, and one that is not. */
    const linkedTeam = async (name: string) => {
      const { team } = await createTeam(X, name, null);
      const repository = await prisma.repository.create({
        data: {
          classroom_id: X.classroomId,
          title: `Lab ${name} ${suite}`,
          slug: `lab-${randomUUID().slice(0, 6)}-${suite}`,
          template: 'org/template',
          type: 'GROUP',
        },
        select: { id: true },
      });
      const repo = (prefix: string) =>
        prisma.gitRepo.create({
          data: {
            provider: 'GITHUB',
            provider_id: `gr-${randomUUID()}`,
            name: `${prefix}-${team.slug}`,
            classroom_id: X.classroomId,
            repository_id: repository.id,
            team_id: team.id,
          },
          select: { id: true },
        });
      const repos = [await repo('hw1'), await repo('hw2')];
      const unrelated = await prisma.gitRepo.create({
        data: {
          provider: 'GITHUB',
          provider_id: `gr-${randomUUID()}`,
          name: `unrelated-${randomUUID().slice(0, 6)}`,
          classroom_id: X.classroomId,
          repository_id: repository.id,
          team_id: team.id,
        },
        select: { id: true, name: true },
      });
      return { team, repos, unrelated };
    };
    const storedNames = (ids: string[]) =>
      prisma.gitRepo
        .findMany({ where: { id: { in: ids } }, select: { name: true } })
        .then(rows => rows.map(r => r.name).sort());

    it('a delete on the provider records how many repositories it deleted and, by reason, left', async () => {
      const { team } = await linkedTeam('Gone');
      const rows = await prisma.gitRepo.findMany({
        where: { team_id: team.id },
        select: { provider_id: true },
        orderBy: { name: 'asc' },
      });
      const login = `ta-${suite}`;
      // One deletable, one already waiting to be deleted, one not found.
      provider.reposById.set(rows[0].provider_id, {
        name: 'a',
        namespace: login,
        pendingDeletion: false,
      });
      provider.reposById.set(rows[1].provider_id, {
        name: 'b',
        namespace: login,
        pendingDeletion: true,
      });

      try {
        const deleted = await newRows(X, () =>
          teamAdmin.deleteTeam({
            classroomId: X.classroomId,
            slugOrId: team.id,
            deleteOnProvider: true,
            actor: webActor(X, 'web:teams.delete'),
          })
        );
        expect(deleted.rows.map(r => r.data)).toEqual([
          {
            tool: 'web:teams.delete',
            team_id: team.id,
            slug: team.slug,
            removed_from_provider: true,
            repos_deleted: 3,
            deleted_repo_names: expect.any(Array),
            provider_repos_deleted: 1,
            provider_repos_left: { pending_deletion: 1, not_found: 1 },
          },
        ]);
        expect(deleted.value).toMatchObject({
          providerReposDeleted: 1,
          providerReposLeft: { pending_deletion: 1, not_found: 1 },
        });
      } finally {
        provider.reposById.clear();
      }
    });

    it('a delete that stops part way records what it did on the provider, and keeps the rows', async () => {
      const { team } = await linkedTeam('Half');
      const rows = await prisma.gitRepo.findMany({
        where: { team_id: team.id },
        select: { id: true, provider_id: true },
      });
      rows.forEach((row, i) =>
        provider.reposById.set(row.provider_id, {
          name: `r${i}`,
          namespace: `ta-${suite}`,
          pendingDeletion: false,
        })
      );
      provider.refuseDelete.add('r1');

      try {
        const before = (await rowsIn(X.classroomId)).length;
        await expect(
          quietly(() =>
            teamAdmin.deleteTeam({
              classroomId: X.classroomId,
              slugOrId: team.id,
              deleteOnProvider: true,
              actor: webActor(X, 'web:teams.delete'),
            })
          )
        ).rejects.toThrow('Forbidden');
        const written = (await rowsIn(X.classroomId)).slice(before);

        expect(written).toHaveLength(1);
        expect(written[0]).toMatchObject({
          resource_type: 'TEAMS',
          resource_id: team.id,
          action: 'DELETE',
          data: {
            tool: 'web:teams.delete',
            team_id: team.id,
            slug: team.slug,
            partial: true,
            step_failed: 'provider_repo_delete',
            removed_from_provider: true,
            provider_repos_left: {},
          },
        });
        const data = written[0].data as {
          provider_repos_deleted: number;
          provider_repos_not_reached: number;
        };
        // The refused repo and any after it were not reached.
        expect(data.provider_repos_not_reached).toBeGreaterThanOrEqual(1);
        expect(data.provider_repos_deleted + data.provider_repos_not_reached).toBe(3);
        expect(written[0].data).not.toHaveProperty('repos_deleted');
        // The local rows stay, so the delete can be run again.
        expect(await prisma.team.count({ where: { id: team.id } })).toBe(1);
        expect(await prisma.gitRepo.count({ where: { team_id: team.id } })).toBe(3);
      } finally {
        provider.reposById.clear();
        provider.refuseDelete.clear();
      }
    });

    it('counts the repositories it renamed; the same name again writes no row', async () => {
      const { team, repos, unrelated } = await linkedTeam('Linked');
      const renamed = await newRows(X, () =>
        teamAdmin.renameTeam({
          classroomId: X.classroomId,
          slugOrId: team.id,
          newName: `Linked Two ${suite}`,
          actor: webActor(X, 'web:teams.rename'),
        })
      );
      const newSlug = renamed.value.newSlug;
      expect(renamed.value.renamedRepos.sort()).toEqual([`hw1-${newSlug}`, `hw2-${newSlug}`]);
      expect(await storedNames(repos.map(r => r.id))).toEqual([`hw1-${newSlug}`, `hw2-${newSlug}`]);
      expect(await storedNames([unrelated.id])).toEqual([unrelated.name]);
      expect(renamed.rows.map(r => r.data)).toEqual([
        {
          tool: 'web:teams.rename',
          team_id: team.id,
          new_slug: newSlug,
          previous_slug: team.slug,
          renamed_repos: 2,
          failed_repos: [],
        },
      ]);

      // The same name: nothing is asked of Github or changed, and no row is
      // written.
      const same = await newRows(X, () =>
        teamAdmin.renameTeam({
          classroomId: X.classroomId,
          slugOrId: team.id,
          newName: `Linked Two ${suite}`,
          actor: webActor(X, 'web:teams.rename'),
        })
      );
      expect(same.value).toMatchObject({ unchanged: true, renamedRepos: [], newSlug });
      expect(same.value.audit).toEqual({ written: 0, missed: 0 });
      expect(same.rows).toEqual([]);
      expect(await storedNames(repos.map(r => r.id))).toEqual([`hw1-${newSlug}`, `hw2-${newSlug}`]);
    });

    it('decides from the stored row its write replaced, when another save lands meanwhile', async () => {
      const { team } = await createTeam(X, 'Overlap', null);
      const other = `Overlap Other ${suite}`;
      const landOther = async () => {
        await prisma.team.update({
          where: { id: team.id },
          data: { name: other, slug: provider.slugOf(other) },
        });
      };

      // Asked for a third name; another rename stored a new one meanwhile,
      // which this write replaces: recorded, from that stored slug.
      const third = `Overlap Third ${suite}`;
      provider.duringUpdateTeam = landOther;
      let back;
      try {
        back = await newRows(X, () =>
          teamAdmin.renameTeam({
            classroomId: X.classroomId,
            slugOrId: team.id,
            newName: third,
            actor: webActor(X, 'web:teams.rename'),
          })
        );
      } finally {
        provider.duringUpdateTeam = null;
      }
      expect((await prisma.team.findUniqueOrThrow({ where: { id: team.id } })).slug).toBe(
        provider.slugOf(third)
      );
      expect(back.rows.map(r => r.data)).toEqual([
        {
          tool: 'web:teams.rename',
          team_id: team.id,
          new_slug: provider.slugOf(third),
          previous_slug: provider.slugOf(other),
          renamed_repos: 0,
          failed_repos: [],
        },
      ]);

      // Asked for a name another save already stored meanwhile: this write
      // changes nothing stored, and writes no row.
      provider.duringUpdateTeam = landOther;
      let already;
      try {
        already = await newRows(X, () =>
          teamAdmin.renameTeam({
            classroomId: X.classroomId,
            slugOrId: team.id,
            newName: other,
            actor: webActor(X, 'web:teams.rename'),
          })
        );
      } finally {
        provider.duringUpdateTeam = null;
      }
      expect(already.value.newSlug).toBe(provider.slugOf(other));
      expect(already.rows).toEqual([]);
    });
  });

  describe('tags, rename, delete', () => {
    it('records the links it wrote, a tag removal, a rename and a delete', async () => {
      const { team } = await createTeam(X, 'Tagged', null);
      const extra = await prisma.tag.create({
        data: { classroom_id: X.classroomId, name: `Extra ${suite}` },
        select: { id: true },
      });

      const added = await newRows(X, () =>
        teamAdmin.addTeamTags({
          classroomId: X.classroomId,
          slugOrId: team.slug,
          tagIds: [X.tagId, extra.id, Y.tagId],
          actor: webActor(X, 'web:teams.add_tags'),
        })
      );
      expect(added.rows.map(r => [r.resource_id, r.data])).toEqual([
        [
          team.id,
          {
            tool: 'web:teams.add_tags',
            team_id: team.id,
            added: [X.tagId, extra.id],
            failed: [Y.tagId],
            attached: [extra.id],
          },
        ],
      ]);
      const again = await newRows(X, () =>
        teamAdmin.addTeamTags({
          classroomId: X.classroomId,
          slugOrId: team.slug,
          tagIds: [extra.id],
          actor: webActor(X, 'web:teams.add_tags'),
        })
      );
      expect(again.rows).toEqual([]);

      const link = await prisma.teamTag.findFirstOrThrow({
        where: { team_id: team.id, tag_id: extra.id },
      });
      const unlinked = await newRows(X, () =>
        teamAdmin.removeTeamTag({
          classroomId: X.classroomId,
          teamTagId: link.id,
          actor: mcpActor(X, 'team_tag_remove'),
        })
      );
      expect(unlinked.rows.map(r => r.data)).toEqual([
        {
          ...MCP_KEYS,
          tool: 'team_tag_remove',
          team_id: team.id,
          tag_id: extra.id,
          team_tag_id: link.id,
        },
      ]);

      const renamed = await newRows(X, () =>
        teamAdmin.renameTeam({
          classroomId: X.classroomId,
          slugOrId: team.slug,
          newName: `Renamed ${suite}`,
          actor: webActor(X, 'web:teams.rename'),
        })
      );
      expect(renamed.rows.map(r => r.data)).toEqual([
        {
          tool: 'web:teams.rename',
          team_id: team.id,
          new_slug: renamed.value.newSlug,
          previous_slug: team.slug,
          renamed_repos: 0,
          failed_repos: [],
        },
      ]);
      const same = await newRows(X, () =>
        teamAdmin.renameTeam({
          classroomId: X.classroomId,
          slugOrId: renamed.value.newSlug,
          newName: `Renamed ${suite}`,
          actor: webActor(X, 'web:teams.rename'),
        })
      );
      expect(same.rows).toEqual([]);

      const deleted = await newRows(X, () =>
        teamAdmin.deleteTeam({
          classroomId: X.classroomId,
          slugOrId: team.id,
          actor: webActor(X, 'web:teams.delete'),
        })
      );
      expect(deleted.rows).toEqual([
        {
          user_id: X.owner.id,
          classroom_id: X.classroomId,
          role: 'OWNER',
          resource_type: 'TEAMS',
          resource_id: team.id,
          action: 'DELETE',
          data: {
            tool: 'web:teams.delete',
            team_id: team.id,
            slug: renamed.value.newSlug,
            removed_from_provider: false,
            repos_deleted: 0,
            deleted_repo_names: [],
          },
        },
      ]);
    });
  });

  describe('self-formed teams (the student team page)', () => {
    const studentActor = (f: Fixture, person: Person, tool: string): AuditActor => ({
      userId: person.id,
      role: 'STUDENT',
      tool,
      impersonatedBy: null,
    });

    it('marks the create row when the team took the class-specific name', async () => {
      const created = await newRows(X, () =>
        teamService.createWithMembershipAndTag(
          {
            name: `Specific ${suite}`,
            slug: `specific-${suite}`,
            classroomId: X.classroomId,
            providerId: 1e9 + Math.floor(Math.random() * 1e8),
            userId: X.student.id,
            tagId: X.tagId,
            classSpecificName: true,
          },
          studentActor(X, X.student, 'web:team_formation.create')
        )
      );
      expect(created.rows.map(r => r.data)).toEqual([
        expect.objectContaining({
          tool: 'web:team_formation.create',
          class_specific_name: true,
        }),
      ]);
    });

    it('records the create, a join and a leave as the student; a repeat records nothing', async () => {
      const created = await newRows(X, () =>
        teamService.createWithMembershipAndTag(
          {
            name: `Self ${suite}`,
            slug: `self-${suite}`,
            classroomId: X.classroomId,
            providerId: 42,
            userId: X.student.id,
            tagId: X.tagId,
          },
          studentActor(X, X.student, 'web:team_formation.create')
        )
      );
      const team = created.value.team;
      expect(created.rows).toEqual([
        {
          user_id: X.student.id,
          classroom_id: X.classroomId,
          role: 'STUDENT',
          resource_type: 'TEAMS',
          resource_id: team.id,
          action: 'CREATE',
          data: {
            tool: 'web:team_formation.create',
            team_id: team.id,
            slug: `self-${suite}`,
            is_visible: true,
            tags_added: 1,
            tags_failed: 0,
            user_id: X.student.id,
          },
        },
      ]);

      const joined = await newRows(X, () =>
        teamMembership.addMemberToTeam(
          team,
          X.other.id,
          studentActor(X, X.other, 'web:team_formation.join')
        )
      );
      expect(joined.value.added).toBe(true);
      expect(joined.rows.map(r => [r.user_id, r.role, r.data])).toEqual([
        [
          X.other.id,
          'STUDENT',
          {
            tool: 'web:team_formation.join',
            team_id: team.id,
            slug: team.slug,
            user_id: X.other.id,
            added: true,
          },
        ],
      ]);
      const rejoin = await newRows(X, () =>
        teamMembership.addMemberToTeam(
          team,
          X.other.id,
          studentActor(X, X.other, 'web:team_formation.join')
        )
      );
      expect(rejoin.value).toEqual({ added: false, audit: { written: 0, missed: 0 } });
      expect(rejoin.rows).toEqual([]);

      const left = await newRows(X, () =>
        teamMembership.removeMemberFromTeam(
          team,
          X.other.id,
          studentActor(X, X.other, 'web:team_formation.leave')
        )
      );
      expect(left.rows.map(r => r.data)).toEqual([
        {
          tool: 'web:team_formation.leave',
          team_id: team.id,
          slug: team.slug,
          user_id: X.other.id,
          removed: true,
        },
      ]);
      const again = await newRows(X, () =>
        teamMembership.removeMemberFromTeam(
          team,
          X.other.id,
          studentActor(X, X.other, 'web:team_formation.leave')
        )
      );
      expect(again.value.count).toBe(0);
      expect(again.rows).toEqual([]);
    });

    it('a join and a leave that left Github alone carry provider_skipped', async () => {
      const team = await prisma.team.create({
        data: {
          classroom_id: X.classroomId,
          name: `Unlinked self ${suite}`,
          slug: `unlinked-self-${suite}`,
        },
      });
      const joined = await newRows(X, () =>
        teamMembership.addMemberToTeam(
          team,
          X.other.id,
          studentActor(X, X.other, 'web:team_formation.join'),
          'not_own'
        )
      );
      expect(joined.rows.map(r => r.data)).toEqual([
        {
          tool: 'web:team_formation.join',
          team_id: team.id,
          slug: team.slug,
          user_id: X.other.id,
          added: true,
          provider_skipped: 'not_own',
        },
      ]);
      const left = await newRows(X, () =>
        teamMembership.removeMemberFromTeam(
          team,
          X.other.id,
          studentActor(X, X.other, 'web:team_formation.leave'),
          'gone'
        )
      );
      expect(left.rows.map(r => r.data)).toEqual([
        {
          tool: 'web:team_formation.leave',
          team_id: team.id,
          slug: team.slug,
          user_id: X.other.id,
          removed: true,
          provider_skipped: 'gone',
        },
      ]);

      // The check for its Github team failed: Github was not touched either.
      const rejoined = await newRows(X, () =>
        teamMembership.addMemberToTeam(
          team,
          X.other.id,
          studentActor(X, X.other, 'web:team_formation.join'),
          'unreachable'
        )
      );
      expect(rejoined.rows.map(r => r.data)).toEqual([
        expect.objectContaining({ added: true, provider_skipped: 'unreachable' }),
      ]);
    });
  });

  describe('names and Github team ids', () => {
    it('refuses a team name the classroom has, ignoring case, on a create and a rename', async () => {
      // A row whose slug is not its name's (renamed in Classmoji only, say):
      // only the name check finds it.
      await prisma.team.create({
        data: {
          classroom_id: X.classroomId,
          name: `Odd Name ${suite}`,
          slug: `odd-slug-${suite}`,
        },
      });
      const second = await createTeam(X, 'Odd second', null);
      const githubBefore = provider.teams.size;
      const { rows } = await newRows(X, async () => {
        await expect(
          teamAdmin.createTeam({
            classroomId: X.classroomId,
            name: `odd NAME ${suite.toUpperCase()}`,
            tagIds: [X.tagId],
            actor: webActor(X, 'web:teams.create'),
          })
        ).rejects.toMatchObject({
          code: 'name_collision',
          message: '[team] A team with that name already exists in this classroom.',
        });
        await expect(
          teamAdmin.renameTeam({
            classroomId: X.classroomId,
            slugOrId: second.team.id,
            newName: `ODD name ${suite}`,
            actor: webActor(X, 'web:teams.rename'),
          })
        ).rejects.toMatchObject({ code: 'name_collision' });
      });
      // Neither refusal reached Github or wrote a row.
      expect(provider.teams.size).toBe(githubBefore);
      expect(rows).toEqual([]);
      // A wildcard in the name matches only itself.
      await prisma.team.create({
        data: {
          classroom_id: X.classroomId,
          name: `Fifty% ${suite}`,
          slug: `fifty-pct-${suite}`,
        },
      });
      await expect(createTeam(X, 'Fifty_', null)).resolves.toMatchObject({
        team: { name: `Fifty_ ${suite}` },
      });
    });

    it('finds a Github team id on a row with no stored provider, never on a Gitlab one', async () => {
      const id = String(2e9 + Math.floor(Math.random() * 1e8));
      const holders = () =>
        prisma.team.findMany({ where: teamAdmin.holdsGithubTeamId(id), select: { id: true } });
      expect(await holders()).toEqual([]);
      const gitlab = await prisma.team.create({
        data: {
          classroom_id: X.classroomId,
          name: `Gitlab id ${suite}`,
          slug: `gitlab-id-${suite}`,
          provider: 'GITLAB',
          provider_id: id,
        },
      });
      expect(await holders()).toEqual([]);
      const bare = await prisma.team.create({
        data: {
          classroom_id: Y.classroomId,
          name: `Bare id ${suite}`,
          slug: `bare-id-${suite}`,
          provider_id: id,
        },
      });
      expect(await holders()).toEqual([{ id: bare.id }]);
      await prisma.team.deleteMany({ where: { id: { in: [gitlab.id, bare.id] } } });
    });

    it('never takes a Github team whose id a row of the classroom holds with no provider', async () => {
      // The Github team on the name is already this classroom's, by an id
      // stored with no provider: a duplicate, never the class-specific name.
      const name = `Held bare ${suite}`;
      const githubTeam = { id: 3e9 + serial++, name, slug: provider.slugOf(name) };
      provider.teams.set(githubTeam.slug, githubTeam);
      await prisma.team.create({
        data: {
          classroom_id: X.classroomId,
          name: `Held bare row ${suite}`,
          slug: `held-bare-row-${suite}`,
          provider_id: String(githubTeam.id),
        },
      });
      const githubBefore = provider.teams.size;
      await expect(
        teamAdmin.createTeam({
          classroomId: X.classroomId,
          name,
          tagIds: [X.tagId],
          actor: null,
        })
      ).rejects.toMatchObject({ code: 'name_collision' });
      expect(provider.teams.size).toBe(githubBefore);
    });

    it("the link script's system row is one the database takes", async () => {
      const team = await prisma.team.create({
        data: {
          classroom_id: X.classroomId,
          name: `Script linked ${suite}`,
          slug: `script-linked-${suite}`,
          provider: 'GITHUB',
          provider_id: String(4e9 + serial++),
        },
      });
      const { value, rows } = await newRows(X, () =>
        audit.recordSystem({
          classroomId: X.classroomId,
          action: 'UPDATE',
          resourceType: 'TEAMS',
          resourceId: team.id,
          source: 'script:link-github-teams',
          data: {
            team_id: team.id,
            provider_id: team.provider_id,
            linked: true,
            provider_set: true,
          },
        })
      );
      expect(value).toMatchObject({ written: true });
      expect(rows).toEqual([
        {
          user_id: null,
          classroom_id: X.classroomId,
          role: null,
          resource_type: 'TEAMS',
          resource_id: team.id,
          action: 'UPDATE',
          data: {
            actor: 'system',
            tool: 'script:link-github-teams',
            team_id: team.id,
            provider_id: team.provider_id,
            linked: true,
            provider_set: true,
          },
        },
      ]);
    });
  });

  describe('every recording function: no row for actor: null; a change that stands when its row cannot be written', () => {
    interface Case {
      name: string;
      prepare: () => Promise<{
        act: (actor: AuditActor | null) => Promise<{ audit: { written: number; missed: number } }>;
        stood: () => Promise<boolean>;
      }>;
    }
    const fresh = async () => (await createTeam(X, `Case ${randomUUID().slice(0, 6)}`, null)).team;
    const member = (teamId: string, userId: string) =>
      prisma.teamMembership.count({ where: { team_id: teamId, user_id: userId } });
    const CASES: Case[] = [
      {
        name: 'teamAdmin.createTeam',
        prepare: async () => {
          const name = `Made ${randomUUID().slice(0, 6)}`;
          return {
            act: actor => createTeam(X, name, actor),
            stood: async () =>
              (await prisma.team.count({ where: { name: `${name} ${suite}` } })) === 1,
          };
        },
      },
      {
        name: 'teamAdmin.deleteTeam',
        prepare: async () => {
          const team = await fresh();
          return {
            act: actor =>
              teamAdmin.deleteTeam({ classroomId: X.classroomId, slugOrId: team.id, actor }),
            stood: async () => (await prisma.team.findUnique({ where: { id: team.id } })) === null,
          };
        },
      },
      {
        name: 'teamAdmin.renameTeam',
        prepare: async () => {
          const team = await fresh();
          const newName = `Renamed ${randomUUID().slice(0, 6)} ${suite}`;
          return {
            act: actor =>
              teamAdmin.renameTeam({
                classroomId: X.classroomId,
                slugOrId: team.id,
                newName,
                actor,
              }),
            stood: async () =>
              (await prisma.team.findUniqueOrThrow({ where: { id: team.id } })).name === newName,
          };
        },
      },
      {
        name: 'teamAdmin.addTeamMembers',
        prepare: async () => {
          const team = await fresh();
          return {
            act: actor =>
              teamAdmin.addTeamMembers({
                classroomId: X.classroomId,
                slugOrId: team.id,
                logins: [X.student.login],
                actor,
              }),
            stood: async () => (await member(team.id, X.student.id)) === 1,
          };
        },
      },
      {
        name: 'teamAdmin.removeTeamMember',
        prepare: async () => {
          const team = await fresh();
          await prisma.teamMembership.create({ data: { team_id: team.id, user_id: X.student.id } });
          return {
            act: actor =>
              teamAdmin.removeTeamMember({
                classroomId: X.classroomId,
                slugOrId: team.id,
                login: X.student.login,
                actor,
              }),
            stood: async () => (await member(team.id, X.student.id)) === 0,
          };
        },
      },
      {
        name: 'teamAdmin.addTeamTags',
        prepare: async () => {
          const team = await fresh();
          const tag = await prisma.tag.create({
            data: { classroom_id: X.classroomId, name: `Tag ${randomUUID().slice(0, 6)}` },
          });
          return {
            act: actor =>
              teamAdmin.addTeamTags({
                classroomId: X.classroomId,
                slugOrId: team.id,
                tagIds: [tag.id],
                actor,
              }),
            stood: async () =>
              (await prisma.teamTag.count({ where: { team_id: team.id, tag_id: tag.id } })) === 1,
          };
        },
      },
      {
        name: 'teamAdmin.removeTeamTag',
        prepare: async () => {
          const team = await fresh();
          const tag = await prisma.tag.create({
            data: { classroom_id: X.classroomId, name: `Tag ${randomUUID().slice(0, 6)}` },
          });
          const link = await prisma.teamTag.create({ data: { team_id: team.id, tag_id: tag.id } });
          return {
            act: actor =>
              teamAdmin.removeTeamTag({ classroomId: X.classroomId, teamTagId: link.id, actor }),
            stood: async () =>
              (await prisma.teamTag.findUnique({ where: { id: link.id } })) === null,
          };
        },
      },
      {
        name: 'team.createWithMembershipAndTag',
        prepare: async () => {
          const slug = `self-${randomUUID().slice(0, 6)}-${suite}`;
          return {
            act: actor =>
              teamService.createWithMembershipAndTag(
                {
                  name: slug,
                  slug,
                  classroomId: X.classroomId,
                  providerId: Math.floor(Math.random() * 1e9),
                  userId: X.student.id,
                  tagId: X.tagId,
                },
                actor
              ),
            stood: async () => (await prisma.team.count({ where: { slug } })) === 1,
          };
        },
      },
      {
        name: 'teamMembership.addMemberToTeam',
        prepare: async () => {
          const team = await prisma.team.findUniqueOrThrow({ where: { id: (await fresh()).id } });
          return {
            act: actor => teamMembership.addMemberToTeam(team, X.other.id, actor),
            stood: async () => (await member(team.id, X.other.id)) === 1,
          };
        },
      },
      {
        name: 'teamMembership.removeMemberFromTeam',
        prepare: async () => {
          const team = await prisma.team.findUniqueOrThrow({ where: { id: (await fresh()).id } });
          await prisma.teamMembership.create({ data: { team_id: team.id, user_id: X.other.id } });
          return {
            act: actor => teamMembership.removeMemberFromTeam(team, X.other.id, actor),
            stood: async () => (await member(team.id, X.other.id)) === 0,
          };
        },
      },
    ];

    it.each(CASES.map(c => [c.name, c] as const))('%s', async (_name, c) => {
      const nulled = await c.prepare();
      const quiet = await newRows(X, () => nulled.act(null));
      expect(quiet.value.audit).toEqual({ written: 0, missed: 0 });
      expect(quiet.rows).toEqual([]);
      expect(await nulled.stood()).toBe(true);

      const lost = await c.prepare();
      const value = await quietly(() => lost.act(ghost('web:teams.case')));
      expect(value.audit).toEqual({ written: 0, missed: 1 });
      expect(await lost.stood()).toBe(true);
    });
  });
  describe('two classrooms on one Github organization', () => {
    const slugOf = provider.slugOf;
    const githubTeam = (slug: string) => provider.teams.get(slug);
    const ySlug = () => `teamaudit-y-${suite}`;
    const providerIdOf = async (id: string) =>
      (await prisma.team.findUniqueOrThrow({ where: { id }, select: { provider_id: true } }))
        .provider_id;

    it('the second class gets its own Github team under the class-specific name', async () => {
      const x = await createTeam(X, 'Shared', webActor(X, 'web:teams.create'));
      const { value: y, rows } = await newRows(Y, () =>
        createTeam(Y, 'Shared', webActor(Y, 'web:teams.create'))
      );

      expect(x.team.slug).toBe(slugOf(`Shared ${suite}`));
      expect(y.team.slug).toBe(slugOf(`Shared ${suite} ${ySlug()}`));
      expect(y.team.name).toBe(`Shared ${suite}`);
      const xId = await providerIdOf(x.team.id);
      const yId = await providerIdOf(y.team.id);
      expect(yId).not.toBe(xId);
      expect(String(githubTeam(x.team.slug)?.id)).toBe(xId);
      expect(String(githubTeam(y.team.slug)?.id)).toBe(yId);
      expect(rows.map(r => r.data)).toEqual([
        expect.objectContaining({ slug: y.team.slug, class_specific_name: true }),
      ]);

      // Asking again makes nothing: the name is this class's own.
      const before = provider.teams.size;
      await expect(createTeam(Y, 'Shared', webActor(Y, 'web:teams.create'))).rejects.toMatchObject({
        code: 'name_collision',
      });
      expect(provider.teams.size).toBe(before);

      // Deleting Y's team removes Y's Github team only.
      const deleted = await teamAdmin.deleteTeam({
        classroomId: Y.classroomId,
        slugOrId: y.team.id,
        deleteOnProvider: true,
        actor: webActor(Y, 'web:teams.delete'),
      });
      expect(deleted.providerTeamLeft).toBe(false);
      expect(githubTeam(y.team.slug)).toBeUndefined();
      expect(String(githubTeam(x.team.slug)?.id)).toBe(xId);
    });

    it('a rename onto a name another class holds takes the class-specific name', async () => {
      const x = await createTeam(X, 'Taken', webActor(X, 'web:teams.create'));
      const y = await createTeam(Y, 'Free', webActor(Y, 'web:teams.create'));
      const { value, rows } = await newRows(Y, () =>
        teamAdmin.renameTeam({
          classroomId: Y.classroomId,
          slugOrId: y.team.id,
          newName: `Taken ${suite}`,
          actor: webActor(Y, 'web:teams.rename'),
        })
      );
      expect(value.newSlug).toBe(slugOf(`Taken ${suite} ${ySlug()}`));
      expect(value.newName).toBe(`Taken ${suite}`);
      expect(rows.map(r => r.data)).toEqual([
        expect.objectContaining({ class_specific_name: true }),
      ]);
      const xTeam = githubTeam(x.team.slug);
      expect(String(xTeam?.id)).toBe(await providerIdOf(x.team.id));
      expect(xTeam?.name).toBe(`Taken ${suite}`);
    });

    it('a name whose class-specific form is too long is refused, and nothing is made', async () => {
      const name = `L${suite}`.padEnd(90, 'x');
      await teamAdmin.createTeam({
        classroomId: X.classroomId,
        name,
        tagIds: [X.tagId],
        actor: null,
      });
      const before = provider.teams.size;
      await expect(
        teamAdmin.createTeam({ classroomId: Y.classroomId, name, tagIds: [Y.tagId], actor: null })
      ).rejects.toMatchObject({
        code: 'name_collision',
        message: expect.stringMatching(/longer than/),
      });
      expect(provider.teams.size).toBe(before);
    });

    it("a row with no stored Github id on another class's slug: Github is skipped, never touched", async () => {
      const x = await createTeam(X, 'Legacy', webActor(X, 'web:teams.create'));
      // A row from before team ids were stored, whose slug names X's team.
      const legacy = await prisma.team.create({
        data: {
          classroom_id: Y.classroomId,
          name: x.team.name,
          slug: x.team.slug,
          provider: 'GITHUB',
          provider_id: null,
        },
      });

      const added = await newRows(Y, () =>
        teamAdmin.addTeamMembers({
          classroomId: Y.classroomId,
          slugOrId: legacy.id,
          logins: [Y.student.login],
          actor: webActor(Y, 'web:teams.members.add'),
        })
      );
      expect(added.value).toMatchObject({
        succeeded: [{ login: Y.student.login }],
        providerSkipped: 'not_own',
      });
      expect(added.rows.map(r => r.data)).toEqual([
        expect.objectContaining({ provider_skipped: 'not_own' }),
      ]);
      expect(
        await prisma.teamMembership.count({
          where: { team_id: legacy.id, user_id: Y.student.id },
        })
      ).toBe(1);

      const renamed = await teamAdmin.renameTeam({
        classroomId: Y.classroomId,
        slugOrId: legacy.id,
        newName: `Legacy renamed ${suite}`,
        actor: webActor(Y, 'web:teams.rename'),
      });
      expect(renamed).toMatchObject({
        newSlug: x.team.slug,
        providerSkipped: 'not_own',
      });
      expect(githubTeam(x.team.slug)?.name).toBe(x.team.name);

      const { value, rows } = await newRows(Y, () =>
        teamAdmin.deleteTeam({
          classroomId: Y.classroomId,
          slugOrId: legacy.id,
          deleteOnProvider: true,
          actor: webActor(Y, 'web:teams.delete'),
        })
      );
      expect(value.providerTeamLeft).toBe(true);
      expect(rows.map(r => r.data)).toEqual([
        expect.objectContaining({ provider_team_left: true, removed_from_provider: false }),
      ]);
      expect(String(githubTeam(x.team.slug)?.id)).toBe(await providerIdOf(x.team.id));
      expect(await prisma.team.count({ where: { id: x.team.id } })).toBe(1);
    });
  });
});
