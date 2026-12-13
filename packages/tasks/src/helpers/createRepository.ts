import { simpleGit, type SimpleGit } from 'simple-git';
import { logger } from '@trigger.dev/sdk';
import path from 'path';
import fs from 'fs';

import {
  CLASSMOJI_BOT_EMAIL,
  ClassmojiService,
  getGitProvider,
  type GitLabProvider,
} from '@classmoji/services';
import { gitTerms, repoNamespace, type GitTerms } from '@classmoji/utils';
import {
  LOW_MEMORY_GIT_CONFIG,
  fetchLfsObjects,
  isAncestor,
  parseRemoteHeads,
  pushBranchInChunks,
  pushLfsObjects,
  usesLfs,
} from './templatePush.ts';
import { githubRateLimit, readNewRepo } from './gitRetry.ts';
import { isPushRejected } from './gitErrors.ts';

// Public fallback template used when an instructor's configured template repo has
// no commits. An empty repo can't seed a student/team repo (the clone lands on an
// unborn branch and every push fails with "src refspec main does not match any"),
// so we seed from this shared repo instead. It must stay PUBLIC — the clone runs
// with the instructor's org installation token, which can't read classmoji-org
// private repos.
const FALLBACK_TEMPLATE_REPO = 'classmoji/empty-template';
const FALLBACK_TEMPLATE_URL = `https://github.com/${FALLBACK_TEMPLATE_REPO}.git`;

type GitOrganizationLike = Parameters<typeof getGitProvider>[0] & { login: string | null };

interface ClassroomForRepositoryCreation {
  /** GitLab: the class subgroup student repos live in. Null/absent on Github. */
  git_namespace?: string | null;
  git_organization: GitOrganizationLike;
}

/**
 * Authenticated HTTPS remote for `owner/repo` on the classroom's provider.
 * Github installation tokens use `x-access-token`; GitLab OAuth tokens use
 * `oauth2`, on the org's instance (its base_url; the default instance when unset).
 */
function authedRemote(
  gitOrganization: GitOrganizationLike,
  token: string,
  fullPath: string
): string {
  if (gitOrganization.provider === 'GITLAB') {
    const url = new URL(gitOrganization.base_url || ClassmojiService.gitlabInstance.defaultHost());
    return `${url.protocol}//oauth2:${token}@${url.host}/${fullPath}.git`;
  }
  return `https://x-access-token:${token}@github.com/${fullPath}.git`;
}

export interface CreateRepositoryPayload {
  classroom: ClassroomForRepositoryCreation;
  repoName: string;
  templateOwner: string;
  templateRepo: string;
  organizationGithubPlan: string;
}

/**
 * A repository a previous run left between pushing `feedback` and pushing
 * `updates`: exactly `main` and `feedback`. It lacks the feedback commit, the
 * Feedback pull request and `updates`, and is finished rather than skipped.
 */
export const isHalfInitialised = (heads: Map<string, string>): boolean =>
  heads.size === 2 && heads.has('main') && heads.has('feedback');

/**
 * A repository with exactly the three branches set-up leaves: `main`,
 * `feedback` and `updates`. Either set-up finished, or a previous run stopped
 * after pushing `updates` but before protecting it (Github throttling the
 * protect call, say). Its branch protection and Feedback pull request are
 * made sure of (`finishSetupSteps`), never its branches rewritten.
 */
export const hasAllSetupBranches = (heads: Map<string, string>): boolean =>
  heads.size === 3 && heads.has('main') && heads.has('feedback') && heads.has('updates');

interface SetupTarget {
  gitProvider: ReturnType<typeof getGitProvider>;
  gitOrgLogin: string;
  repoName: string;
  organizationGithubPlan: string;
  provider: string;
  /** Extra `git push` arguments for setup pushes (Gitlab: skip CI). */
  setupPush: string[];
  terms: GitTerms;
}

/**
 * The commit that puts `main` one ahead of `feedback`, so the Feedback pull
 * request has something to open on. It is empty: the student's repository
 * holds exactly what the instructor's template does, and nothing a template's
 * .gitignore could refuse.
 */
const commitFeedbackStart = async (repoGit: SimpleGit): Promise<void> => {
  await repoGit.commit('Start your feedback space', undefined, { '--allow-empty': null });
};

/**
 * The Feedback pull request is where staff comment on the code. Nothing
 * else depends on it, so a refusal (e.g. Github finding no commits between
 * the branches) is logged and the student still gets their repository,
 * rather than the whole creation failing.
 *
 * `unlessOneExists` first looks for a pull request from `main` into
 * `feedback`, in any state, and leaves the repository alone if there is one.
 */
const openFeedbackPullRequest = async (
  { gitProvider, gitOrgLogin, repoName, provider, terms }: SetupTarget,
  { unlessOneExists = false }: { unlessOneExists?: boolean } = {}
): Promise<void> => {
  try {
    // Github: look first. Gitlab refuses a second open merge request for the
    // same branches itself, and that refusal is logged below like any other.
    if (unlessOneExists && provider !== 'GITLAB') {
      const octokit = await gitProvider.getOctokit();
      const { data } = await octokit.rest.pulls.list({
        owner: gitOrgLogin,
        repo: repoName,
        head: `${gitOrgLogin}:main`,
        base: 'feedback',
        state: 'all',
        per_page: 1,
      });
      if (data.length > 0) {
        logger.info(`${gitOrgLogin}/${repoName} already has its Feedback pull request`, {
          number: data[0].number,
        });
        return;
      }
    }
    await gitProvider.createPullRequest(
      gitOrgLogin,
      repoName,
      'feedback',
      'main',
      'Feedback',
      feedbackMessage(terms)
    );
  } catch (error: unknown) {
    // Throttling is not a refusal: fail the attempt so it is retried later
    // (retryOnGitBlip) and the resumed run opens the pull request, instead of
    // the student silently getting a repository without one.
    if (githubRateLimit(error)) throw error;
    logger.warn(`Could not open the Feedback pull request on ${gitOrgLogin}/${repoName}`, {
      error: error instanceof Error ? error.message : String(error),
    });
  }
};

/**
 * The API-only steps after `updates` exists: protect `updates` (paid Github
 * plans, every Gitlab) and let Gitlab Developers push to `main`. Both are safe
 * to repeat, so a resumed run simply does them again.
 */
const protectSetupBranches = async ({
  gitProvider,
  gitOrgLogin,
  repoName,
  organizationGithubPlan,
  provider,
}: SetupTarget): Promise<void> => {
  if (provider === 'GITLAB' || organizationGithubPlan !== 'free') {
    await gitProvider.protectBranch(gitOrgLogin, repoName, 'updates');
  }
  if (provider === 'GITLAB') {
    await (gitProvider as GitLabProvider).allowDeveloperPushes(gitOrgLogin, repoName, 'main');
  }
};

/**
 * Make sure a repository that has all its set-up branches also has the rest:
 * the Feedback pull request (only if none exists) and branch protection. No
 * clone and no push, so student work is never touched.
 */
const finishSetupSteps = async (target: SetupTarget): Promise<void> => {
  await openFeedbackPullRequest(target, { unlessOneExists: true });
  await protectSetupBranches(target);
};

/**
 * Branch `updates` off the checked-out `main` and protect it: on paid plans on
 * Github, on every plan on Gitlab. Gitlab also protects `main` for Maintainers
 * only, and students are Developers, so they are let push to it.
 */
const pushUpdatesBranch = async (repoGit: SimpleGit, target: SetupTarget): Promise<void> => {
  await repoGit.checkoutLocalBranch('updates');
  await repoGit.push('origin', 'updates', ['--set-upstream', ...target.setupPush]);
  // If this throws (throttled), the retry finds all three branches and
  // `finishSetupSteps` protects them, instead of skipping the repository.
  await protectSetupBranches(target);
  await repoGit.checkout('main');
};

/**
 * Finish a half-initialised repository (see `isHalfInitialised`).
 *
 * Its `main` may hold student work by now, so the student repository itself
 * is cloned (not the template), and `main` is only ever added to with a plain
 * push, never rewritten: a student push landing meanwhile makes that push
 * fail, and the retry then finds `main` ahead. The feedback commit goes on only
 * while `main` is still where `feedback` is; once the student has committed,
 * `main` is already ahead and the pull request has something to show.
 *
 * At most one (empty) commit goes on top, so the clone is the tip alone, with
 * file contents only for the top-level files.
 */
const finishHalfInitialisedRepo = async (
  target: SetupTarget,
  {
    studentRepoUrl,
    localPath,
    heads,
  }: { studentRepoUrl: string; localPath: string; heads: Map<string, string> }
): Promise<void> => {
  const { gitOrgLogin, repoName } = target;
  const needsWelcomeCommit = heads.get('main') === heads.get('feedback');
  logger.info(`${gitOrgLogin}/${repoName} stopped partway through set-up; finishing it`, {
    main: heads.get('main'),
    feedback: heads.get('feedback'),
    needsWelcomeCommit,
  });

  await simpleGit({ config: LOW_MEMORY_GIT_CONFIG }).clone(studentRepoUrl, localPath, [
    '--branch',
    'main',
    '--single-branch',
    '--no-tags',
    '--depth',
    '1',
    '--filter=blob:none',
    '--sparse',
  ]);
  const repoGit = simpleGit({ baseDir: localPath, config: LOW_MEMORY_GIT_CONFIG });
  await repoGit.addConfig('user.name', 'Classmoji Bot');
  await repoGit.addConfig('user.email', CLASSMOJI_BOT_EMAIL);

  if (needsWelcomeCommit) {
    await commitFeedbackStart(repoGit);
    await repoGit.push('origin', 'main', target.setupPush);
  }

  await openFeedbackPullRequest(target, { unlessOneExists: true });
  await pushUpdatesBranch(repoGit, target);

  logger.info(`Finished setting up ${gitOrgLogin}/${repoName}`);
};

const isAlreadyExistsError = (error: unknown): error is { status: number; message?: string } => {
  return typeof error === 'object' && error !== null && 'status' in error;
};

/**
 * Creates the repo on the provider or, when the name is taken there, finds the
 * repo that holds it. Nothing is pushed to it and nobody is added to it:
 * whether a repo that was already there may be set up for this student or team
 * is the workflow's to decide (it claims the repo's row first), so `existed`
 * says which it was.
 */
export const createOrFindRepository = async ({
  classroom,
  repoName,
}: Pick<CreateRepositoryPayload, 'classroom' | 'repoName'>): Promise<{
  id: string;
  existed: boolean;
}> => {
  const gitProvider = getGitProvider(classroom.git_organization);
  const gitOrgLogin = repoNamespace(classroom);
  if (!gitOrgLogin) {
    throw new Error('Missing Git organization login');
  }

  try {
    const { id } = await gitProvider.createRepository(gitOrgLogin, repoName);
    return { id, existed: false };
  } catch (error: unknown) {
    if (
      isAlreadyExistsError(error) &&
      error.status === 422 &&
      // Github says "name already exists"; GitLab "has already been taken".
      (error.message?.includes('name already exists') ||
        error.message?.includes('has already been taken'))
    ) {
      logger.info(`GitRepo ${gitOrgLogin}/${repoName} already exists, fetching existing repo`);
      const existingRepo = await gitProvider.getRepository(gitOrgLogin, repoName);
      return { id: existingRepo.id, existed: true };
    }
    throw error;
  }
};

/**
 * What a set-up came to: `set_up` (this run set the repo up, or found it
 * already set up or holding work of its own), or `set_up_elsewhere` (another
 * run is setting it up right now, and that run finishes it: gives access,
 * marks it ready and opens its assignments).
 */
export type SetUpOutcome = 'set_up' | 'set_up_elsewhere';

/**
 * Copies the template into a repo the workflow has claimed, and sets up its
 * branches and Feedback pull request. Safe to repeat, and safe beside another
 * run for the same repo: nothing is force-pushed, so a repo a previous or
 * concurrent run set up, or left part-way, is finished or left as it is,
 * never rewritten.
 *
 * A push refused because another run moved the branch first starts this
 * set-up again, once, from what the repo holds then. If the repo then has all
 * its set-up branches, the rest is made sure of; if it has less (the other
 * run is part-way), the set-up is left to that run (`set_up_elsewhere`) and
 * nothing is pushed again.
 */
export const setUpRepository = (payload: CreateRepositoryPayload): Promise<SetUpOutcome> =>
  setUpOnce(payload, { afterRejectedPush: false });

const setUpOnce = async (
  payload: CreateRepositoryPayload,
  { afterRejectedPush }: { afterRejectedPush: boolean }
): Promise<SetUpOutcome> => {
  const { classroom, repoName, templateOwner, templateRepo, organizationGithubPlan } = payload;
  const gitProvider = getGitProvider(classroom.git_organization);
  // The org on Github; the class subgroup on GitLab. Named for the Github case
  // it started as, since every call below takes it as the repo owner.
  const gitOrgLogin = repoNamespace(classroom);

  if (!gitOrgLogin) {
    throw new Error('Missing Git organization login');
  }

  // Minted by this run rather than handed down in the payload: a token lasts
  // an hour from minting, and runs can wait in the queue longer than that.
  const token = await gitProvider.getAccessToken();

  const localPath = path.join(process.cwd(), 'repos', repoName);
  const provider = classroom.git_organization.provider;
  // GitLab runs CI on every push to a project with a .gitlab-ci.yml, and these
  // setup pushes run as the instructor's connection: without this, each new
  // student project fires several pipelines (and failure emails) at them.
  // Students' own pushes are untouched.
  const setupPush = provider === 'GITLAB' ? ['-o', 'ci.skip'] : [];
  const terms = gitTerms(provider === 'GITLAB');
  const setupTarget: SetupTarget = {
    gitProvider,
    gitOrgLogin,
    repoName,
    organizationGithubPlan,
    provider,
    setupPush,
    terms,
  };
  const org = classroom.git_organization;
  if (provider === 'GITLAB') {
    await ClassmojiService.gitlabInstance.assertPublicGitlabHost(
      org.base_url || ClassmojiService.gitlabInstance.defaultHost()
    );
  }
  const studentRepoUrl = authedRemote(org, token, `${gitOrgLogin}/${repoName}`);
  const templateRepoUrl = authedRemote(org, token, `${templateOwner}/${templateRepo}`);

  const git = simpleGit({ config: LOW_MEMORY_GIT_CONFIG });

  /**
   * A push refused because another run for this repo pushed first: start
   * again from what the repo holds now. The restart pushes nothing (it makes
   * sure of a repo with every set-up branch, or leaves the repo to the other
   * run), so this happens once. Any other error is thrown.
   */
  const handOver = async (error: unknown): Promise<SetUpOutcome> => {
    if (!isPushRejected(error)) throw error;
    logger.info(`${gitOrgLogin}/${repoName} moved on while it was being set up; starting again`);
    fs.rmSync(localPath, { recursive: true, force: true });
    return setUpOnce(payload, { afterRejectedPush: true });
  };

  try {
    if (fs.existsSync(localPath)) {
      fs.rmSync(localPath, { recursive: true, force: true });
    }

    // Safety guard: only initialize a repo that is still empty. A repo this
    // student or team already holds comes back through here on a retry or a
    // re-run, and if it already has branches it may contain student work,
    // which a template copy must never replace. Skip template initialization
    // and let the rest of the workflow heal the collaborators and assignments
    // instead. Two exceptions. A lone `main` holding
    // part of the template's own history (checked once `main` exists locally,
    // below): a large template is pushed in parts, and a run that stopped
    // between them is resumed rather than left half-copied. And `main` plus
    // `feedback` alone: a run that stopped after pushing both is finished,
    // without rewriting `main`. Read before the template is cloned, which a
    // repository that is skipped or finished does not need.
    // The repository was only just created: git may not see it for a moment.
    const remoteHeads = await readNewRepo(() => git.listRemote(['--heads', studentRepoUrl]));
    const heads = parseRemoteHeads(remoteHeads);
    if (hasAllSetupBranches(heads)) {
      logger.info(`${gitOrgLogin}/${repoName} has all its branches; making sure set-up finished`);
      await finishSetupSteps(setupTarget);
      return 'set_up';
    }
    // After a refused push, anything short of every set-up branch is the other
    // run part-way through: it finishes the repo.
    if (afterRejectedPush) {
      logger.info(`${gitOrgLogin}/${repoName} is being set up by another run; leaving it to it`, {
        branches: [...heads.keys()],
      });
      return 'set_up_elsewhere';
    }
    if (isHalfInitialised(heads)) {
      try {
        await finishHalfInitialisedRepo(setupTarget, { studentRepoUrl, localPath, heads });
      } catch (error: unknown) {
        return await handOver(error);
      }
      return 'set_up';
    }
    const resumableMain = heads.size === 1 ? (heads.get('main') ?? null) : null;
    if (remoteHeads.trim().length > 0 && !resumableMain) {
      logger.warn(
        `${gitOrgLogin}/${repoName} already has branches — skipping template initialization to avoid overwriting existing work`,
        { remoteHeads }
      );
      return 'set_up';
    }

    // Only the template's default branch is pushed, so only it is fetched.
    // `--sparse` checks out the top-level files alone: nothing here edits the
    // working tree, and a full checkout of a game project doubles the disk it
    // takes. Every commit
    // still carries the whole tree, so what is pushed is unchanged.
    await git.clone(templateRepoUrl, localPath, ['--single-branch', '--no-tags', '--sparse']);
    const repoGit = simpleGit({ baseDir: localPath, config: LOW_MEMORY_GIT_CONFIG });

    await repoGit.addConfig('user.name', 'Classmoji Bot');
    await repoGit.addConfig('user.email', CLASSMOJI_BOT_EMAIL);

    // Templates that keep their files in Git LFS: the clone holds only the
    // pointer files, so the objects are copied across separately.
    const lfsReady = (await usesLfs(repoGit)) && (await fetchLfsObjects(repoGit, 'origin'));

    await repoGit.removeRemote('origin');
    await repoGit.addRemote('origin', studentRepoUrl);

    // Does the cloned template have any commits? An *empty* template (no commits
    // at all — e.g. a freshly created "BlankProject") leaves the clone on an
    // unborn branch, so `git branch -M main` / `git push origin main` below would
    // fail with "src refspec main does not match any" and the student/team repo
    // would be created empty and broken.
    let templateHasCommits = true;
    try {
      await repoGit.raw(['rev-parse', '--verify', 'HEAD']);
    } catch {
      templateHasCommits = false;
    }

    if (templateHasCommits) {
      // Templates may use any default branch (e.g. `master` on older repos). The
      // clone checks out the template's default branch, but every step below — and
      // the feedback PR / branch protection / CLASSMOJI flow — assumes `main`, so
      // force-rename whatever was checked out to `main` before the first push.
      await repoGit.branch(['-M', 'main']);
    } else {
      // Empty template (no commits — e.g. a freshly created "BlankProject"). Seed
      // from Classmoji's shared, public empty-template repo (which ships a README)
      // so the student/team repo gets a real `main` with content instead of an
      // empty-tree commit. The feedback commit further down still goes on top.
      logger.warn(
        `Template ${templateOwner}/${templateRepo} has no commits; seeding from ${FALLBACK_TEMPLATE_REPO}`
      );
      await repoGit.addRemote('seed', FALLBACK_TEMPLATE_URL);
      await repoGit.fetch('seed', 'main');
      await repoGit.checkout(['-B', 'main', 'seed/main']);
      await repoGit.removeRemote('seed');
    }

    if (resumableMain && !(await isAncestor(repoGit, resumableMain, 'main'))) {
      logger.warn(
        `${gitOrgLogin}/${repoName} already has a main branch that is not the template's — skipping template initialization to avoid overwriting existing work`,
        { remoteHeads }
      );
      return 'set_up';
    }
    if (resumableMain) {
      logger.info(`Resuming the template copy into ${gitOrgLogin}/${repoName}`, {
        alreadyPushed: resumableMain,
      });
    }

    // LFS objects first, so the branch never points at files Github lacks.
    if (lfsReady) {
      await pushLfsObjects(repoGit, 'origin');
    }

    try {
      await pushBranchInChunks(repoGit, {
        remote: 'origin',
        branch: 'main',
        alreadyPushed: resumableMain,
        pushOptions: setupPush,
      });
      await repoGit.checkoutLocalBranch('feedback');
      await repoGit.push('origin', 'feedback', ['--set-upstream', ...setupPush]);
      await repoGit.checkout('main');

      await commitFeedbackStart(repoGit);
      await repoGit.push('origin', 'main', setupPush);

      await openFeedbackPullRequest(setupTarget);
      await pushUpdatesBranch(repoGit, setupTarget);
    } catch (error: unknown) {
      // Another run for this repo (Sync or a join while this one was queued)
      // pushed first.
      return await handOver(error);
    }

    logger.info(`Successfully initialized ${gitOrgLogin}/${repoName} from template`);
    return 'set_up';
  } finally {
    if (fs.existsSync(localPath)) {
      fs.rmSync(localPath, { recursive: true, force: true });
    }
  }
};

/** The Feedback PR/MR body, in the provider's own words. */
const feedbackMessage = (terms: GitTerms) => `
This ${terms.pr} is your feedback 📝 space! Your instructor will leave comments and suggestions on your code here.

### How it works
- **${terms.changesTab}** tab → See all your changes since the assignment started
- **Commits** tab → Review your commit history
- Your instructor can leave inline comments on specific lines of code

### ⚠️ Important
Don't close or merge this ${terms.pr} unless your instructor tells you to!

---
*This ${terms.pr} updates automatically as you push to main* ✨`;
