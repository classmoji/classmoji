/**
 * Github refusals that only the instructor or the org owner can fix, recognised
 * so a run can stop with words that say what to do instead of Github's own.
 * Both are permanent: retrying changes nothing until someone acts, so callers
 * end the run (AbortTaskRunError) rather than let it retry.
 */
import { ClassmojiService } from '@classmoji/services';
import { teamProviderSkipReason } from '@classmoji/utils';

/**
 * Github's 403 when the Classmoji app lacks a permission in the org: an update
 * to the app's permissions the org owner has not accepted yet, or an org policy
 * the app cannot override (for instance, members may not add outside
 * collaborators).
 */
export function isAppPermissionDenied(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const e = error as { status?: unknown; message?: unknown };
  return (
    e.status === 403 &&
    typeof e.message === 'string' &&
    /resource not accessible by integration/i.test(e.message)
  );
}

/**
 * Github's 422 when the account being added as a collaborator is suspended by
 * Github. Only Github (or the student, by appealing) can lift it.
 */
export function isUserSuspended(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const e = error as { status?: unknown; message?: unknown };
  return e.status === 422 && typeof e.message === 'string' && /user is suspended/i.test(e.message);
}

/**
 * git's answer when a remote repository does not exist or cannot be read. With
 * `repo` (owner/name), only when git names that repository: a run that reads
 * several (the template, the student repository it just created) must not blame
 * the template for the other one.
 */
export function isRepoNotFound(error: unknown, repo?: string): boolean {
  if (!error || typeof error !== 'object') return false;
  const message = (error as { message?: unknown }).message;
  if (
    typeof message !== 'string' ||
    !/remote: repository not found|repository '[^']*' not found/i.test(message)
  ) {
    return false;
  }
  if (!repo) return true;
  const escaped = repo.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`/${escaped}(?:\\.git)?/?'`, 'i').test(message);
}

/**
 * A push refused because another push to that branch got there first: git's
 * "[rejected] ... (fetch first)" or "(non-fast-forward)" when the branch has
 * moved on, or the server's "[remote rejected] ... (cannot lock ref ...)"
 * when the two pushes land at the same moment (Github answers that way). Not
 * a hook's or a protected branch's refusal, which git also reports as
 * "[remote rejected]" with another reason.
 */
export function isPushRejected(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const message = (error as { message?: unknown }).message;
  return (
    typeof message === 'string' &&
    (/(?<!remote )\[rejected\][^\n]*\((?:fetch first|non-fast-forward)\)/i.test(message) ||
      /\[remote rejected\][^\n]*\(cannot lock ref\b/i.test(message))
  );
}

/** What to tell the instructor when Github refused to give a student or team access. */
export const appPermissionDeniedMessage = (org: string, repoName: string): string =>
  `Github refused to give access to ${org}/${repoName}: the Classmoji app is not allowed to ` +
  `add collaborators in ${org}. An owner of ${org} should accept any pending permission ` +
  `request for the Classmoji app (Settings, then Github Apps) and allow outside ` +
  `collaborators, then run Sync on the repository.`;

/** What to tell the instructor when the student's Github account no longer exists. */
export const githubAccountGoneMessage = (login: string | null, repoName: string): string =>
  `Github no longer has the account ${login ? `${login} ` : ''}that this student signed in ` +
  `with, so they could not be given access to ${repoName}. The student should sign in to ` +
  `Classmoji with the Github account they use now, then run Sync on the repository.`;

/** What to tell the instructor when Github has suspended the student's account. */
export const githubAccountSuspendedMessage = (login: string | null, repoName: string): string =>
  `Github has suspended the account ${login ? `${login} ` : ''}that this student signed in ` +
  `with, so they could not be given access to ${repoName}. The student should sign in to ` +
  `Classmoji with a Github account in good standing (or get the suspension lifted), then ` +
  `run Sync on the repository.`;

/** A Prisma foreign-key violation (P2003), matched by code (the client class isn't imported here). */
export const isForeignKeyViolation = (error: unknown): boolean =>
  typeof error === 'object' && error !== null && (error as { code?: unknown }).code === 'P2003';

/** What to tell the instructor when the repository was deleted while its repos were being made. */
export const repositoryDeletedMessage = (title: string, repoName: string): string =>
  `The repository "${title}" was deleted in Classmoji while ${repoName} was being created, ` +
  `so it was not saved. If ${repoName} exists in the Git organization, it can be deleted there.`;

/**
 * The repo of that name may not be claimed for this student or team: its row
 * is another owner's, or it has none (`GitRepoOwnerConflictError` in the
 * gitRepo service).
 */
export const isRepoOwnerConflict = (error: unknown): boolean =>
  error instanceof ClassmojiService.gitRepo.GitRepoOwnerConflictError;

/** Private support, for a problem whose report would name a student. */
const SUPPORT_EMAIL = 'hello@classmoji.io';

/** Who may hold a repo that is not this student's or team's, in the messages below. */
const NOT_THEIRS =
  "another student's, team's or class's in Classmoji, or one Classmoji has no record of";

const ownerNoun = (isTeam: boolean) => (isTeam ? 'team' : 'student');

/**
 * What to tell the instructor when every name tried for the repo (the usual
 * one, then the class-specific one; or the stored one alone) is already a
 * repo this student or team may not use.
 */
export const repoNameTakenMessage = (repoNames: string[], isTeam = false): string => {
  const owner = ownerNoun(isTeam);
  const names =
    repoNames.length > 1
      ? `Neither name for this ${owner}'s repository is free: ${repoNames.join(' and ')} are ` +
        `both repositories in the organization that are not this ${owner}'s (${NOT_THEIRS}), ` +
        `so neither was used or changed.`
      : `${repoNames[0]} is already a repository in the organization that is not this ` +
        `${owner}'s (${NOT_THEIRS}), so it was not used or changed.`;
  return (
    `${names} Run Sync first. If it fails again with this, delete any of ` +
    `them that is an unused leftover in the organization, then run Sync.`
  );
};

/**
 * What to tell the instructor when a team has no Github team of its own (not
 * linked, or its Github team was deleted or can't be reached), so the repo was
 * made but the team has no access. Never advises deleting the team: that takes
 * its repos' submissions and grades with it in Classmoji.
 */
export const teamNotOwnMessage = (
  teamSlug: string,
  repoName: string,
  skipped: 'not_own' | 'gone'
): string =>
  `${repoName} was made, but ${teamProviderSkipReason(skipped, `the team ${teamSlug}`)}, so the ` +
  `team has no access. Write to Classmoji support (${SUPPORT_EMAIL}).`;

/**
 * What to tell the instructor when the usual name is not free and the
 * class-specific one is longer than the provider accepts.
 */
export const repoNameTooLongMessage = (
  repoName: string,
  fallbackRepoName: string,
  limit: number,
  isTeam = false
): string => {
  const owner = ownerNoun(isTeam);
  return (
    `The usual name for this ${owner}'s repository, ${repoName}, is taken in the ` +
    `organization by a repository that is not this ${owner}'s (${NOT_THEIRS}), and no ` +
    `class-specific name fits: ${fallbackRepoName} is longer than the ${limit} characters ` +
    `allowed. Nothing was created, and Classmoji cannot make this repository under another ` +
    `name. If ${repoName} is an unused leftover, deleting it in the organization and running ` +
    `Sync works; otherwise, email Classmoji support privately at ${SUPPORT_EMAIL}.`
  );
};

/**
 * What to tell the instructor when the student's or team's repo, recorded in
 * Classmoji, cannot be reached: deleted after its set-up finished, moved to
 * another organization or group, waiting to be deleted, or out of the app's
 * reach (a provider answers "not found" for a repo the app lost access to).
 */
export const repoMissingMessage = (repoName: string, isTeam = false): string => {
  const owner = ownerNoun(isTeam);
  return (
    `This ${owner}'s repository, ${repoName}, can't be reached: it was deleted, moved ` +
    `elsewhere or is waiting to be deleted, or the Classmoji app lost access to it. Classmoji ` +
    `keeps its record, with what is recorded against it, and does not make another in its ` +
    `place. Restore the repository (or the app's access to it) if you can, then run Sync. ` +
    `If not, delete this ${owner}'s repository on the repository's page in Classmoji, which ` +
    `also deletes the submissions and grades recorded against it, then run Sync to make a ` +
    `new one.`
  );
};

/** What to tell the instructor when a repository's template cannot be read. */
export const templateNotFoundMessage = (template: string): string =>
  `The template repository ${template} was not found, or the Classmoji app cannot read it. ` +
  `Check the template set on the repository (it may have been renamed, deleted or made ` +
  `private elsewhere), then run the update again.`;
