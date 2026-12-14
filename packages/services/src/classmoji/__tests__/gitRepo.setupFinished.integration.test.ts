/**
 * The "set up" mark on a student repo (`setup_finished_at`) against a real
 * Postgres: a row that only claims its name is left out of the student's repo
 * list; `markSetupFinished` sets the time once, and a second call (a retry)
 * leaves it as it is. Marking classroom X's row changes nothing in Y.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import getPrisma from '@classmoji/database';
import { isRepoSetUp } from '@classmoji/utils';
import { findForStudent, markSetupFinished } from '../gitRepo.service.ts';
import { RUN_DB_SUITES, createTwoClassrooms, type TwoClassrooms } from './helpers/twoClassrooms.ts';

describe.skipIf(!RUN_DB_SUITES)('git repo set-up mark (integration)', () => {
  let fx: TwoClassrooms;
  const prisma = getPrisma();

  const rowOf = (classroomId: string, studentId: string) =>
    prisma.gitRepo.findFirstOrThrow({
      where: { classroom_id: classroomId, student_id: studentId },
    });

  beforeAll(async () => {
    fx = await createTwoClassrooms('setupmark');
    // The fixture's rows are written as a create claims them: not set up.
    await prisma.gitRepo.updateMany({
      where: { classroom_id: { in: [fx.X.id, fx.Y.id] } },
      data: { setup_finished_at: null },
    });
  });

  afterAll(async () => {
    await fx?.teardown();
  });

  it('a row only claiming its name is not set up, and the student does not see it', async () => {
    const row = await rowOf(fx.X.id, fx.X.studentId);
    expect(isRepoSetUp(row)).toBe(false);
    expect(await findForStudent(fx.X.id, fx.X.studentId)).toEqual([]);
  });

  it('marks it set up once, and a retry leaves the time as it was', async () => {
    const row = await rowOf(fx.X.id, fx.X.studentId);

    expect(await markSetupFinished(row.id)).toBe(true);
    const first = (await rowOf(fx.X.id, fx.X.studentId)).setup_finished_at;
    expect(first).toBeInstanceOf(Date);

    expect(await markSetupFinished(row.id)).toBe(false);
    expect((await rowOf(fx.X.id, fx.X.studentId)).setup_finished_at).toEqual(first);

    const listed = await findForStudent(fx.X.id, fx.X.studentId);
    expect(listed.map(repo => repo.id)).toEqual([row.id]);
  });

  it("marking X's repo leaves Y's as it was", async () => {
    const y = await rowOf(fx.Y.id, fx.Y.studentId);
    expect(y.setup_finished_at).toBeNull();
    expect(await findForStudent(fx.Y.id, fx.Y.studentId)).toEqual([]);
  });
});
