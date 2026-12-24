/**
 * Teams in a classroom whose students need no git account, against a REAL Postgres: create,
 * rename, delete and member add/remove write the Team rows only, never ask
 * for a git provider (the mock throws and counts), and write the same TEAMS
 * audit rows as in a git classroom. Members are named by user id. Classroom X
 * cannot reach Y's team or add Y's student; a slug is unique per classroom
 * only.
 *
 * SAFETY: fixtures are namespaced with a fresh uuid and torn down in afterAll
 * (deleting each classroom's own organization cascades it). Skipped unless
 * DATABASE_URL names a LOCAL, non-shared database, like the other integration
 * tests here. The git classroom path is covered by teamAudit.integration.
 */

import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { randomUUID } from 'node:crypto';

import getPrisma from '@classmoji/database';
import type { AuditActor } from '../audit.service.ts';

const git = vi.hoisted(() => ({ calls: 0 }));
vi.mock('../../git/index.ts', async importOriginal => ({
  ...(await importOriginal<typeof import('../../git/index.ts')>()),
  getGitProvider: () => {
    git.calls += 1;
    throw new Error('no provider call is expected here');
  },
}));

const teamAdmin = await import('../teamAdmin.service.ts');

describe('localTeamSlug', () => {
  it('folds what is not a letter, digit, _ or - into one hyphen', () => {
    expect(teamAdmin.localTeamSlug('  Red Team  ')).toBe('red-team');
    expect(teamAdmin.localTeamSlug('a/b?c#d')).toBe('a-b-c-d');
    expect(teamAdmin.localTeamSlug('--Équipe  1!--')).toBe('équipe-1');
    expect(teamAdmin.localTeamSlug('?!/')).toBe('');
  });
});

const DATABASE_URL = process.env.DATABASE_URL ?? '';
const isLocal = /@(localhost|127\.0\.0\.1)[:/]/.test(DATABASE_URL);
const isSharedDevDb = /\/classmoji(\?|$)/.test(DATABASE_URL);
const RUN = Boolean(DATABASE_URL) && isLocal && !isSharedDevDb;

describe.skipIf(!RUN)('Classmoji-only teams (integration)', () => {
  const suite = randomUUID().slice(0, 8);
  const prisma = getPrisma();
  const orgIds: string[] = [];
  const userIds: string[] = [];
  let serial = 0;

  interface Fixture {
    classroomId: string;
    ownerId: string;
    studentId: string;
    otherId: string;
    tagId: string;
  }
  let X: Fixture;
  let Y: Fixture;

  /** An email-only account: no git identity at all. */
  const makeUser = async (label: string) => {
    const user = await prisma.user.create({
      data: {
        email: `localteam-${label}-${++serial}-${suite}@example.test`,
        name: label,
      },
      select: { id: true },
    });
    userIds.push(user.id);
    return user.id;
  };

  const makeClassroom = async (label: string): Promise<Fixture> => {
    const slug = `localteam-${label}-${suite}`;
    const classroomId = randomUUID();
    const org = await prisma.gitOrganization.create({
      data: {
        provider: 'GITHUB',
        provider_id: `localteam:${classroomId}`,
        login: `localteam-${label}-${suite}`,
      },
    });
    orgIds.push(org.id);
    await prisma.classroom.create({
      data: {
        id: classroomId,
        slug,
        git_org_id: org.id,
        students_use_git: false,
        name: `Local team ${label} ${suite}`,
        content_namespace: slug,
        content_repo: `content-${slug}`,
      },
    });
    const ownerId = await makeUser(`owner-${label}`);
    const studentId = await makeUser(`student-${label}`);
    const otherId = await makeUser(`other-${label}`);
    await prisma.classroomMembership.createMany({
      data: [
        {
          classroom_id: classroomId,
          user_id: ownerId,
          role: 'OWNER',
          has_accepted_invite: true,
        },
        {
          classroom_id: classroomId,
          user_id: studentId,
          role: 'STUDENT',
          has_accepted_invite: true,
        },
        {
          classroom_id: classroomId,
          user_id: otherId,
          role: 'STUDENT',
          has_accepted_invite: true,
        },
      ],
    });
    const tag = await prisma.tag.create({
      data: { classroom_id: classroomId, name: `Projects ${suite}` },
      select: { id: true },
    });
    return { classroomId, ownerId, studentId, otherId, tagId: tag.id };
  };

  const rowsIn = (classroomId: string) =>
    prisma.auditLog.findMany({
      where: { classroom_id: classroomId },
      orderBy: { timestamp: 'asc' },
      select: {
        user_id: true,
        classroom_id: true,
        role: true,
        resource_type: true,
        resource_id: true,
        action: true,
        data: true,
      },
    });
  const newRows = async <T>(f: Fixture, fn: () => Promise<T>) => {
    const before = (await rowsIn(f.classroomId)).length;
    const value = await fn();
    return { value, rows: (await rowsIn(f.classroomId)).slice(before) };
  };
  const actor = (f: Fixture, tool: string): AuditActor => ({
    userId: f.ownerId,
    role: 'OWNER',
    tool,
    impersonatedBy: null,
  });
  const row = (f: Fixture, teamId: string, action: string, data: Record<string, unknown>) => ({
    user_id: f.ownerId,
    classroom_id: f.classroomId,
    role: 'OWNER',
    resource_type: 'TEAMS',
    resource_id: teamId,
    action,
    data,
  });
  const create = (f: Fixture, name: string) =>
    teamAdmin.createTeam({
      classroomId: f.classroomId,
      name,
      tagIds: [f.tagId],
      actor: null,
    });

  beforeAll(async () => {
    X = await makeClassroom('x');
    Y = await makeClassroom('y');
    git.calls = 0;
  });

  afterAll(async () => {
    expect(git.calls).toBe(0);
    await prisma.classroom.deleteMany({ where: { git_org_id: { in: orgIds } } }).catch(() => {});
    await prisma.gitOrganization.deleteMany({ where: { id: { in: orgIds } } }).catch(() => {});
    await prisma.user.deleteMany({ where: { id: { in: userIds } } }).catch(() => {});
  });

  it('creates the row only, with a local slug, and records TEAMS / CREATE', async () => {
    const { value, rows } = await newRows(X, () =>
      teamAdmin.createTeam({
        classroomId: X.classroomId,
        name: 'Red / Team',
        tagIds: [X.tagId, Y.tagId],
        actor: actor(X, 'web:teams.create'),
      })
    );
    expect(value.team).toMatchObject({
      name: 'Red / Team',
      slug: 'red-team',
      isVisible: false,
    });
    expect(value.tagsFailed).toEqual([{ tagId: Y.tagId, error: 'invalid' }]);
    const stored = await prisma.team.findUniqueOrThrow({
      where: { id: value.team.id },
    });
    expect(stored).toMatchObject({
      provider: null,
      provider_id: null,
      classroom_id: X.classroomId,
    });
    expect(rows).toEqual([
      row(X, value.team.id, 'CREATE', {
        tool: 'web:teams.create',
        team_id: value.team.id,
        slug: 'red-team',
        is_visible: false,
        tags_added: 1,
        tags_failed: 1,
      }),
    ]);
    expect(git.calls).toBe(0);
  });

  it('refuses a taken slug, a reserved one and a name with no slug; Y may reuse X’s', async () => {
    await create(X, 'Blue');
    await expect(create(X, 'blue')).rejects.toMatchObject({
      code: 'name_collision',
    });
    await expect(create(X, 'Section students')).rejects.toMatchObject({
      code: 'reserved_name',
    });
    await expect(create(X, '?!')).rejects.toMatchObject({
      code: 'invalid_name',
    });
    await expect(
      teamAdmin.createTeam({
        classroomId: X.classroomId,
        name: 'Green',
        tagIds: [],
        actor: null,
      })
    ).rejects.toMatchObject({ code: 'tag_required' });
    const inY = await create(Y, 'Blue');
    expect(inY.team.slug).toBe('blue');
    expect(git.calls).toBe(0);
  });

  it('renames the row and records TEAMS / UPDATE; same name: no row; collision refused', async () => {
    const { team } = await create(X, 'Before');
    await create(X, 'Taken');
    const { value, rows } = await newRows(X, () =>
      teamAdmin.renameTeam({
        classroomId: X.classroomId,
        slugOrId: team.slug,
        newName: 'After',
        actor: actor(X, 'web:teams.rename'),
      })
    );
    expect(value).toMatchObject({
      newName: 'After',
      newSlug: 'after',
      renamedRepos: [],
      failed: [],
    });
    expect(rows).toEqual([
      row(X, team.id, 'UPDATE', {
        tool: 'web:teams.rename',
        team_id: team.id,
        new_slug: 'after',
        previous_slug: 'before',
        renamed_repos: 0,
        failed_repos: [],
      }),
    ]);

    const same = await newRows(X, () =>
      teamAdmin.renameTeam({
        classroomId: X.classroomId,
        slugOrId: team.id,
        newName: 'After',
        actor: actor(X, 'web:teams.rename'),
      })
    );
    expect(same.rows).toEqual([]);
    await expect(
      teamAdmin.renameTeam({
        classroomId: X.classroomId,
        slugOrId: team.id,
        newName: 'TAKEN',
        actor: null,
      })
    ).rejects.toMatchObject({ code: 'name_collision' });
    expect(git.calls).toBe(0);
  });

  it('adds and removes members by user id with the same rows; Y’s student is refused', async () => {
    const { team } = await create(X, 'Members');
    const added = await newRows(X, () =>
      teamAdmin.addTeamMembers({
        classroomId: X.classroomId,
        slugOrId: team.slug,
        logins: [X.studentId, Y.studentId],
        actor: actor(X, 'web:teams.add_members'),
      })
    );
    expect(added.value.succeeded).toEqual([{ login: X.studentId, user_id: X.studentId }]);
    expect(added.value.failed).toEqual([{ login: Y.studentId, error: 'not_found' }]);
    expect(added.rows).toEqual([
      row(X, team.id, 'UPDATE', {
        tool: 'web:teams.add_members',
        team_id: team.id,
        slug: team.slug,
        succeeded: [X.studentId],
        failed: [Y.studentId],
        user_ids: [X.studentId],
      }),
    ]);
    const onTeam = await prisma.teamMembership.findMany({
      where: { team_id: team.id },
      select: { user_id: true },
    });
    expect(onTeam).toEqual([{ user_id: X.studentId }]);

    const repeat = await newRows(X, () =>
      teamAdmin.addTeamMembers({
        classroomId: X.classroomId,
        slugOrId: team.slug,
        logins: [X.studentId],
        actor: actor(X, 'web:teams.add_members'),
      })
    );
    expect(repeat.rows).toEqual([]);

    const removed = await newRows(X, () =>
      teamAdmin.removeTeamMember({
        classroomId: X.classroomId,
        slugOrId: team.slug,
        login: X.studentId,
        actor: actor(X, 'web:teams.remove_member'),
      })
    );
    // Named by their user id: there is no login to show, so none is given.
    expect(removed.value).toMatchObject({ removed: true, login: null });
    expect(removed.rows).toEqual([
      row(X, team.id, 'UPDATE', {
        tool: 'web:teams.remove_member',
        team_id: team.id,
        login: null,
        removed: true,
        user_id: X.studentId,
      }),
    ]);

    // Not on the team any more, and no provider to remove from: no row.
    const again = await newRows(X, () =>
      teamAdmin.removeTeamMember({
        classroomId: X.classroomId,
        slugOrId: team.slug,
        login: X.studentId,
        actor: actor(X, 'web:teams.remove_member'),
      })
    );
    expect(again.value.removed).toBe(false);
    expect(again.rows).toEqual([]);

    await expect(
      teamAdmin.removeTeamMember({
        classroomId: X.classroomId,
        slugOrId: team.slug,
        login: Y.studentId,
        actor: null,
      })
    ).rejects.toMatchObject({ code: 'user_not_found' });
    expect(git.calls).toBe(0);
  });

  it('deletes the row (never the provider, even when asked) and records TEAMS / DELETE', async () => {
    const { team } = await create(X, 'Doomed');
    const { value, rows } = await newRows(X, () =>
      teamAdmin.deleteTeam({
        classroomId: X.classroomId,
        slugOrId: team.slug,
        deleteOnProvider: true,
        actor: actor(X, 'web:teams.delete'),
      })
    );
    expect(value).toMatchObject({
      removedFromProvider: false,
      reposDeleted: 0,
    });
    expect(await prisma.team.findUnique({ where: { id: team.id } })).toBeNull();
    expect(rows).toEqual([
      row(X, team.id, 'DELETE', {
        tool: 'web:teams.delete',
        team_id: team.id,
        slug: 'doomed',
        removed_from_provider: false,
        repos_deleted: 0,
        deleted_repo_names: [],
        provider_repos_deleted: 0,
        provider_repos_left: {},
      }),
    ]);
    expect(git.calls).toBe(0);
  });

  it('classroom X cannot reach Y’s team by id or slug', async () => {
    const { team } = await create(Y, 'Theirs');
    const beforeY = (await rowsIn(Y.classroomId)).length;
    for (const slugOrId of [team.id, team.slug]) {
      await expect(
        teamAdmin.deleteTeam({
          classroomId: X.classroomId,
          slugOrId,
          actor: actor(X, 't'),
        })
      ).rejects.toMatchObject({ code: 'team_not_found' });
      await expect(
        teamAdmin.renameTeam({
          classroomId: X.classroomId,
          slugOrId,
          newName: 'Mine',
          actor: actor(X, 't'),
        })
      ).rejects.toMatchObject({ code: 'team_not_found' });
      await expect(
        teamAdmin.addTeamMembers({
          classroomId: X.classroomId,
          slugOrId,
          logins: [X.studentId],
          actor: actor(X, 't'),
        })
      ).rejects.toMatchObject({ code: 'team_not_found' });
    }
    expect(await prisma.team.findUnique({ where: { id: team.id } })).not.toBeNull();
    expect((await rowsIn(Y.classroomId)).length).toBe(beforeY);
  });
});
