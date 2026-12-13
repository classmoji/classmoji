/**
 * `gitRepo.claim` against a real Postgres: one repo per student or team per
 * repository, decided under the owner lock. Two runs for one owner end with
 * one row; a retry or a renamed team gets the owner's row back; a row whose
 * repo was deleted by hand before its set-up finished moves onto the new repo;
 * and classroom Y's student never takes X's repo.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import getPrisma from '@classmoji/database';
import { claim, GitRepoOwnerConflictError } from '../gitRepo.service.ts';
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
    const again = await claim(request(repositoryId, 'lab-alice', 'usual'), {
      createdNow: true,
      repoIdAt: async () => first.provider_id,
    });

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
      repoIdAt: async () => first.provider_id,
    });

    expect(renamed.id).toBe(first.id);
    expect(renamed.name).toBe('lab-old-name');
    expect(await rowsOf(repositoryId)).toHaveLength(1);
  });

  it('a row whose repo was deleted before its set-up finished moves onto the new repo', async () => {
    const repositoryId = await newRepository();
    const first = await claim(request(repositoryId, 'lab-cs52-alice', 'deleted'), {
      createdNow: true,
    });

    const healed = await claim(request(repositoryId, 'lab-alice', 'recreated'), {
      createdNow: true,
      repoIdAt: async name => (name === 'lab-cs52-alice' ? null : undefined),
    });

    expect(healed.id).toBe(first.id);
    expect(healed).toMatchObject({
      name: 'lab-alice',
      provider_id: `${repositoryId}-recreated`,
      setup_finished_at: null,
    });
    expect(await rowsOf(repositoryId)).toHaveLength(1);
  });

  it('a set-up row whose repo was recreated under its own name moves onto it, not set up', async () => {
    const repositoryId = await newRepository();
    const first = await claim(request(repositoryId, 'lab-alice', 'before'), { createdNow: true });
    await prisma.gitRepo.update({
      where: { id: first.id },
      data: { setup_finished_at: new Date() },
    });

    const healed = await claim(request(repositoryId, 'lab-alice', 'after'), {
      createdNow: true,
    });

    expect(healed).toMatchObject({
      id: first.id,
      provider_id: `${repositoryId}-after`,
      setup_finished_at: null,
    });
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
});
