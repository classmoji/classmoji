/**
 * Repository assignments for a learner with no Github or Gitlab account (an
 * account an LMS launch made: it has no git login). Until such a learner can
 * connect one, every REPO assignment they see says only that it needs one:
 * no repository, issue or team link, no clone or accept step, no extension.
 */

import { assignmentNeedsGitAccount } from '@classmoji/utils';

/** What a learner with no git account sees for a repository assignment. */
export const NEEDS_GIT_ACCOUNT_MESSAGE = 'This assignment needs a Github or Gitlab account';

/** The coursework row fields a repository assignment links out through. */
interface RepoLinkFields {
  type: string;
  href: string | null;
  external: boolean;
  action: unknown;
  extend: unknown;
  repo?: unknown;
  teamHref?: string | null;
}

/** A row marked for a learner who cannot take a repository assignment yet. */
export type WithRepoAccess<T> = T & { needsGitAccount?: boolean };

/**
 * The rows as a learner with no git account gets them: each REPO row keeps
 * its title, module, dates and status, and loses every repository, issue,
 * team and extension link (`needsGitAccount` set). Other rows are unchanged.
 * Rows for anyone else pass through untouched.
 */
export function withRepoAccess<T extends RepoLinkFields>(
  rows: T[],
  needsGitAccount: boolean
): WithRepoAccess<T>[] {
  if (!needsGitAccount) return rows;
  return rows.map(row =>
    !assignmentNeedsGitAccount(row.type, needsGitAccount)
      ? row
      : {
          ...row,
          href: null,
          external: false,
          action: null,
          extend: null,
          repo: undefined,
          teamHref: null,
          needsGitAccount: true,
        }
  );
}
