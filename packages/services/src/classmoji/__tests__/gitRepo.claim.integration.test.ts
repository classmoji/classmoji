/**
 * `gitRepo.claim` against a real Postgres: one repo per student or team per
 * repository, decided under the owner lock. Two runs for one owner end with
 * one row; a retry or a renamed team gets the owner's row back; a row whose
 * repo is gone before its set-up finished moves onto the new repo, and a
 * finished row never does; student A never gets B's row, a student never a
 * team's, and classroom Y's student never X's repo.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import getPrisma from '@classmoji/database';
import {
  claim,
  findByRepository,
  findOwnRows,
  GitRepoOwnerConflictError,
} from '../gitRepo.service.ts';
import { RUN_DB_SUITES, createTwoClassrooms, type TwoClassrooms } from './helpers/twoClassrooms.ts';

describe.skipIf(!RUN_DB_SUITES)('git repo claim, one per owner (integration)', () => {
  let fx: TwoClassrooms;
  const prisma = getPrisma();

  /** A fresh repository in classroom X, so each test starts with no rows. */
  const newRepository = async (type: 'INDIVIDUAL' | 'GROUP' = 'INDIVIDUAL') =>
    (
      await prisma.repository.create({
        data: { classroom_id: fx.X.id, title: `Lab ${Math.random()}`, template: 't', type },
      })
    ).id;

  const request = (
    repositoryId: string,
    repoName: string,
    providerId: string,
    owner: { student?: { id: string }; team?: { id: string } } = { student: { id: fx.X.studentId } }
  ) => ({
    repositoryId,
    classroom: { id: fx.X.id, git_organization: { provider: 'GITHUB' } },
    repoName,
    student: owner.student ?? null,
    team: owner.team ?? null,
    // Unique per repository: each test makes its own repos.
    providerId: `${repositoryId}-${providerId}`,
  });

  const rowsOf = (repositoryId: string) =>
    prisma.gitRepo.findMany({ where: { repository_id: repositoryId } });

  beforeAll(async () => {
    fx = await createTwoClassrooms('claim');
  });

  afterAll(async () => {
    await fx?.teardown();
  });

  it('two runs for one student, each with a repo of its own, end with one row', async () => {
    const repositoryId = await newRepository();
    const runs = [
      request(repositoryId, 'lab-alice', 'usual'),
      request(repositoryId, 'lab-cs52-alice', 'fallback'),
    ];

    const results = await Promise.all(runs.map(run => claim(run, { createdNow: true })));

    const rows = await rowsOf(repositoryId);
    expect(rows).toHaveLength(1);
    expect(results.map(row => row.id)).toEqual([rows[0].id, rows[0].id]);
    // One run keeps its repo; the other is handed the first one's row (and
    // deletes the repo it made).
    const kept = runs.filter((run, i) => results[i].provider_id === run.providerId);
    expect(kept).toHaveLength(1);
    expect(rows[0].setup_finished_at).toBeNull();
  });

  it('a run waits while another run of the same student holds the lock, then takes its row', async () => {
    const repositoryId = await newRepository();
    let release!: () => void;
    const held = new Promise<void>(resolve => (release = resolve));
    let signalLocked!: () => void;
    const locked = new Promise<void>(resolve => (signalLocked = resolve));

    // The other run, part-way through its claim: lock taken, row written,
    // not committed yet.
    const other = prisma.$transaction(
      async tx => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`git-repo-owner:${repositoryId}:${fx.X.studentId}`}))`;
        await tx.gitRepo.create({
          data: {
            classroom_id: fx.X.id,
            repository_id: repositoryId,
            student_id: fx.X.studentId,
            provider: 'GITHUB',
            provider_id: `${repositoryId}-first`,
            name: 'lab-alice',
            setup_finished_at: null,
          },
        });
        signalLocked();
        await held;
      },
      { timeout: 20_000 }
    );
    await locked;

    let settled = false;
    const waiting = claim(request(repositoryId, 'lab-cs52-alice', 'second'), {
      createdNow: true,
    }).finally(() => {
      settled = true;
    });
    await new Promise(resolve => setTimeout(resolve, 300));
    expect(settled).toBe(false);

    release();
    await other;
    const row = await waiting;
    expect(row.provider_id).toBe(`${repositoryId}-first`);
    expect(await rowsOf(repositoryId)).toHaveLength(1);
  });

  it('a retry under the usual name gets the class-specific row back, not a second one', async () => {
    const repositoryId = await newRepository();
    const first = await claim(request(repositoryId, 'lab-cs52-alice', 'fallback'), {
      createdNow: true,
    });

    // The usual name is free now; the retry created a repo there.
    const again = await claim(request(repositoryId, 'lab-alice', 'usual'), { createdNow: true });

    expect(again.id).toBe(first.id);
    expect(again.name).toBe('lab-cs52-alice');
    expect(await rowsOf(repositoryId)).toHaveLength(1);
  });

  it('a team renamed while its repo was made keeps that one repo', async () => {
    const repositoryId = await newRepository('GROUP');
    const team = { team: { id: fx.X.teamId } };
    const first = await claim(request(repositoryId, 'lab-old-name', 'old', team), {
      createdNow: true,
    });

    const renamed = await claim(request(repositoryId, 'lab-new-name', 'new', team), {
      createdNow: true,
    });

    expect(renamed.id).toBe(first.id);
    expect(renamed.name).toBe('lab-old-name');
    expect(await rowsOf(repositoryId)).toHaveLength(1);
  });

  it('a row whose repo is gone before its set-up finished moves onto the new repo', async () => {
    const repositoryId = await newRepository();
    const first = await claim(request(repositoryId, 'lab-cs52-alice', 'deleted'), {
      createdNow: true,
    });

    const healed = await claim(request(repositoryId, 'lab-alice', 'recreated'), {
      createdNow: true,
      replaces: { id: first.id, providerId: first.provider_id },
    });

    expect(healed.id).toBe(first.id);
    expect(healed).toMatchObject({
      name: 'lab-alice',
      provider_id: `${repositoryId}-recreated`,
      setup_finished_at: null,
    });
    expect(await rowsOf(repositoryId)).toHaveLength(1);
  });

  it('a finished row whose repo was renamed is never moved, whatever the run asks', async () => {
    const repositoryId = await newRepository();
    const first = await claim(request(repositoryId, 'lab-alice', 'before'), { createdNow: true });
    const finished = await prisma.gitRepo.update({
      where: { id: first.id },
      data: { setup_finished_at: new Date() },
    });

    // Renamed on the provider: a run made a new repo under the row's old name.
    for (const replaces of [undefined, { id: first.id, providerId: first.provider_id }]) {
      const kept = await claim(request(repositoryId, 'lab-alice', 'after'), {
        createdNow: true,
        replaces,
      });
      expect(kept).toEqual(finished);
    }
    expect(await rowsOf(repositoryId)).toEqual([finished]);
  });

  it('a row whose set-up finishes between the lookup and the lock is not moved', async () => {
    const repositoryId = await newRepository();
    const first = await claim(request(repositoryId, 'lab-alice', 'slow'), { createdNow: true });
    // What the run saw before it took the lock: unfinished, its repo gone.
    const replaces = { id: first.id, providerId: first.provider_id };

    let release!: () => void;
    const held = new Promise<void>(resolve => (release = resolve));
    let signalLocked!: () => void;
    const locked = new Promise<void>(resolve => (signalLocked = resolve));
    // The other run, holding the owner lock, finishes the row's set-up.
    const other = prisma.$transaction(
      async tx => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`git-repo-owner:${repositoryId}:${fx.X.studentId}`}))`;
        await tx.gitRepo.update({
          where: { id: first.id },
          data: { setup_finished_at: new Date() },
        });
        signalLocked();
        await held;
      },
      { timeout: 20_000 }
    );
    await locked;
    const waiting = claim(request(repositoryId, 'lab-alice', 'new'), {
      createdNow: true,
      replaces,
    });
    await new Promise(resolve => setTimeout(resolve, 300));
    release();
    await other;

    const row = await waiting;
    expect(row).toMatchObject({ id: first.id, provider_id: first.provider_id });
    expect(row.setup_finished_at).toBeInstanceOf(Date);
  });

  it('a repo found under the row’s own name that is not its repo is refused, and nothing changes', async () => {
    const repositoryId = await newRepository();
    const first = await claim(request(repositoryId, 'lab-alice', 'deleted-by-hand'), {
      createdNow: true,
    });

    const error = await claim(request(repositoryId, 'lab-alice', 'someone-elses'), {
      createdNow: false,
    }).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(GitRepoOwnerConflictError);
    expect(await rowsOf(repositoryId)).toEqual([first]);
  });

  it("Y's student never takes X's repo, and X's row is left as it was", async () => {
    const xRow = await prisma.gitRepo.findFirstOrThrow({
      where: {
        classroom_id: fx.X.id,
        student_id: fx.X.studentId,
        repository_id: fx.X.repositoryId,
      },
    });

    for (const createdNow of [true, false]) {
      const error = await claim(
        {
          repositoryId: fx.Y.repositoryId,
          classroom: { id: fx.Y.id, git_organization: { provider: 'GITHUB' } },
          repoName: xRow.name,
          student: { id: fx.Y.studentId },
          team: null,
          providerId: xRow.provider_id,
        },
        { createdNow }
      ).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(GitRepoOwnerConflictError);
    }

    expect(await prisma.gitRepo.findUniqueOrThrow({ where: { id: xRow.id } })).toEqual(xRow);
  });

  it("student B's claim neither finds nor moves student A's row", async () => {
    const repositoryId = await newRepository();
    const studentB = { student: { id: fx.X.assistantId } };
    const a = await claim(request(repositoryId, 'lab-alice', 'a'), { createdNow: true });

    expect(await findOwnRows(request(repositoryId, 'lab-bob', 'b', studentB))).toEqual([]);
    // Even naming A's row to replace, B gets a row of its own.
    const b = await claim(request(repositoryId, 'lab-bob', 'b', studentB), {
      createdNow: true,
      replaces: { id: a.id, providerId: a.provider_id },
    });

    expect(b.id).not.toBe(a.id);
    expect(b.student_id).toBe(fx.X.assistantId);
    expect(await prisma.gitRepo.findUniqueOrThrow({ where: { id: a.id } })).toEqual(a);
    // A's repo, offered as B's, is refused.
    const error = await claim(
      { ...request(repositoryId, 'lab-alice', 'a', studentB), providerId: a.provider_id },
      { createdNow: false }
    ).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(GitRepoOwnerConflictError);
  });

  it("a team's claim neither finds nor moves a student's row, and the reverse", async () => {
    const repositoryId = await newRepository('GROUP');
    const team = { team: { id: fx.X.teamId } };
    const student = await claim(request(repositoryId, 'lab-alice', 'student'), {
      createdNow: true,
    });

    expect(await findOwnRows(request(repositoryId, 'lab-team', 'team', team))).toEqual([]);
    const teamRow = await claim(request(repositoryId, 'lab-team', 'team', team), {
      createdNow: true,
      replaces: { id: student.id, providerId: student.provider_id },
    });

    expect(teamRow.id).not.toBe(student.id);
    expect(teamRow).toMatchObject({ team_id: fx.X.teamId, student_id: null });
    expect(
      (await findOwnRows(request(repositoryId, 'lab-alice', 'student'))).map(r => r.id)
    ).toEqual([student.id]);
    expect(
      (await findOwnRows(request(repositoryId, 'lab-team', 'team', team))).map(r => r.id)
    ).toEqual([teamRow.id]);
    expect(await prisma.gitRepo.findUniqueOrThrow({ where: { id: student.id } })).toEqual(student);
  });

  it("reads both of an owner's rows from before the claim, oldest first, and only theirs", async () => {
    const repositoryId = await newRepository();
    const row = (providerId: string, name: string, createdAt: string) =>
      prisma.gitRepo.create({
        data: {
          classroom_id: fx.X.id,
          repository_id: repositoryId,
          student_id: fx.X.studentId,
          provider: 'GITHUB',
          provider_id: `${repositoryId}-${providerId}`,
          name,
          created_at: new Date(createdAt),
        },
      });
    const newer = await row('newer', 'lab-alice-2', '2026-09-02T00:00:00Z');
    const older = await row('older', 'lab-alice', '2026-09-01T00:00:00Z');
    await claim(request(repositoryId, 'lab-bob', 'bob', { student: { id: fx.X.assistantId } }), {
      createdNow: true,
    });

    const rows = await findOwnRows(request(repositoryId, 'lab-alice', 'x'));

    expect(rows.map(r => r.id)).toEqual([older.id, newer.id]);
  });

  it('setUpOnly reads only the finished repos of that repository in that classroom', async () => {
    const repositoryId = await newRepository();
    const studentB = { student: { id: fx.X.assistantId } };
    const ready = await claim(request(repositoryId, 'lab-alice', 'ready'), { createdNow: true });
    await prisma.gitRepo.update({
      where: { id: ready.id },
      data: { setup_finished_at: new Date() },
    });
    const pending = await claim(request(repositoryId, 'lab-bob', 'pending', studentB), {
      createdNow: true,
    });

    const all = await findByRepository(fx.X.slug, repositoryId);
    const setUp = await findByRepository(fx.X.slug, repositoryId, { setUpOnly: true });

    expect(all.map(r => r.id).sort()).toEqual([ready.id, pending.id].sort());
    expect(setUp.map(r => r.id)).toEqual([ready.id]);
    // Another classroom's slug reads none of them.
    expect(await findByRepository(fx.Y.slug, repositoryId, { setUpOnly: true })).toEqual([]);
  });
});
