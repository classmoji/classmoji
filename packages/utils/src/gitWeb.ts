/**
 * Browser links to a classroom's repos, for either git provider.
 *
 * Github repos live directly in the org (`github.com/<org>/<repo>`). A GitLab
 * classroom's student projects live in its class subgroup's `projects`
 * subgroup (`<gitlab host>/<group>/<class>/projects/<repo>`), and GitLab puts repo pages under
 * `/-/`. The GitLab host is the org's `base_url` (a self-managed instance), or
 * gitlab.com. Client-safe: no env reads.
 */

import { GITLAB_COM } from './gitlabInstance.ts';
import { GITLAB_PROJECTS_SUBGROUP } from './repoNames.ts';

export interface GitWebContext {
  provider?: string | null;
  /** The org (Github) or group full path (GitLab). */
  login?: string | null;
  /** GitLab: the class subgroup full path. Null/absent on Github. */
  git_namespace?: string | null;
  /** GitLab: the instance's host when self-managed. Null/absent means gitlab.com. */
  base_url?: string | null;
}

/** A classroom-shaped object: `{ git_namespace, git_organization: { provider, login } }`. */
export interface ClassroomLike {
  git_namespace?: string | null;
  git_organization?: {
    provider?: string | null;
    login?: string | null;
    base_url?: string | null;
  } | null;
}

const GITHUB_WEB = 'https://github.com';

export function gitContextFor(classroom: ClassroomLike | null | undefined): GitWebContext {
  return {
    provider: classroom?.git_organization?.provider ?? 'GITHUB',
    login: classroom?.git_organization?.login ?? null,
    git_namespace: classroom?.git_namespace ?? null,
    base_url: classroom?.git_organization?.base_url ?? null,
  };
}

/**
 * The words copy uses for each provider. Classmoji's own vocabulary is
 * Github's on both: repository, pull request, issue. Only what names a real
 * place in Gitlab's interface differs: the platform, the group a class lives
 * in, and the tab that shows a change's diff.
 */
export function gitTerms(isGitLab: boolean) {
  return isGitLab
    ? {
        platform: 'Gitlab',
        repo: 'repository',
        repos: 'repositories',
        Repo: 'Repository',
        Repos: 'Repositories',
        pr: 'pull request',
        prs: 'pull requests',
        PR: 'Pull request',
        prShort: 'PR',
        org: 'group',
        Org: 'Group',
        changesTab: 'Changes',
        issue: 'issue',
        issues: 'issues',
        Issue: 'Issue',
        anIssue: 'an issue',
      }
    : {
        platform: 'Github',
        repo: 'repository',
        repos: 'repositories',
        Repo: 'Repository',
        Repos: 'Repositories',
        pr: 'pull request',
        prs: 'pull requests',
        PR: 'Pull request',
        prShort: 'PR',
        org: 'organization',
        Org: 'Organization',
        changesTab: 'Files changed',
        issue: 'issue',
        issues: 'issues',
        Issue: 'Issue',
        anIssue: 'an issue',
      };
}

export type GitTerms = ReturnType<typeof gitTerms>;

/**
 * Why deleting a student's repository removed it from Classmoji but left the
 * repository on Github or Gitlab as it was: no repository has the stored id
 * any more, it is in another organization or group now, or it is already
 * waiting to be deleted.
 */
export type RepoDeleteSkip = 'not_found' | 'elsewhere' | 'pending_deletion';

/**
 * What an action answers after a student's repository is deleted: `deleted`
 * as the success when it went on the provider too; otherwise "Removed from
 * Classmoji", with why the repository was left there as an `info` note, which
 * stays on screen until it is closed (a success closes by itself).
 */
export function repoDeleteMessage(
  skipped: RepoDeleteSkip | null | undefined,
  isGitLab: boolean,
  deleted: string
): { success: string; info?: string } {
  if (!skipped) return { success: deleted };
  return { success: 'Removed from Classmoji', info: repoLeftSentence(skipped, isGitLab) };
}

/**
 * Why a repository delete left a repository on Github or Gitlab, as one
 * sentence: about "the repository", or, with `count`, about that many of a
 * team's repositories.
 */
export function repoLeftSentence(skip: RepoDeleteSkip, isGitLab: boolean, count?: number): string {
  const terms = gitTerms(isGitLab);
  const one = count === undefined || count === 1;
  const subject =
    count === undefined
      ? `the ${terms.repo}`
      : count === 1
        ? `one of the team's ${terms.repos}`
        : `${count} of the team's ${terms.repos}`;
  const Subject = subject.charAt(0).toUpperCase() + subject.slice(1);
  const itWas = one ? 'it was' : 'they were';
  switch (skip) {
    case 'not_found':
      return `Classmoji can't find ${subject} on ${terms.platform} (${itWas} deleted, or Classmoji lost access to ${one ? 'it' : 'them'}).`;
    case 'elsewhere':
      return `${Subject} ${one ? 'is' : 'are'} in another ${terms.org} now, so ${itWas} left there.`;
    case 'pending_deletion':
      return `${Subject} ${one ? 'was' : 'were'} already waiting to be deleted.`;
  }
}

/**
 * Why a team delete left some of the team's repositories on Github or Gitlab,
 * one sentence per reason; undefined when it left none.
 */
export function reposLeftNote(
  left: Partial<Record<RepoDeleteSkip, number>>,
  isGitLab: boolean
): string | undefined {
  const order: RepoDeleteSkip[] = ['not_found', 'elsewhere', 'pending_deletion'];
  const sentences = order
    .filter(skip => (left[skip] ?? 0) > 0)
    .map(skip => repoLeftSentence(skip, isGitLab, left[skip]));
  return sentences.length > 0 ? sentences.join(' ') : undefined;
}

/**
 * What a team delete on Github or Gitlab did there, for every surface that
 * reports one (the web Teams page and the MCP `team_delete`): whether the
 * team was deleted or already gone, how many of its repositories were
 * deleted, and why any were left.
 */
export function teamProviderDeleteNote(
  result: {
    removedFromProvider: boolean;
    providerReposDeleted: number;
    providerReposLeft: Partial<Record<RepoDeleteSkip, number>>;
    /** The team is not linked to a Github team (no stored id), so none was deleted. */
    providerTeamLeft?: boolean;
  },
  isGitLab: boolean
): string {
  const { platform, repos } = gitTerms(isGitLab);
  const deleted = result.providerReposDeleted;
  const left = Object.values(result.providerReposLeft).reduce((sum, n) => sum + (n ?? 0), 0);
  const sentences = [
    result.removedFromProvider
      ? `The team was deleted on ${platform}.`
      : result.providerTeamLeft
        ? deleted + left > 0
          ? `${teamProviderSkipReason('not_own')}, so no team was deleted on ${platform}.`
          : `${teamProviderSkipReason('not_own')}, so nothing was changed on ${platform}.`
        : `The team was already gone on ${platform}.`,
  ];
  if (deleted + left > 0) {
    sentences.push(
      deleted === 0
        ? `None of the team's ${repos} were deleted on ${platform}.`
        : left === 0
          ? deleted === 1
            ? `The team's repository was deleted on ${platform}.`
            : `The team's ${deleted} ${repos} were deleted on ${platform}.`
          : deleted === 1
            ? `One of the team's ${repos} was deleted on ${platform}.`
            : `${deleted} of the team's ${repos} were deleted on ${platform}.`
    );
  }
  const why = reposLeftNote(result.providerReposLeft, isGitLab);
  if (why) sentences.push(why);
  return sentences.join(' ');
}

/**
 * The words every surface uses for why Classmoji left a team's Github team
 * alone: the team is not linked to one (`not_own`: no stored id), or its
 * Github team was deleted or can't be reached (`gone`). Only Github teams are
 * skipped; a Gitlab team is always the class's own.
 */
export const TEAM_NOT_LINKED = "isn't linked to a Github team";
export const TEAM_GITHUB_GONE = "was deleted or can't be reached";

/** The clause for one state, about `team` ("This team", "The team x"). */
export function teamProviderSkipReason(skipped: 'not_own' | 'gone', team = 'This team'): string {
  return skipped === 'not_own'
    ? `${team} ${TEAM_NOT_LINKED}`
    : `${team}'s Github team ${TEAM_GITHUB_GONE}`;
}

/**
 * Why a team change was made in Classmoji only, for every surface that reports
 * one (the web Teams page, the MCP team tools).
 */
export function teamProviderSkippedNote(skipped: 'not_own' | 'gone'): string {
  return `${teamProviderSkipReason(skipped)}, so nothing was changed on Github.`;
}

/**
 * Why members were added in Classmoji only, for an add of several logins: the
 * whole call when none reached Github (`teamProviderSkippedNote`), else the
 * logins added after the team's Github team was found gone partway through.
 * `reachedGithub` counts the logins that reached Github, a login whose
 * Classmoji write then failed included, so the note says "reached Github",
 * never "added".
 */
export function teamMembersSkippedNote(
  skipped: 'not_own' | 'gone',
  skippedLogins: string[],
  reachedGithub: number
): string {
  if (reachedGithub === 0) return teamProviderSkippedNote(skipped);
  const reason = `${teamProviderSkipReason(skipped)} partway through`;
  const before = `${reachedGithub} ${reachedGithub === 1 ? 'login' : 'logins'} reached Github before that`;
  if (skippedLogins.length === 0) return `${reason}; ${before}.`;
  const verb = skippedLogins.length === 1 ? 'was' : 'were';
  return `${reason}, so ${skippedLogins.join(', ')} ${verb} added in Classmoji only; ${before}.`;
}

export function gitWeb(ctx: GitWebContext) {
  const isGitLab = ctx.provider === 'GITLAB';
  const host = isGitLab ? (ctx.base_url || GITLAB_COM).replace(/\/+$/, '') : GITHUB_WEB;
  // Gitlab: student and team projects sit in the class subgroup's `projects`
  // subgroup, the content project at the class subgroup's root.
  const classOwner = (isGitLab && ctx.git_namespace) || ctx.login || '';
  const owner =
    isGitLab && ctx.git_namespace
      ? `${ctx.git_namespace}/${GITLAB_PROJECTS_SUBGROUP}`
      : ctx.login || '';
  const repo = (name: string) => `${host}/${owner}/${name}`;

  return {
    isGitLab,
    /** "Gitlab" / "Github", for link labels. */
    label: isGitLab ? 'Gitlab' : 'Github',
    /** Provider vocabulary for UI copy (see gitTerms). */
    terms: gitTerms(isGitLab),
    repo,
    /** A repo given as a full path (`owner/name`), e.g. a template. */
    fullPath: (path: string) => `${host}/${path}`,
    /**
     * A repository's template: a full path, or a bare name in the org/group
     * (the same rule `resolveTemplateRef` applies when repos are created).
     */
    template: (template: string) =>
      template.includes('/') ? `${host}/${template}` : `${host}/${ctx.login}/${template}`,
    commits: (name: string) => (isGitLab ? `${repo(name)}/-/commits` : `${repo(name)}/commits`),
    commit: (name: string, sha: string) =>
      isGitLab ? `${repo(name)}/-/commit/${sha}` : `${repo(name)}/commit/${sha}`,
    issue: (name: string, number: number) =>
      isGitLab ? `${repo(name)}/-/issues/${number}` : `${repo(name)}/issues/${number}`,
    /** Github Projects board. GitLab has none: null. */
    project: (projectNumber: number) =>
      isGitLab ? null : `${GITHUB_WEB}/orgs/${ctx.login}/projects/${projectNumber}`,
    /** The autograding run: a Github Actions run, or a GitLab CI pipeline. */
    actionsRun: (name: string, runId: number | string) =>
      isGitLab ? `${repo(name)}/-/pipelines/${runId}` : `${repo(name)}/actions/runs/${runId}`,
    /**
     * The classroom's content repo (pages and slides): in the org on Github,
     * at the class subgroup's root on Gitlab.
     */
    contentRepo: (name: string) => `${host}/${classOwner}/${name}`,
    /** A branch comparison in the content repo (preview branches hold slashes). */
    contentCompare: (name: string, base: string, head: string) =>
      `${host}/${classOwner}/${name}${isGitLab ? '/-' : ''}/compare/${base}...${encodeURIComponent(head)}`,
    /** A file in the content repo at `branch`. */
    contentFile: (name: string, branch: string, path: string) =>
      `${host}/${classOwner}/${name}${isGitLab ? '/-' : ''}/blob/${branch}/${path}`,
    /** Where all of the classroom's repos are listed. */
    reposIndex: () =>
      isGitLab ? `${host}/${owner}` : `${GITHUB_WEB}/orgs/${ctx.login}/repositories`,
  };
}
