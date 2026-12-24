/**
 * Lookups that take an id or a name, where one row's name is another's id:
 *
 * - `findStudentByLoginInClassroom` reads the student with that user id;
 *   otherwise the one with that username.
 * - a team named by a value that is one team's slug and another's id is
 *   refused, and neither changes; each team's own id still names it.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import getPrisma from '@classmoji/database';
import * as classroomMembership from '../classroomMembership.service.ts';
import * as teamAdmin from '../teamAdmin.service.ts';
import { RUN_DB_SUITES, createTwoClassrooms, type TwoClassrooms } from './helpers/twoClassrooms.ts';

describe.skipIf(!RUN_DB_SUITES)('lookups by id or name (integration)', () => {
  let fx: TwoClassrooms;
  const made: string[] = [];

  beforeAll(async () => {
    fx = await createTwoClassrooms('lookupkeys');
  });

  afterAll(async () => {
    await getPrisma()
      .user.deleteMany({ where: { id: { in: made } } })
      .catch(() => {});
    await fx?.teardown();
  });

  /** A student of classroom X whose Github username is `username`. */
  const student = async (id: string, username: string) => {
    made.push(id);
    await getPrisma().user.create({
      data: {
        id,
        name: id,
        accounts: {
          create: { provider_id: 'github', account_id: `${id}-gh`, username },
        },
        classroom_memberships: {
          create: { classroom_id: fx.X.id, role: 'STUDENT', has_accepted_invite: true },
        },
      },
    });
  };

  it('finds the student with the user id before one with that username', async () => {
    // Both orders of creation, so neither answer is the first row's luck.
    for (const [n, first] of (['id', 'username'] as const).entries()) {
      const target = `${fx.suite}-target-${n}`;
      const namesake = `${fx.suite}-namesake-${n}`;
      const rows = [() => student(target, `${target}-login`), () => student(namesake, target)];
      for (const make of first === 'id' ? rows : rows.reverse()) await make();
      const find = async (key: string) =>
        (await classroomMembership.findStudentByLoginInClassroom(fx.X.id, key))?.user.id;
      expect(await find(target)).toBe(target);
      expect(await find(`${target}-login`)).toBe(target);
      expect(await find(namesake)).toBe(namesake);
    }
  });

  it('a value naming two teams changes neither; each id names its own', async () => {
    const prisma = getPrisma();
    const team = (name: string, slug: string) =>
      prisma.team.create({ data: { classroom_id: fx.X.id, name, slug } });
    const target = await team('Target', `${fx.suite}-target`);
    const namesake = await team('Namesake', target.id);
    const remove = (slugOrId: string) =>
      teamAdmin.deleteTeam({ classroomId: fx.X.id, slugOrId, actor: null });
    await expect(remove(target.id)).rejects.toMatchObject({ code: 'team_not_found' });
    expect(await prisma.team.count({ where: { id: { in: [target.id, namesake.id] } } })).toBe(2);
    await remove(namesake.id);
    expect(await prisma.team.findUnique({ where: { id: target.id } })).not.toBeNull();
    await remove(target.id);
    expect(await prisma.team.count({ where: { id: { in: [target.id, namesake.id] } } })).toBe(0);
  });
});
