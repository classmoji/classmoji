/**
 * A report from a student repo's CI, through the real ingest tasks and the
 * real report, result and inbound-event services, against a REAL Postgres.
 *
 * `ingest_autograde_result` (posted straight to Trigger.dev): the saved row,
 * the repeat of a run attempt, the per-repo budget, a token for another repo,
 * and a repo's random token, which names the repo by its stored hash and ends
 * the repo's older HMAC token and the old per-classroom one.
 *
 * A repo's report token (`reportTokenFor`, `setTokenHash`, `rotateToken`): the
 * same for two writers at once, kept by the row's id, refused once rotated,
 * and never kept again when the rotation falls between building a workflow
 * and committing it.
 *
 * `ingest_autograde_report` (a report the web app stored): the row saved from
 * the stored delivery, for the repo it was stored for.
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
  let services: typeof import('@classmoji/services');
  let sign: (typeof import('@classmoji/services'))['signAutogradeRepoToken'];
  let run: (payload: Record<string, unknown>) => Promise<Record<string, unknown>>;
  let runStored: (payload: Record<string, unknown>) => Promise<Record<string, unknown>>;
  let orgId: string;
  let gitRepoId: string;
  /** A classmate's repo in the same classroom. */
  let bobRepoId: string;
  const BOB_REPO = `agrade-${tag}/hw1-bob`;
  const storedEventIds: string[] = [];
  const savedSecret = process.env.AUTOGRADE_CALLBACK_SECRET;
  const savedLegacy = process.env.AUTOGRADE_LEGACY_TOKENS_UNTIL;
  /** A budget no test here reaches. */
  const ROOMY = { max: 1_000_000, since: new Date(0) };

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
  const rows = (repoId: string = gitRepoId) =>
    prisma.autogradingResult.findMany({
      where: { git_repo_id: repoId },
      orderBy: { reported_at: 'asc' },
    });

  beforeAll(async () => {
    process.env.AUTOGRADE_CALLBACK_SECRET = `integration-${tag}`;
    prisma = (await import('@classmoji/database')).default();
    services = await import('@classmoji/services');
    sign = services.signAutogradeRepoToken;
    const { ingestAutogradeResultTask, ingestAutogradeReportTask } =
      await import('../autograde.ts');
    run = payload =>
      (
        ingestAutogradeResultTask as unknown as {
          run: (p: unknown) => Promise<Record<string, unknown>>;
        }
      ).run(payload);
    runStored = payload =>
      (
        ingestAutogradeReportTask as unknown as {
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
    const bob = await prisma.gitRepo.create({
      data: {
        provider: 'GITHUB',
        provider_id: `agrade-${tag}-bob`,
        name: 'hw1-bob',
        classroom_id: classroom.id,
        repository_id: repository.id,
      },
    });
    bobRepoId = bob.id;
  });

  afterAll(async () => {
    if (storedEventIds.length) {
      await prisma.inboundEvent
        .deleteMany({ where: { id: { in: storedEventIds } } })
        .catch(() => {});
    }
    if (orgId) await prisma.gitOrganization.delete({ where: { id: orgId } }).catch(() => {});
    if (savedSecret === undefined) delete process.env.AUTOGRADE_CALLBACK_SECRET;
    else process.env.AUTOGRADE_CALLBACK_SECRET = savedSecret;
    if (savedLegacy === undefined) delete process.env.AUTOGRADE_LEGACY_TOKENS_UNTIL;
    else process.env.AUTOGRADE_LEGACY_TOKENS_UNTIL = savedLegacy;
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

  it('a classmate’s repo is not held to another repo’s budget', async () => {
    const bobReport = report({ repo: BOB_REPO, token: sign(SLUG, BOB_REPO) });
    expect(await run(bobReport)).toMatchObject({ ok: true, totalTests: 2 });
    expect(await rows(bobRepoId)).toHaveLength(1);
    expect(await rows()).toHaveLength(20);
  });

  it('a repo’s random token reports for that repo, whatever the report names, and ends its HMAC token', async () => {
    // The token written into the repo's workflow: it names its row.
    const built = await services.ClassmojiService.autogradeReport.reportTokenFor({
      classroomSlug: SLUG,
      repoName: 'hw1-bob',
    });
    if (!built) throw new Error('no token');
    const { token, hash } = built;
    expect(built.gitRepoId).toBe(bobRepoId);
    // What committing the repo's workflow stores, on that row.
    await expect(
      services.ClassmojiService.autogradeReport.setTokenHash(built.gitRepoId, hash)
    ).resolves.toBe(1);
    const stored = await prisma.gitRepo.findUniqueOrThrow({ where: { id: bobRepoId } });
    expect(stored.autograde_token_hash).toBe(hash);
    expect(stored.autograde_token_hash).not.toContain(token);

    // The body names ada's repo: the token decides, so bob's repo gets the row.
    expect(await run(report({ token, run_attempt: '2' }))).toMatchObject({ ok: true });
    // And a body that names nothing.
    expect(
      await run({ sha: 'b'.repeat(40), token, results: { t1: { name: 'adds', result: pass } } })
    ).toEqual({ ok: true, totalTests: 1, passedTests: 1 });
    expect((await rows(bobRepoId)).map(r => r.commit_sha)).toEqual([
      'a'.repeat(40),
      'a'.repeat(40),
      'b'.repeat(40),
    ]);
    expect(await rows()).toHaveLength(20);

    // The HMAC token that worked a moment ago is now refused.
    expect(
      await run(report({ repo: BOB_REPO, token: sign(SLUG, BOB_REPO), run_attempt: '3' }))
    ).toEqual({ ok: false, reason: 'invalid_token' });
    expect(await rows(bobRepoId)).toHaveLength(3);
  });

  it('refuses a random token no repo holds, and a replaced one', async () => {
    const before = (await rows(bobRepoId)).length;
    const old = await prisma.gitRepo.findUniqueOrThrow({ where: { id: bobRepoId } });
    expect(
      await run(report({ repo: BOB_REPO, token: services.mintAutogradeReportToken().token }))
    ).toEqual({ ok: false, reason: 'invalid_token' });

    // The token is rotated and the workflow written again: the token before
    // it stops working.
    const where = { classroomSlug: SLUG, repoName: 'hw1-bob' };
    const replaced = await services.ClassmojiService.autogradeReport.reportTokenFor(where);
    if (!replaced) throw new Error('no token');
    expect(replaced.hash).toBe(old.autograde_token_hash);
    await services.ClassmojiService.autogradeReport.rotateToken(bobRepoId);
    const current = await services.ClassmojiService.autogradeReport.reportTokenFor(where);
    if (!current) throw new Error('no token');
    await expect(
      services.ClassmojiService.autogradeReport.setTokenHash(bobRepoId, current.hash)
    ).resolves.toBe(1);
    expect(old.autograde_token_hash).not.toBe(current.hash);
    expect(await run(report({ token: replaced.token, run_attempt: '4' }))).toEqual({
      ok: false,
      reason: 'invalid_token',
    });
    expect(await rows(bobRepoId)).toHaveLength(before);
    expect(await run(report({ token: current.token, run_attempt: '4' }))).toMatchObject({
      ok: true,
    });
    expect(await rows(bobRepoId)).toHaveLength(before + 1);
  });

  it('no two repos can hold the same token hash', async () => {
    const bob = await prisma.gitRepo.findUniqueOrThrow({ where: { id: bobRepoId } });

    await expect(
      prisma.gitRepo.update({
        where: { id: gitRepoId },
        data: { autograde_token_hash: bob.autograde_token_hash },
      })
    ).rejects.toMatchObject({ code: 'P2002' });
    // Any number of repos may have none.
    const ada = await prisma.gitRepo.findUniqueOrThrow({ where: { id: gitRepoId } });
    expect(ada.autograde_token_hash).toBeNull();
  });

  it('setTokenHash keeps nothing for an id with no row, a hash that is not the row’s token’s, or a row with no salt', async () => {
    const { setTokenHash } = services.ClassmojiService.autogradeReport;
    const bob = await prisma.gitRepo.findUniqueOrThrow({ where: { id: bobRepoId } });
    const ada = await prisma.gitRepo.findUniqueOrThrow({ where: { id: gitRepoId } });
    expect(ada.autograde_token_salt).toBeNull();

    await expect(setTokenHash(randomUUID(), bob.autograde_token_hash as string)).resolves.toBe(0);
    // A random token's hash, and ada's own token's hash, on bob's row.
    await expect(setTokenHash(bobRepoId, services.mintAutogradeReportToken().hash)).resolves.toBe(
      0
    );
    await expect(setTokenHash(bobRepoId, 'f'.repeat(64))).resolves.toBe(0);
    // No workflow was ever built for ada's repo: nothing to check a hash against.
    await expect(setTokenHash(gitRepoId, 'f'.repeat(64))).resolves.toBe(0);

    await expect(prisma.gitRepo.findUniqueOrThrow({ where: { id: bobRepoId } })).resolves.toEqual(
      bob
    );
    await expect(prisma.gitRepo.findUniqueOrThrow({ where: { id: gitRepoId } })).resolves.toEqual(
      ada
    );
  });

  describe('a repo’s report token (reportTokenFor, setTokenHash, rotateToken)', () => {
    const report$ = () => services.ClassmojiService.autogradeReport;
    /** A repo of the classroom with no token, salt or reports yet. */
    const freshRepo = async (name: string) => {
      const ada = await prisma.gitRepo.findUniqueOrThrow({ where: { id: gitRepoId } });
      const repo = await prisma.gitRepo.create({
        data: {
          provider: 'GITHUB',
          provider_id: `agrade-${tag}-${name}`,
          name,
          classroom_id: ada.classroom_id,
          repository_id: ada.repository_id,
        },
      });
      expect(repo.autograde_token_salt).toBeNull();
      return repo.id;
    };
    const fromRepo = (name: string, token: string, attempt: string) =>
      run(report({ repo: `agrade-${tag}/${name}`, token, run_id: '800', run_attempt: attempt }));

    it('gives two writers at once the same token for a repo that had none, and keeps one salt', async () => {
      const id = await freshRepo('hw1-fresh');
      const where = { classroomSlug: SLUG, repoName: 'hw1-fresh' };

      const answers = await Promise.all(
        Array.from({ length: 12 }, () => report$().reportTokenFor(where))
      );

      expect(answers[0]?.token).toMatch(/^cmag_[A-Za-z0-9_-]{43}$/);
      expect(new Set(answers.map(answer => answer?.token)).size).toBe(1);
      expect(new Set(answers.map(answer => answer?.hash)).size).toBe(1);
      const row = await prisma.gitRepo.findUniqueOrThrow({ where: { id } });
      expect(row.autograde_token_salt).toMatch(/^[0-9a-f]{32}$/);
      expect(answers[0]).toEqual({
        gitRepoId: id,
        ...services.autogradeReportToken(id, row.autograde_token_salt as string),
      });
      // Later writers get it too, and nothing is stored as the repo's hash yet.
      await expect(report$().reportTokenFor(where)).resolves.toEqual(answers[0]);
      expect(row.autograde_token_hash).toBeNull();
    });

    it('is null for a repo of that name in no such classroom', async () => {
      await expect(
        report$().reportTokenFor({ classroomSlug: `no-such-${tag}`, repoName: 'hw1-fresh' })
      ).resolves.toBeNull();
    });

    it('reports for its repo once its hash is stored, until it is rotated', async () => {
      const id = await freshRepo('hw1-rotate');
      const where = { classroomSlug: SLUG, repoName: 'hw1-rotate' };
      const hmac = sign(SLUG, `agrade-${tag}/hw1-rotate`);
      const first = await report$().reportTokenFor(where);
      if (!first) throw new Error('no token');
      await expect(report$().setTokenHash(first.gitRepoId, first.hash)).resolves.toBe(1);

      expect(await fromRepo('hw1-rotate', first.token, '1')).toMatchObject({ ok: true });
      expect(await rows(id)).toHaveLength(1);

      await report$().rotateToken(id);

      const rotated = await prisma.gitRepo.findUniqueOrThrow({ where: { id } });
      expect(rotated.autograde_token_hash).not.toBe(first.hash);
      // The token in the repo's file is refused, and so is the older HMAC one.
      expect(await fromRepo('hw1-rotate', first.token, '2')).toEqual({
        ok: false,
        reason: 'invalid_token',
      });
      expect(await fromRepo('hw1-rotate', hmac, '2')).toEqual({
        ok: false,
        reason: 'invalid_token',
      });
      expect(await rows(id)).toHaveLength(1);

      // The next workflow written carries the new token: its hash is already stored.
      const second = await report$().reportTokenFor(where);
      expect(second?.token).not.toBe(first.token);
      expect(second?.hash).toBe(rotated.autograde_token_hash);
      expect(await fromRepo('hw1-rotate', second?.token as string, '2')).toMatchObject({
        ok: true,
      });
      expect(await rows(id)).toHaveLength(2);
    });

    /** One test: a workflow with no tests reports nothing, so it holds no token. */
    const TESTS = [{ name: 'adds', method: 'COMMAND' as const, run_command: 'true' }];

    it('a token rotated between building the workflow and committing it stays refused, and the new hash stays', async () => {
      const id = await freshRepo('hw1-raced');
      const savedCallback = process.env.AUTOGRADE_CALLBACK_URL;
      process.env.AUTOGRADE_CALLBACK_URL = 'https://app.example.test/api/autograde';
      try {
        // The fan-out builds the workflow: its token, and the row and hash to keep.
        const { buildClassroomWorkflowYaml } = await import('../autograde.ts');
        const built = await buildClassroomWorkflowYaml(TESTS, SLUG, 'hw1-raced');
        const [token] = built.yaml.match(/cmag_[A-Za-z0-9_-]{43}/) ?? [];
        if (!token || !built.reportToken) throw new Error('no token in the workflow');
        expect(built.reportToken).toEqual({
          gitRepoId: id,
          hash: services.hashAutogradeReportToken(token),
        });

        // An instructor revokes the repo's token before the commit run gets to it.
        await report$().rotateToken(id);
        const rotated = await prisma.gitRepo.findUniqueOrThrow({ where: { id } });
        expect(rotated.autograde_token_hash).not.toBe(built.reportToken.hash);

        // The commit run lands the stale file and asks to keep its hash.
        await expect(
          report$().setTokenHash(built.reportToken.gitRepoId, built.reportToken.hash)
        ).resolves.toBe(0);

        // Nothing changed: the rotation's hash and salt are still the row's.
        await expect(prisma.gitRepo.findUniqueOrThrow({ where: { id } })).resolves.toEqual(rotated);
        expect(await fromRepo('hw1-raced', token, '1')).toEqual({
          ok: false,
          reason: 'invalid_token',
        });
        expect(await rows(id)).toHaveLength(0);

        // The workflow written after the rotation carries the token it stored.
        const next = await buildClassroomWorkflowYaml(TESTS, SLUG, 'hw1-raced');
        const [current] = next.yaml.match(/cmag_[A-Za-z0-9_-]{43}/) ?? [];
        expect(current).not.toBe(token);
        expect(next.reportToken).toEqual({ gitRepoId: id, hash: rotated.autograde_token_hash });
        await expect(report$().setTokenHash(id, next.reportToken?.hash as string)).resolves.toBe(1);
        expect(await fromRepo('hw1-raced', current as string, '1')).toMatchObject({ ok: true });
        // And the stale one is still refused.
        expect(await fromRepo('hw1-raced', token, '2')).toEqual({
          ok: false,
          reason: 'invalid_token',
        });
        expect(await rows(id)).toHaveLength(1);
      } finally {
        if (savedCallback === undefined) delete process.env.AUTOGRADE_CALLBACK_URL;
        else process.env.AUTOGRADE_CALLBACK_URL = savedCallback;
      }
    });

    it('builds a workflow with nothing to keep for a repo Classmoji has no row for', async () => {
      const savedCallback = process.env.AUTOGRADE_CALLBACK_URL;
      process.env.AUTOGRADE_CALLBACK_URL = 'https://app.example.test/api/autograde';
      try {
        const { buildClassroomWorkflowYaml } = await import('../autograde.ts');
        const built = await buildClassroomWorkflowYaml(TESTS, SLUG, `hw1-nobody-${tag}`);

        expect(built.reportToken).toBeNull();
        const [token] = built.yaml.match(/cmag_[A-Za-z0-9_-]{43}/) ?? [];
        expect(token).toMatch(/^cmag_/);
        expect(await fromRepo(`hw1-nobody-${tag}`, token as string, '1')).toEqual({
          ok: false,
          reason: 'invalid_token',
        });
      } finally {
        if (savedCallback === undefined) delete process.env.AUTOGRADE_CALLBACK_URL;
        else process.env.AUTOGRADE_CALLBACK_URL = savedCallback;
      }
    });

    it('the old per-classroom token is refused for a repo with a token of its own, and still taken for one without', async () => {
      process.env.AUTOGRADE_LEGACY_TOKENS_UNTIL = new Date(Date.now() + 86_400_000).toISOString();
      try {
        const legacy = services.signAutogradeCallbackToken(SLUG);
        const without = await freshRepo('hw1-legacy');
        // hw1-rotate has a stored hash from the test above.
        expect(await fromRepo('hw1-rotate', legacy, '7')).toEqual({
          ok: false,
          reason: 'invalid_token',
        });
        expect(await fromRepo('hw1-legacy', legacy, '7')).toMatchObject({ ok: true });
        expect(await rows(without)).toHaveLength(1);
      } finally {
        delete process.env.AUTOGRADE_LEGACY_TOKENS_UNTIL;
      }
    });
  });

  describe('a report the web app stored (ingest_autograde_report)', () => {
    /** Store a report for a repo the way `POST /api/autograde` does. */
    const store = async (repoId: string, over: Record<string, unknown> = {}) => {
      const payload = {
        sha: 'c'.repeat(40),
        run_id: '700',
        run_attempt: '1',
        results: { t1: { name: 'adds', result: pass }, t2: { name: 'subtracts', result: pass } },
        ...over,
      };
      const accepted = await services.ClassmojiService.inboundEvent.accept(
        {
          source: 'autograde',
          scopeId: repoId,
          dedupKey: `${payload.sha}:${payload.run_id}:${payload.run_attempt}`,
          payload: payload as never,
        },
        ROOMY
      );
      if (accepted.limited) throw new Error('unexpectedly limited');
      storedEventIds.push(accepted.id);
      return accepted;
    };

    it('saves the stored report for the repo it was stored for, past that repo’s ingest budget', async () => {
      // ada's repo already reported 20 times this minute through the other
      // task; the web app holds its own budget before storing.
      const { id, duplicate } = await store(gitRepoId);
      expect(duplicate).toBe(false);

      expect(await runStored({ eventId: id })).toEqual({
        ok: true,
        totalTests: 2,
        passedTests: 2,
      });

      const saved = (await rows()).at(-1);
      expect(saved).toMatchObject({
        commit_sha: 'c'.repeat(40),
        run_id: '700',
        run_attempt: '1',
        conclusion: 'success',
        total_tests: 2,
        passed_tests: 2,
        details: {
          t1: { name: 'adds', outcome: 'success' },
          t2: { name: 'subtracts', outcome: 'success' },
        },
      });
      expect(await rows()).toHaveLength(21);
    });

    it('a second run of the same stored report is a repeat', async () => {
      const { id, duplicate } = await store(gitRepoId);
      // The workflow's retry of its post is stored once.
      expect(duplicate).toBe(true);

      expect(await runStored({ eventId: id })).toEqual({ ok: true, repeat: true });
      expect(await rows()).toHaveLength(21);
    });

    it('saves each repo’s report for its own repo', async () => {
      const before = (await rows(bobRepoId)).length;
      const { id } = await store(bobRepoId);

      expect(await runStored({ eventId: id })).toMatchObject({ ok: true, totalTests: 2 });

      expect(await rows(bobRepoId)).toHaveLength(before + 1);
      expect(await rows()).toHaveLength(21);
    });

    it('saves nothing for an id with no stored report, or a stored Gitlab delivery', async () => {
      expect(await runStored({ eventId: randomUUID() })).toEqual({
        ok: false,
        reason: 'not_found',
      });

      const gitlab = await services.ClassmojiService.inboundEvent.accept(
        {
          source: 'gitlab',
          // Even one whose scope is a repo's id and whose body is shaped like a report.
          scopeId: gitRepoId,
          dedupKey: `delivery-${tag}`,
          event: 'Push Hook',
          payload: { sha: 'd'.repeat(40), run_id: '1', run_attempt: '1', results: {} },
        },
        ROOMY
      );
      if (gitlab.limited) throw new Error('unexpectedly limited');
      storedEventIds.push(gitlab.id);
      expect(await runStored({ eventId: gitlab.id })).toEqual({ ok: false, reason: 'not_found' });
      expect(await rows()).toHaveLength(21);
    });

    it('answers repo_not_found for a report whose repo was deleted after it was stored', async () => {
      const gone = await prisma.gitRepo.create({
        data: {
          provider: 'GITHUB',
          provider_id: `agrade-${tag}-gone`,
          name: 'hw1-gone',
          classroom_id: (await prisma.gitRepo.findUniqueOrThrow({ where: { id: gitRepoId } }))
            .classroom_id,
          repository_id: (await prisma.gitRepo.findUniqueOrThrow({ where: { id: gitRepoId } }))
            .repository_id,
        },
      });
      const { id } = await store(gone.id);
      await prisma.gitRepo.delete({ where: { id: gone.id } });

      expect(await runStored({ eventId: id })).toEqual({ ok: false, reason: 'repo_not_found' });
    });
  });
});
