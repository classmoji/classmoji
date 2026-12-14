/**
 * Students with no git login (a learner an LMS launch enrolled) on the staff
 * reads and team writes, against a real Postgres:
 *
 * - `findStudentsWithGitLogin` leaves them out in the query itself (one read,
 *   whatever their number), keeps a Github student, and with `acceptedOnly`
 *   drops a pending one: what repo creation, the release job and Sync read.
 * - `findStudentByIdInClassroom` finds a student of THIS classroom only, by
 *   id: never classroom Y's student, never a staff member.
 * - `findRepositoriesPerStudent` lists them, in the staff view of a user.
 * - `teamAdmin.addTeamMembers` / `removeTeamMember` by user id put such a
 *   learner on a team and take them off it with no provider call (the fixture
 *   organization has no installation, so any provider call would fail), and
 *   refuse an id of another classroom.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import getPrisma from '@classmoji/database';
import * as classroomMembership from '../classroomMembership.service.ts';
import * as userService from '../user.service.ts';
import * as teamAdmin from '../teamAdmin.service.ts';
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

  it('findStudentByIdInClassroom: this classroom, STUDENT only', async () => {
    const learner = await classroomMembership.findStudentByIdInClassroom(fx.X.id, learnerIds[0]);
    expect(learner?.user).toMatchObject({ id: learnerIds[0], login: null, launch_only: true });
    expect(learner?.user).not.toHaveProperty('accounts');

    const student = await classroomMembership.findStudentByIdInClassroom(fx.X.id, fx.X.studentId);
    expect(student?.user).toMatchObject({ login: fx.X.studentLogin, launch_only: false });

    // Classroom Y's student, X's learner asked for in Y, and X's owner and
    // assistant (staff, not students): none is found.
    expect(await classroomMembership.findStudentByIdInClassroom(fx.X.id, fx.Y.studentId)).toBe(
      null
    );
    expect(await classroomMembership.findStudentByIdInClassroom(fx.Y.id, learnerIds[0])).toBe(null);
    expect(await classroomMembership.findStudentByIdInClassroom(fx.X.id, fx.X.ownerId)).toBe(null);
    expect(await classroomMembership.findStudentByIdInClassroom(fx.X.id, fx.X.assistantId)).toBe(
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
});
