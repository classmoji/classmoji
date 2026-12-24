import { task, logger, auth } from '@trigger.dev/sdk';
import { retryOnGitBlip } from '../helpers/gitRetry.ts';
import { retryOnDatabaseBlip } from '../helpers/databaseRetry.ts';
import getPrisma from '@classmoji/database';
import { repoNamespace } from '@classmoji/utils';
import {
  ClassmojiService,
  getGitProvider,
  generateClassroomWorkflow,
  generateGitlabCi,
  mintAutogradeReportToken,
  verifyAutogradeCallbackToken,
  type GitProvider,
  type WorkflowTestInput,
} from '@classmoji/services';
import {
  isAutogradeResults,
  isCommitSha,
  runNumber,
  AUTOGRADE_MAX_REPORTS_PER_WINDOW,
  AUTOGRADE_REPORT_WINDOW_MS,
} from '@classmoji/services/autograde-report';

const WORKFLOW_PATH = '.github/workflows/classroom.yml';
/** GitLab runs CI from the project's root `.gitlab-ci.yml`. */
const GITLAB_CI_PATH = '.gitlab-ci.yml';

const workflowPath = (provider?: string | null) =>
  provider === 'GITLAB' ? GITLAB_CI_PATH : WORKFLOW_PATH;
const COMMIT_MESSAGE = 'Add/update Classmoji autograding workflow';

// Results are reported by triggering this task via Trigger.dev's public REST
// API (reachable from GitHub Actions; routes to the dev/deployed worker).
const INGEST_TASK_ID = 'ingest_autograde_result';

/**
 * The Trigger.dev API address that GitHub Actions can reach.
 *
 * Deliberately NOT `TRIGGER_API_URL`: inside a deployed worker the platform
 * sets that to its own internal address (platform.internal.trigger.dev:44330),
 * which is what the SDK should talk to but which does not exist from the
 * public internet. Shipping it into a student's workflow made every report
 * step fail silently (issue #391). Self-hosters set TRIGGER_PUBLIC_API_URL to
 * their public Trigger URL; everyone else gets the cloud.
 */
export function publicTriggerApiBase(env: NodeJS.ProcessEnv = process.env): string {
  const base = (env.TRIGGER_PUBLIC_API_URL || 'https://api.trigger.dev').replace(/\/+$/, '');
  let host: string;
  try {
    host = new URL(base).hostname;
  } catch {
    throw new Error(`TRIGGER_PUBLIC_API_URL is not a URL: ${base}`);
  }
  if (host.includes('.internal.') || host === 'localhost' || host.startsWith('127.')) {
    throw new Error(
      `TRIGGER_PUBLIC_API_URL must be reachable from GitHub Actions; got ${base}. ` +
        'Set it to your public Trigger.dev URL (https://api.trigger.dev for the cloud).'
    );
  }
  return base;
}

/**
 * Where student CI posts results: the web app's /api/autograde route
 * (AUTOGRADE_CALLBACK_URL), which checks the repo's token before starting the
 * ingest task, so workflows carry no Trigger credentials. Null when unset:
 * workflows then post straight to Trigger with a task-scoped token, as before.
 */
export function autogradeCallbackUrl(env: NodeJS.ProcessEnv = process.env): string | null {
  const url = (env.AUTOGRADE_CALLBACK_URL || '').trim();
  if (!url) return null;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error(`AUTOGRADE_CALLBACK_URL is not a URL: ${url}`);
  }
  if (env.NODE_ENV === 'production' && parsed.protocol !== 'https:') {
    throw new Error(`AUTOGRADE_CALLBACK_URL must be https in production; got ${url}`);
  }
  return url;
}

type GitOrganizationLike = Parameters<typeof getGitProvider>[0];

/**
 * Gitlab: true when no CI runner can pick up pipelines under `owner`, so a
 * committed .gitlab-ci.yml would only leave pipelines pending forever. Only a
 * definite "none" counts; offline or unknown still provisions.
 */
async function gitlabHasNoRunner(
  gitOrganization: GitOrganizationLike,
  owner: string
): Promise<boolean> {
  if ((gitOrganization as { provider?: string }).provider !== 'GITLAB') return false;
  try {
    const provider = getGitProvider(gitOrganization) as unknown as {
      ciRunnerAvailability(group: string): Promise<string>;
    };
    return (await provider.ciRunnerAvailability(owner)) === 'none';
  } catch {
    return false;
  }
}

/** Commit the workflow, turning the App-permission 403 into an actionable error. */
export async function commitWorkflow(
  gitProvider: GitProvider,
  owner: string,
  repo: string,
  yaml: string,
  provider: string = 'GITHUB'
): Promise<void> {
  try {
    await gitProvider.putFile(owner, repo, workflowPath(provider), yaml, COMMIT_MESSAGE);
  } catch (error: unknown) {
    const status = (error as { status?: number })?.status;
    if (status === 403) {
      throw new Error(
        `GitHub refused to write ${WORKFLOW_PATH} to ${owner}/${repo}. The Classmoji app ` +
          `likely needs the "workflows" permission — re-authorize Classmoji for the "${owner}" org.`
      );
    }
    throw error;
  }
}

/**
 * A Trigger token that can only start the ingest task, reusable for a year.
 * Minted only when AUTOGRADE_CALLBACK_URL is unset: with it set, workflows post
 * to the web app and carry no Trigger credential, and nothing calls this.
 *
 * Signed here with the environment's secret key, on purpose. Inside a deployed
 * task the SDK otherwise has the server mint public tokens with the run's own
 * token, and the server refuses lifetimes over 30 days, so this year-long token
 * could not be minted. A credential passed explicitly is used as given (the
 * SDK skips its run-token selection), so the token is signed locally.
 */
async function mintIngestTriggerToken(): Promise<string> {
  const secretKey = process.env.TRIGGER_SECRET_KEY;
  if (!secretKey) {
    throw new Error('TRIGGER_SECRET_KEY is not set, so the autograding token cannot be signed');
  }
  // multipleUse: trigger tokens are one-time-use by default — but this token is
  // committed into the workflow and used on every push, so it must be reusable.
  return await auth.withAuth({ accessToken: secretKey }, () =>
    auth.createTriggerPublicToken(INGEST_TASK_ID, {
      expirationTime: '1y',
      multipleUse: true,
    })
  );
}

/**
 * Build the workflow for one repo of this classroom. It carries the repo's
 * own report token, so the student who can read it can't report results for a
 * classmate's repo. The token is derived from the repo's row
 * (`autogradeReport.reportTokenFor`), so building twice gives the same file.
 * Only the token's hash is kept: once the workflow is committed, store
 * it on the repo (`saveReportTokenHash`, with the `reportToken` returned
 * here). A repo Classmoji has no row for gets a token nothing accepts.
 * Shared by the provision task and repo creation so both emit a current
 * workflow.
 */
export async function buildClassroomWorkflowYaml(
  tests: WorkflowTestInput[],
  classroomSlug: string,
  repoName: string,
  provider: string = 'GITHUB',
  triggerToken?: string
): Promise<{ yaml: string; reportToken: ReportTokenRef | null }> {
  const generate = provider === 'GITLAB' ? generateGitlabCi : generateClassroomWorkflow;
  const callback = autogradeCallbackUrl();
  const own = await ClassmojiService.autogradeReport.reportTokenFor({ classroomSlug, repoName });
  if (!own) {
    logger.warn('autograde: no repo row to keep the report token on', { classroomSlug, repoName });
  }
  const token = own?.token ?? mintAutogradeReportToken().token;
  const yaml = generate(tests, {
    triggerUrl: callback ?? `${publicTriggerApiBase()}/api/v1/tasks/${INGEST_TASK_ID}/trigger`,
    triggerToken: callback ? null : (triggerToken ?? (await mintIngestTriggerToken())),
    classroomSlug,
    hmacToken: token,
  });
  return { yaml, reportToken: own ? { gitRepoId: own.gitRepoId, hash: own.hash } : null };
}

/** Which repo row a built workflow's token belongs to, and the token's hash. */
interface ReportTokenRef {
  gitRepoId: string;
  hash: string;
}

/** After a workflow is committed: keep its token's hash on the repo. */
async function saveReportTokenHash({ gitRepoId, hash }: ReportTokenRef): Promise<void> {
  // The file is already committed: without the hash its reports are refused,
  // so a database blip here is worth a few tries before failing the run.
  let updated = 0;
  for (let attempt = 1; ; attempt += 1) {
    try {
      updated = await ClassmojiService.autogradeReport.setTokenHash(gitRepoId, hash);
      break;
    } catch (error: unknown) {
      if (attempt >= 3) throw error;
      await new Promise(resolve => setTimeout(resolve, attempt * 500));
    }
  }
  if (!updated) {
    logger.warn('autograde: report token not kept (repo gone, or its token was rotated)', {
      gitRepoId,
    });
  }
}

/**
 * Provision the autograding workflow into one repo, if its Repository has tests.
 * Best-effort — never throws, so it can't break the repo-creation flow. Called
 * when a student repo is created so every repo gets the workflow without relying
 * on template inheritance (which would couple repo creation to the App's
 * `workflows` permission via the template clone+push).
 */
export async function provisionAutogradeWorkflowForRepo(params: {
  repositoryId: string;
  repoName: string;
  classroomSlug: string;
  gitOrganization: GitOrganizationLike;
  /** Where the repo lives: the org on Github, the class subgroup on GitLab. */
  repoOwner?: string | null;
}): Promise<void> {
  const login = params.repoOwner || (params.gitOrganization as { login?: string | null }).login;
  if (!login) return;
  const provider = (params.gitOrganization as { provider?: string }).provider ?? 'GITHUB';
  try {
    const tests = await ClassmojiService.autogradingTest.findByRepositoryId(params.repositoryId);
    if (!tests.length) return;
    if (await gitlabHasNoRunner(params.gitOrganization, login)) {
      logger.warn('autograde: no Gitlab CI runner for this class; workflow not added', {
        repoName: params.repoName,
      });
      return;
    }
    const { yaml, reportToken } = await buildClassroomWorkflowYaml(
      tests as WorkflowTestInput[],
      params.classroomSlug,
      params.repoName,
      provider
    );
    const gitProvider = getGitProvider(params.gitOrganization);
    await commitWorkflow(gitProvider, login, params.repoName, yaml, provider);
    if (reportToken) await saveReportTokenHash(reportToken);
  } catch (error) {
    logger.error('autograde: failed to provision workflow on new repo', {
      error,
      repoName: params.repoName,
    });
  }
}

interface ProvisionPayload {
  repositoryId: string;
  classroomSlug: string;
}

/**
 * Re-provision the autograding workflow to all EXISTING student repos for a
 * Repository (e.g. after the instructor edits the tests). New repos get the
 * workflow at creation time instead (see `provisionAutogradeWorkflowForRepo`).
 * Keeps the id `dispatch_autograde_workflow` so the webapp Autograde button keeps
 * working.
 */
export const provisionAutogradeWorkflowTask = task({
  id: 'dispatch_autograde_workflow',
  // Safe to repeat: a repo's workflow carries the same report token each
  // time, and the token's hash is stored once the file is committed.
  ...retryOnGitBlip,
  run: async (
    { repositoryId, classroomSlug }: ProvisionPayload,
    { ctx }: { ctx: { run: { tags?: string[] } } }
  ) => {
    const repository = await getPrisma().repository.findUnique({
      where: { id: repositoryId },
      include: {
        classroom: { include: { git_organization: true } },
        autograding_tests: { orderBy: { position: 'asc' } },
      },
    });

    if (!repository) throw new Error(`Repository not found: ${repositoryId}`);
    const gitOrganization = repository.classroom.git_organization;
    const orgLogin = gitOrganization?.login;
    if (!gitOrganization || !orgLogin) {
      throw new Error(`Git organization missing for classroom ${classroomSlug}`);
    }

    const tests = repository.autograding_tests as WorkflowTestInput[];
    // GitLab student projects live in the class subgroup's `projects`.
    const owner = repoNamespace(repository.classroom) || orgLogin;
    if (await gitlabHasNoRunner(gitOrganization, owner)) {
      logger.warn('autograde: no Gitlab CI runner for this class; workflows not added', {
        classroomSlug,
        repositoryId,
      });
      return { testCount: tests.length, repoCount: 0, skipped: 'no_gitlab_runner' as const };
    }
    const triggerToken = autogradeCallbackUrl() ? undefined : await mintIngestTriggerToken();

    // Fan out to existing student repos. We deliberately do NOT write the
    // workflow to the template repo: that would make every future repo-creation
    // push include a workflow file and couple repo creation to the App's
    // `workflows` permission. New repos are handled at creation time instead,
    // which is also where a repo still being set up gets its workflow.
    const studentRepos = await getPrisma().gitRepo.findMany({
      where: {
        classroom: { slug: classroomSlug },
        repository_id: repositoryId,
        ...ClassmojiService.gitRepo.SET_UP_REPO_WHERE,
      },
      select: { name: true },
    });

    if (studentRepos.length) {
      // One workflow per repo: each carries its own repo's report token.
      const payloads = await Promise.all(
        studentRepos.map(async repo => ({
          payload: {
            gitOrganization,
            repoName: repo.name,
            owner,
            ...(await buildClassroomWorkflowYaml(
              tests,
              classroomSlug,
              repo.name,
              gitOrganization.provider,
              triggerToken
            )),
          },
          // The session tag, so the instructor's callout counts each repo.
          options: { concurrencyKey: classroomSlug, tags: ctx.run.tags },
        }))
      );
      await commitAutogradeWorkflowToRepoTask.batchTriggerAndWait(payloads);
    }

    return { testCount: tests.length, repoCount: studentRepos.length };
  },
});

interface CommitToRepoPayload {
  gitOrganization: GitOrganizationLike & { login: string };
  repoName: string;
  yaml: string;
  /** The repo's namespace when it isn't the org itself (a GitLab class subgroup). */
  owner?: string;
  /** The report token in `yaml`: its hash is kept once the file is committed. */
  reportToken?: ReportTokenRef | null;
}

/** Commit the generated workflow into a single student repo. */
export const commitAutogradeWorkflowToRepoTask = task({
  id: 'gh-commit_autograde_workflow',
  queue: { concurrencyLimit: 6 },
  // A missing `workflows` permission (403) is not a blip and still fails once.
  ...retryOnGitBlip,
  run: async ({ gitOrganization, repoName, yaml, owner, reportToken }: CommitToRepoPayload) => {
    const gitProvider = getGitProvider(gitOrganization);
    await commitWorkflow(
      gitProvider,
      owner || gitOrganization.login,
      repoName,
      yaml,
      gitOrganization.provider
    );
    if (reportToken) await saveReportTokenHash(reportToken);
    return { repoName };
  },
});

interface IngestPayload {
  classroomSlug: string;
  repo: string; // "owner/name"
  sha: string;
  run_id?: string;
  /** Which attempt of the run reports (workflows provisioned before it send none). */
  run_attempt?: string;
  actor?: string;
  token?: string;
  results?: Record<string, { name?: string; result?: string }>;
}

/**
 * Give every repo in a classroom its own callback token by re-provisioning
 * each repository's workflow (bot commits, which never count as submissions).
 * Once a day per classroom at most, however many old workflows report.
 */
async function reprovisionLegacyClassroom(classroomId: string, classroomSlug: string) {
  const repositories = await getPrisma().repository.findMany({
    where: { classroom_id: classroomId, autograding_tests: { some: {} } },
    select: { id: true },
  });
  const day = new Date().toISOString().slice(0, 10);
  for (const repository of repositories) {
    try {
      await provisionAutogradeWorkflowTask.trigger(
        { repositoryId: repository.id, classroomSlug },
        { idempotencyKey: `autograde-legacy-${repository.id}-${day}` }
      );
    } catch (error: unknown) {
      logger.warn('autograde ingest: could not re-provision a legacy workflow', {
        repositoryId: repository.id,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  logger.info('autograde ingest: legacy classroom token seen; re-provisioning', {
    classroomSlug,
    repositories: repositories.length,
  });
}

/**
 * One-off, for rollouts: re-provision the autograding workflow of every
 * repository that has tests, so each student repo gets its own callback token
 * (and posts to AUTOGRADE_CALLBACK_URL when set). Archived classrooms
 * included: their repos still run CI. Idempotent; commits are the Classmoji
 * bot's, which never count as submissions. It only starts one run per
 * repository: the work is done when those runs have finished.
 */
export const reprovisionAllAutogradingTask = task({
  id: 'autograde-reprovision-all',
  // Run by hand from the dashboard; whoever runs it re-runs it.
  retry: { maxAttempts: 1 },
  run: async () => {
    const repositories = await getPrisma().repository.findMany({
      where: { autograding_tests: { some: {} } },
      select: { id: true, classroom: { select: { slug: true } } },
    });
    for (const repository of repositories) {
      await provisionAutogradeWorkflowTask.trigger(
        { repositoryId: repository.id, classroomSlug: repository.classroom.slug },
        { concurrencyKey: repository.classroom.slug }
      );
    }
    logger.info('autograde: re-provisioning every repository with tests', {
      repositories: repositories.length,
    });
    return { repositories: repositories.length };
  },
});

/**
 * A report posted straight to Trigger.dev's API by a workflow written while
 * AUTOGRADE_CALLBACK_URL was unset (it holds a token that can start only this
 * task). Reports that go through the web app are saved by
 * `ingest_autograde_report` instead. The id, the payload and the token check
 * stay as they are: student repos call this.
 */
export const ingestAutogradeResultTask = task({
  id: INGEST_TASK_ID,
  // Github Actions reports each result once; a database blip used to drop it.
  ...retryOnDatabaseBlip,
  run: async (payload: IngestPayload) => {
    const { classroomSlug, repo, sha, run_id, run_attempt, token, results } = payload;

    // The token must be THIS repo's own. Github repos provisioned before
    // per-repo tokens still carry the old per-classroom one (Gitlab never
    // had it): accepted, but it also re-provisions the whole classroom so
    // every repo gets its own token and the shared one stops mattering.
    const reporter = await ClassmojiService.autogradeReport.resolveReporter({
      token,
      classroomSlug,
      repo,
    });
    let gitRepoId = reporter?.gitRepoId ?? null;
    if (!gitRepoId) {
      const classroom =
        typeof classroomSlug === 'string'
          ? await getPrisma().classroom.findUnique({
              where: { slug: classroomSlug },
              select: { id: true, git_organization: { select: { provider: true } } },
            })
          : null;
      // Only while AUTOGRADE_LEGACY_TOKENS_UNTIL (an ISO date) is ahead: that
      // token lets anyone who read it report for every repo in the class, so
      // it is a rollout bridge, not a standing exception. Run the
      // `autograde-reprovision-all` task to hand every repo its own token.
      const legacyUntil = Date.parse(process.env.AUTOGRADE_LEGACY_TOKENS_UNTIL ?? '');
      const legacyToken =
        legacyUntil > Date.now() &&
        classroom?.git_organization?.provider === 'GITHUB' &&
        typeof token === 'string' &&
        verifyAutogradeCallbackToken(classroomSlug, token, { allowLegacyClassroomToken: true });
      if (!legacyToken || !classroom) {
        logger.warn('autograde ingest: invalid token', { classroomSlug, repo });
        return { ok: false, reason: 'invalid_token' };
      }
      const repoName = typeof repo === 'string' ? repo.split('/').pop() : undefined;
      const gitRepo = repoName
        ? await getPrisma().gitRepo.findFirst({
            where: { name: repoName, classroom_id: classroom.id },
            select: { id: true, autograde_token_hash: true },
          })
        : null;
      if (!gitRepo) {
        logger.warn('autograde ingest: repo not found', { repo, classroomSlug });
        return { ok: false, reason: 'repo_not_found' };
      }
      // A repo whose workflow was rewritten reports with its own token only.
      if (gitRepo.autograde_token_hash) {
        logger.warn('autograde ingest: invalid token', { classroomSlug, repo });
        return { ok: false, reason: 'invalid_token' };
      }
      await reprovisionLegacyClassroom(classroom.id, classroomSlug);
      gitRepoId = gitRepo.id;
    }

    if (!sha || !results) {
      return { ok: false, reason: 'missing_fields' };
    }
    // Written by the student's CI, and reachable without the web app's
    // checks: keep only the shape a workflow sends. The run id ends up in a
    // link and all three in an index.
    const runId = runNumber(run_id);
    const runAttempt = runNumber(run_attempt);
    if (
      !isCommitSha(sha) ||
      runId === undefined ||
      runAttempt === undefined ||
      !isAutogradeResults(results)
    ) {
      logger.warn('autograde ingest: malformed report', { classroomSlug, repo });
      return { ok: false, reason: 'malformed_report' };
    }

    // A repeat is answered before the budget: it writes nothing.
    if (runId && runAttempt) {
      const repeat = await getPrisma().autogradingResult.findFirst({
        where: { git_repo_id: gitRepoId, commit_sha: sha, run_id: runId, run_attempt: runAttempt },
        select: { id: true },
      });
      if (repeat) return { ok: true, repeat: true };
    }

    // A repo's CI reports a handful of times a push. Past the budget the
    // report is dropped: the token is in the student's own workflow file, so
    // nothing else bounds how often it is posted here.
    const recent = await getPrisma().autogradingResult.count({
      where: {
        git_repo_id: gitRepoId,
        reported_at: { gt: new Date(Date.now() - AUTOGRADE_REPORT_WINDOW_MS) },
      },
    });
    if (recent >= AUTOGRADE_MAX_REPORTS_PER_WINDOW) {
      logger.warn('autograde ingest: over the report budget', { repo, classroomSlug });
      return { ok: false, reason: 'rate_limited' };
    }

    return ClassmojiService.autogradeReport.saveReport(gitRepoId, {
      sha,
      runId,
      runAttempt,
      results,
    });
  },
});

/** What `POST /api/autograde` stores for a report it accepted. */
export interface AcceptedAutogradeReport {
  sha: string;
  run_id: string | null;
  run_attempt: string | null;
  results: Record<string, { name?: string; result?: string }>;
}

/**
 * Save a report the web app accepted (`POST /api/autograde`). The web app
 * checked the token, the shape and the repo's budget and stored the report as
 * an inbound event for that repo; this reads it back by id, so the payload
 * here carries no token and nothing a caller could choose.
 */
export const ingestAutogradeReportTask = task({
  id: 'ingest_autograde_report',
  ...retryOnDatabaseBlip,
  run: async ({ eventId }: { eventId: string }) => {
    const event = await ClassmojiService.inboundEvent.findById(eventId);
    if (!event || event.source !== 'autograde') {
      logger.warn('autograde ingest: no such accepted report', { eventId });
      return { ok: false, reason: 'not_found' };
    }
    const report = event.payload as unknown as AcceptedAutogradeReport;
    const runId = runNumber(report?.run_id);
    const runAttempt = runNumber(report?.run_attempt);
    if (
      !isCommitSha(report?.sha) ||
      runId === undefined ||
      runAttempt === undefined ||
      !isAutogradeResults(report?.results)
    ) {
      logger.warn('autograde ingest: malformed stored report', { eventId });
      return { ok: false, reason: 'malformed_report' };
    }
    // The repo may have been deleted since the report was accepted.
    const gitRepo = await getPrisma().gitRepo.findUnique({
      where: { id: event.scope_id },
      select: { id: true },
    });
    if (!gitRepo) return { ok: false, reason: 'repo_not_found' };
    return ClassmojiService.autogradeReport.saveReport(gitRepo.id, {
      sha: report.sha,
      runId,
      runAttempt,
      results: report.results,
    });
  },
});
