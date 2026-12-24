/**
 * A report from a student repo's CI, through the real `ingest_autograde_result`
 * task and the real result service, against a REAL Postgres: the saved row,
 * the repeat of a run attempt, the per-repo budget and a token for another
 * repo.
 *
 * SAFETY: fixtures are namespaced with a fresh uuid and torn down in afterAll
 * (deleting the git organization cascades the classroom and its rows). Skipped
 * unless DATABASE_URL names a LOCAL, non-shared database.
 */

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';

vi.mock('@trigger.dev/sdk', () => ({
  AbortTaskRunError: class extends Error {},
  task: (config: object) => config,
  schedules: { task: (config: object) => config },
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  auth: { createTriggerPublicToken: vi.fn() },
  tasks: { trigger: vi.fn(async () => ({ id: 'run_integration' })) },
}));

const DATABASE_URL = process.env.DATABASE_URL ?? '';
const isLocal = /@(localhost|127\.0\.0\.1)[:/]/.test(DATABASE_URL);
const isSharedDevDb = /\/classmoji(\?|$)/.test(DATABASE_URL);
const RUN = Boolean(DATABASE_URL) && isLocal && !isSharedDevDb;

describe.skipIf(!RUN)('a CI report becomes a saved autograding result', () => {
  const tag = randomUUID().slice(0, 8);
  const SLUG = `agrade-${tag}`;
  const REPO = `agrade-${tag}/hw1-ada`;
  const pass = Buffer.from('{"status":"pass"}').toString('base64');
  const fail = Buffer.from('{"status":"fail"}').toString('base64');

  let prisma: ReturnType<(typeof import('@classmoji/database'))['default']>;
  let sign: (typeof import('@classmoji/services'))['signAutogradeRepoToken'];
  let run: (payload: Record<string, unknown>) => Promise<Record<string, unknown>>;
  let orgId: string;
  let gitRepoId: string;
  const savedSecret = process.env.AUTOGRADE_CALLBACK_SECRET;

  const report = (over: Record<string, unknown> = {}) => ({
    classroomSlug: SLUG,
    repo: REPO,
    sha: 'a'.repeat(40),
    run_id: '501',
    run_attempt: '1',
    actor: 'ada',
    token: sign(SLUG, REPO),
    results: { t1: { name: 'adds', result: pass }, t2: { name: 'subtracts', result: fail } },
    ...over,
  });
  const rows = () =>
    prisma.autogradingResult.findMany({
      where: { git_repo_id: gitRepoId },
      orderBy: { reported_at: 'asc' },
    });

  beforeAll(async () => {
    process.env.AUTOGRADE_CALLBACK_SECRET = `integration-${tag}`;
    prisma = (await import('@classmoji/database')).default();
    sign = (await import('@classmoji/services')).signAutogradeRepoToken;
    const { ingestAutogradeResultTask } = await import('../autograde.ts');
    run = payload =>
      (
        ingestAutogradeResultTask as unknown as {
          run: (p: unknown) => Promise<Record<string, unknown>>;
        }
      ).run(payload);

    const org = await prisma.gitOrganization.create({
      data: { provider: 'GITHUB', provider_id: `agrade-${tag}`, login: `agrade-${tag}` },
    });
    orgId = org.id;
    const classroom = await prisma.classroom.create({
      data: {
        slug: SLUG,
        git_org_id: org.id,
        name: `Autograde ${tag}`,
        content_namespace: SLUG,
        content_repo: `content-${SLUG}`,
      },
    });
    const repository = await prisma.repository.create({
      data: { classroom_id: classroom.id, title: 'HW1', type: 'INDIVIDUAL', template: 'hw1' },
    });
    const gitRepo = await prisma.gitRepo.create({
      data: {
        provider: 'GITHUB',
        provider_id: `agrade-${tag}`,
        name: 'hw1-ada',
        classroom_id: classroom.id,
        repository_id: repository.id,
      },
    });
    gitRepoId = gitRepo.id;
  });

  afterAll(async () => {
    if (orgId) await prisma.gitOrganization.delete({ where: { id: orgId } }).catch(() => {});
    if (savedSecret === undefined) delete process.env.AUTOGRADE_CALLBACK_SECRET;
    else process.env.AUTOGRADE_CALLBACK_SECRET = savedSecret;
  });

  it('saves the result with its counts, run and attempt', async () => {
    expect(await run(report())).toMatchObject({ ok: true, totalTests: 2, passedTests: 1 });
    const saved = await rows();
    expect(saved).toHaveLength(1);
    expect(saved[0]).toMatchObject({
      commit_sha: 'a'.repeat(40),
      run_id: '501',
      run_attempt: '1',
      conclusion: 'failure',
      total_tests: 2,
      passed_tests: 1,
      details: {
        t1: { name: 'adds', outcome: 'success' },
        t2: { name: 'subtracts', outcome: 'failure' },
      },
    });
  });

  it('skips a second report of the same run attempt', async () => {
    expect(await run(report())).toEqual({ ok: true, repeat: true });
    expect(await rows()).toHaveLength(1);
  });

  it('saves another attempt of the same run, and a report with no attempt', async () => {
    expect(await run(report({ run_attempt: '2' }))).toMatchObject({ ok: true });
    expect(await run(report({ run_attempt: undefined }))).toMatchObject({ ok: true });
    expect(await run(report({ run_attempt: undefined }))).toMatchObject({ ok: true });
    expect((await rows()).map(r => r.run_attempt)).toEqual(['1', '2', null, null]);
  });

  it("refuses another repo's token and saves nothing", async () => {
    const before = (await rows()).length;
    expect(
      await run(report({ token: sign(SLUG, `agrade-${tag}/hw1-bob`), run_attempt: '9' }))
    ).toEqual({
      ok: false,
      reason: 'invalid_token',
    });
    expect(await rows()).toHaveLength(before);
  });

  it('stops saving once the repo has reported 20 times in a minute', async () => {
    const have = (await rows()).length;
    for (let i = have; i < 20; i += 1) {
      expect(await run(report({ run_attempt: String(100 + i) }))).toMatchObject({ ok: true });
    }
    expect(await run(report({ run_attempt: '999' }))).toEqual({
      ok: false,
      reason: 'rate_limited',
    });
    expect(await rows()).toHaveLength(20);
  });
});
