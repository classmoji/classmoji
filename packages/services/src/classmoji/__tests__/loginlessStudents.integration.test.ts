/**
 * Students with no git login (a learner an LMS launch enrolled) on the staff
 * reads and team writes, against a real Postgres:
 *
 * - `findStudentsWithGitLogin` leaves them out in the query itself (one read,
 *   whatever their number), keeps a Github student, and with `acceptedOnly`
 *   drops a pending one: what repo creation, the release job and Sync read.
 * - `findStudentByLoginInClassroom` finds a student of THIS classroom only, by
 *   id: never classroom Y's student, never a staff member.
 * - `findRepositoriesPerStudent` lists them, in the staff view of a user.
 * - `teamAdmin.addTeamMembers` / `removeTeamMember` by user id put such a
 *   learner on a team and take them off it with no provider call (the fixture
 *   organization has no installation, so any provider call would fail), and
 *   refuse an id of another classroom.
 * - `findTeamIdsWithoutGitMember` names a team of learners only (the
 *   repository tasks pass it over), never an empty team or one with a student
 *   who has a git login, nor a team of another classroom.
 * - `repository.setPublished` (every surface's publish and unpublish)
 *   notifies the accepted students with a git account at all, never a learner
 *   with none; on a Gitlab classroom, a student whose account is on another
 *   server too (the notice that prompts them to connect).
 * - `findUsersByRole` with a page reads the roster by keyset, every student
 *   once and none of classroom Y's; `countByRole` is the total.
 * - `countStudentsWithoutGitLogin` counts a Gitlab classroom's students with a
 *   git account but none on its server; learners are not counted.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import getPrisma from '@classmoji/database';
import * as classroomMembership from '../classroomMembership.service.ts';
import * as userService from '../user.service.ts';
import * as teamAdmin from '../teamAdmin.service.ts';
import * as teamService from '../team.service.ts';
import * as repositoryService from '../repository.service.ts';
import { RUN_DB_SUITES, createTwoClassrooms, type TwoClassrooms } from './helpers/twoClassrooms.ts';

const LEARNERS = 250;

describe.skipIf(!RUN_DB_SUITES)('students with no git login (integration)', () => {
  let fx: TwoClassrooms;
  let learnerIds: string[] = [];
  let pendingId = '';

  beforeAll(async () => {
    const prisma = getPrisma();
    fx = await createTwoClassrooms('loginless');
    learnerIds = Array.from({ length: LEARNERS }, (_, i) => `${fx.suite}-learner-${i}`);
    await prisma.user.createMany({
      data: learnerIds.map((id, i) => ({ id, name: `Learner ${i}`, lti_created_at: new Date() })),
    });
    await prisma.account.createMany({
      data: learnerIds.map((id, i) => ({
        id: `${id}-acc`,
        user_id: id,
        provider_id: 'lti',
        account_id: `${fx.suite}|sub-${i}`,
      })),
    });
    await prisma.classroomMembership.createMany({
      data: learnerIds.map(id => ({
        classroom_id: fx.X.id,
        user_id: id,
        role: 'STUDENT' as const,
        has_accepted_invite: true,
      })),
    });
    const pending = await prisma.user.create({
      data: {
        name: 'Pending',
        accounts: {
          create: {
            provider_id: 'github',
            account_id: `${fx.suite}-pending-gh`,
            username: `${fx.suite}-pending`,
          },
        },
      },
    });
    pendingId = pending.id;
    await prisma.classroomMembership.create({
      data: { classroom_id: fx.X.id, user_id: pending.id, role: 'STUDENT' },
    });
  });

  afterAll(async () => {
    await getPrisma()
      .user.deleteMany({ where: { id: { in: learnerIds } } })
      .catch(() => {});
    await fx?.teardown();
  });

  it('findStudentsWithGitLogin leaves learners out in one read', async () => {
    const findMany = vi.spyOn(getPrisma().classroomMembership, 'findMany');
    try {
      const all = await classroomMembership.findStudentsWithGitLogin(fx.X.id);
      expect(all.map(s => s.id).sort()).toEqual([fx.X.studentId, pendingId].sort());
      expect(all.find(s => s.id === fx.X.studentId)?.login).toBe(fx.X.studentLogin);
      expect(findMany).toHaveBeenCalledTimes(1);

      const accepted = await classroomMembership.findStudentsWithGitLogin(fx.X.id, {
        acceptedOnly: true,
      });
      expect(accepted.map(s => s.id)).toEqual([fx.X.studentId]);
    } finally {
      findMany.mockRestore();
    }
  });

  it('findStudentByLoginInClassroom: this classroom, STUDENT only', async () => {
    const learner = await classroomMembership.findStudentByLoginInClassroom(fx.X.id, learnerIds[0]);
    expect(learner?.user).toMatchObject({ id: learnerIds[0], login: null, launch_only: true });
    expect(learner?.user).not.toHaveProperty('accounts');

    const student = await classroomMembership.findStudentByLoginInClassroom(
      fx.X.id,
      fx.X.studentId
    );
    expect(student?.user).toMatchObject({ login: fx.X.studentLogin, launch_only: false });

    // Classroom Y's student, X's learner asked for in Y, and X's owner and
    // assistant (staff, not students): none is found.
    expect(await classroomMembership.findStudentByLoginInClassroom(fx.X.id, fx.Y.studentId)).toBe(
      null
    );
    expect(await classroomMembership.findStudentByLoginInClassroom(fx.Y.id, learnerIds[0])).toBe(
      null
    );
    expect(await classroomMembership.findStudentByLoginInClassroom(fx.X.id, fx.X.ownerId)).toBe(
      null
    );
    expect(await classroomMembership.findStudentByLoginInClassroom(fx.X.id, fx.X.assistantId)).toBe(
      null
    );
  });

  it('findRepositoriesPerStudent lists learners in the staff view', async () => {
    const rows = await userService.findRepositoriesPerStudent({ id: fx.X.id, slug: fx.X.slug });
    const ids = new Set(rows.map(r => r.id));
    for (const id of learnerIds) expect(ids.has(id)).toBe(true);
    const learner = rows.find(r => r.id === learnerIds[0])!;
    expect(learner.login).toBe(null);
    expect(learner.git_repos).toEqual([]);
    for (const key of ['stripe_customer_id', 'banned', 'role', 'lti_created_at', 'session_epoch']) {
      expect(learner, key).not.toHaveProperty(key);
    }
    // The Github student keeps their graded submission.
    const student = rows.find(r => r.id === fx.X.studentId)!;
    expect(student.git_repos.length).toBeGreaterThan(0);
  });

  it('adds and removes a learner on a team by id, with no provider call', async () => {
    const added = await teamAdmin.addTeamMembers({
      classroomId: fx.X.id,
      slugOrId: fx.X.teamId,
      userIds: [learnerIds[1], fx.Y.studentId],
      actor: null,
    });
    expect(added.succeeded).toEqual([{ login: null, user_id: learnerIds[1] }]);
    expect(added.noGitAccountUserIds).toEqual([learnerIds[1]]);
    // Classroom Y's student is not a member of X: refused, nothing written.
    expect(added.failed).toEqual([{ login: null, user_id: fx.Y.studentId, error: 'invalid' }]);
    expect(
      await getPrisma().teamMembership.count({
        where: { team_id: fx.X.teamId, user_id: { in: [learnerIds[1], fx.Y.studentId] } },
      })
    ).toBe(1);

    const removed = await teamAdmin.removeTeamMember({
      classroomId: fx.X.id,
      slugOrId: fx.X.teamId,
      userId: learnerIds[1],
      actor: null,
    });
    expect(removed).toMatchObject({ login: null, userId: learnerIds[1], removed: true });
    expect(
      await getPrisma().teamMembership.count({
        where: { team_id: fx.X.teamId, user_id: learnerIds[1] },
      })
    ).toBe(0);

    // An id outside the classroom and the team is refused before anything runs.
    await expect(
      teamAdmin.removeTeamMember({
        classroomId: fx.X.id,
        slugOrId: fx.X.teamId,
        userId: fx.Y.studentId,
        actor: null,
      })
    ).rejects.toMatchObject({ code: 'user_not_found' });
  });

  it('findStudentsWithGitLogin reads one student by id, in this classroom', async () => {
    expect(
      await classroomMembership.findStudentsWithGitLogin(fx.X.id, { userId: fx.X.studentId })
    ).toEqual([{ id: fx.X.studentId, login: fx.X.studentLogin, has_accepted_invite: true }]);
    // A learner has no git login; classroom Y's student is not X's.
    expect(
      await classroomMembership.findStudentsWithGitLogin(fx.X.id, { userId: learnerIds[2] })
    ).toEqual([]);
    expect(
      await classroomMembership.findStudentsWithGitLogin(fx.X.id, { userId: fx.Y.studentId })
    ).toEqual([]);
  });

  it('findTeamIdsWithoutGitMember names teams of learners only', async () => {
    const prisma = getPrisma();
    const made = async (name: string, members: string[]) => {
      const team = await prisma.team.create({
        data: { classroom_id: fx.X.id, name, slug: `${fx.suite}-${name}` },
      });
      if (members.length) {
        await prisma.teamMembership.createMany({
          data: members.map(user_id => ({ team_id: team.id, user_id })),
        });
      }
      return team.id;
    };
    const learnersOnly = await made('learners', [learnerIds[3], learnerIds[4]]);
    const mixed = await made('mixed', [learnerIds[5], fx.X.studentId]);
    const pendingOnly = await made('pending', [pendingId]);
    const empty = await made('empty', []);
    try {
      const ids = await teamService.findTeamIdsWithoutGitMember(fx.X.id);
      expect(ids.has(learnersOnly)).toBe(true);
      expect(ids.has(mixed)).toBe(false);
      expect(ids.has(pendingOnly)).toBe(false);
      expect(ids.has(empty)).toBe(false);
      expect(ids.has(fx.X.teamId)).toBe(false);
      // Classroom Y's teams are never in X's answer.
      expect(ids.has(fx.Y.teamId)).toBe(false);
      expect([...(await teamService.findTeamIdsWithoutGitMember(fx.Y.id))]).not.toContain(
        learnersOnly
      );
    } finally {
      await prisma.team.deleteMany({
        where: { id: { in: [learnersOnly, mixed, pendingOnly, empty] } },
      });
    }
  });

  it('setPublished notifies students with a git account, never a learner with none', async () => {
    const prisma = getPrisma();
    const noticed = async (type: 'REPOSITORY_PUBLISHED' | 'REPOSITORY_UNPUBLISHED') =>
      (
        await prisma.notification.findMany({
          where: { classroom_id: fx.X.id, resource_id: fx.X.repositoryId, type },
          select: { user_id: true },
        })
      ).map(row => row.user_id);
    try {
      await prisma.notification.deleteMany({ where: { resource_id: fx.X.repositoryId } });
      await prisma.repository.update({
        where: { id: fx.X.repositoryId },
        data: { is_published: false },
      });
      const result = await repositoryService.setPublished(fx.X.repositoryId, true, fx.X.id);
      expect(result.changed).toBe(true);
      // The pending student has a login but no accepted invite; the learners have none.
      expect(await noticed('REPOSITORY_PUBLISHED')).toEqual([fx.X.studentId]);

      await repositoryService.setPublished(fx.X.repositoryId, false, fx.X.id);
      expect(await noticed('REPOSITORY_UNPUBLISHED')).toEqual([fx.X.studentId]);
    } finally {
      await prisma.notification.deleteMany({ where: { resource_id: fx.X.repositoryId } });
    }
  });

  it('findUsersByRole pages the roster by keyset, in this classroom only', async () => {
    const total = await classroomMembership.countByRole(fx.X.id, 'STUDENT');
    expect(total).toBe(LEARNERS + 2);
    const seen: string[] = [];
    let after: string | null = null;
    for (;;) {
      const rows = await classroomMembership.findUsersByRole(
        fx.X.id,
        'STUDENT',
        {},
        {
          take: 101,
          after,
        }
      );
      const page = rows.slice(0, 100);
      seen.push(...page.map(row => row.id));
      if (rows.length <= 100) break;
      after = page.at(-1)!.id;
    }
    expect(seen).toHaveLength(total);
    expect(new Set(seen).size).toBe(total);
    expect(seen).not.toContain(fx.Y.studentId);
  });

  it('countStudentsWithoutGitLogin counts no learner on a Github classroom', async () => {
    expect(await classroomMembership.countStudentsWithoutGitLogin(fx.X.id)).toBe(0);
  });

  describe('a classroom on a self-managed Gitlab server', () => {
    const prisma = () => getPrisma();
    let instanceId = '';
    let orgId = '';
    let classroomId = '';
    let teamId = '';
    let elsewhereId = '';
    let hereId = '';

    beforeAll(async () => {
      const instance = await prisma().gitLabInstance.create({
        data: { host: `${fx.suite}.gitlab.test`, client_id: 'c', client_secret: 's' },
      });
      instanceId = instance.id;
      const org = await prisma().gitOrganization.create({
        data: {
          provider: 'GITLAB',
          provider_id: `${instance.id}:${fx.suite}`,
          login: `group-${fx.suite}`,
          gitlab_instance_id: instance.id,
        },
      });
      orgId = org.id;
      const slug = `${fx.suite}-gl`;
      const room = await prisma().classroom.create({
        data: {
          slug,
          git_org_id: org.id,
          git_namespace: `group-${fx.suite}/${slug}`,
          name: `Class GL ${fx.suite}`,
          content_namespace: slug,
          content_repo: `content-${slug}`,
          join_code: `join-${slug}`,
          plan_owner_id: fx.X.ownerId,
          created_by: fx.X.ownerId,
        },
      });
      classroomId = room.id;
      teamId = (
        await prisma().team.create({
          data: { classroom_id: room.id, name: 'GL team', slug: `team-${slug}` },
        })
      ).id;
      // A student whose only Gitlab account is on gitlab.com, and one with an
      // account on the classroom's own server.
      const elsewhere = await prisma().user.create({
        data: {
          name: 'Elsewhere',
          accounts: {
            create: {
              provider_id: 'gitlab',
              account_id: `${fx.suite}-glcom`,
              username: `${fx.suite}-shared-name`,
            },
          },
        },
      });
      elsewhereId = elsewhere.id;
      const here = await prisma().user.create({
        data: {
          name: 'Here',
          accounts: {
            create: {
              provider_id: 'gitlab',
              account_id: `${instance.id}:${fx.suite}-here`,
              gitlab_instance_id: instance.id,
              username: `${fx.suite}-here`,
            },
          },
        },
      });
      hereId = here.id;
      await prisma().classroomMembership.createMany({
        data: [elsewhereId, hereId].map(user_id => ({
          classroom_id: room.id,
          user_id,
          role: 'STUDENT' as const,
          has_accepted_invite: true,
        })),
      });
    });

    afterAll(async () => {
      await prisma()
        .classroom.deleteMany({ where: { id: classroomId } })
        .catch(() => {});
      await prisma()
        .gitOrganization.deleteMany({ where: { id: orgId } })
        .catch(() => {});
      await prisma()
        .gitLabInstance.deleteMany({ where: { id: instanceId } })
        .catch(() => {});
      await prisma()
        .user.deleteMany({ where: { id: { in: [elsewhereId, hereId] } } })
        .catch(() => {});
    });

    it("reads only the classroom server's usernames", async () => {
      const students = await classroomMembership.findStudentsWithGitLogin(classroomId);
      expect(students).toEqual([
        { id: hereId, login: `${fx.suite}-here`, has_accepted_invite: true },
      ]);
    });

    it('counts the student whose Gitlab account is on another server', async () => {
      expect(await classroomMembership.countStudentsWithoutGitLogin(classroomId)).toBe(1);
    });

    it("notifies of a publish the student whose account is on another server, as Publish's note counts them", async () => {
      const repository = await prisma().repository.create({
        data: {
          classroom_id: classroomId,
          title: 'GL Labs',
          slug: `gl-labs-${fx.suite}`,
          template: 'template',
          type: 'INDIVIDUAL',
        },
      });
      try {
        await repositoryService.setPublished(repository.id, true, classroomId);
        const noticed = await prisma().notification.findMany({
          where: { resource_id: repository.id, type: 'REPOSITORY_PUBLISHED' },
          select: { user_id: true },
        });
        expect(noticed.map(row => row.user_id).sort()).toEqual([elsewhereId, hereId].sort());
      } finally {
        await prisma().notification.deleteMany({ where: { resource_id: repository.id } });
        await prisma().repository.deleteMany({ where: { id: repository.id } });
      }
    });

    it('never sends a username from another server to the team (by id)', async () => {
      const added = await teamAdmin.addTeamMembers({
        classroomId,
        slugOrId: teamId,
        userIds: [elsewhereId],
        actor: null,
      });
      // Not on this server: put on the team in Classmoji only.
      expect(added.succeeded).toEqual([{ login: null, user_id: elsewhereId }]);
      expect(added.noGitAccountUserIds).toEqual([elsewhereId]);
      expect(added.failed).toEqual([]);

      const removed = await teamAdmin.removeTeamMember({
        classroomId,
        slugOrId: teamId,
        userId: elsewhereId,
        actor: null,
      });
      expect(removed).toMatchObject({ login: null, userId: elsewhereId, removed: true });
    });
  });
});
