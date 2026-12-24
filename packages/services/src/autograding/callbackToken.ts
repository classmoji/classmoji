import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

// Server-only. A student repo's CI reports autograding results back to
// Classmoji (to the web app's /api/autograde, or by triggering the ingest task
// through Trigger.dev's REST API); the token it sends proves the report is for
// THAT repository. It does NOT make the reported results tamper-proof (a
// student can edit the workflow in their own repo), which is why autograding
// results stay advisory (no grade mapping).
//
// The token is per repository and lives in that repo's workflow file, which
// its student can read (and in the payload of the run that commits the file).
// So a student can at most post results for their own repo, never a
// classmate's.
//
// Three kinds exist, newest first:
//  - `cmag_…`: derived from the repo's id and a random salt on its row
//    (`git_repos.autograde_token_salt`), so writing the workflow again gives
//    the same token, and a new salt revokes it. Only its SHA-256 is stored
//    (`git_repos.autograde_token_hash`) and the repository is looked up FROM
//    the token;
//  - an HMAC of the classroom slug and repo path. It cannot be revoked, so it
//    is accepted only until the repo has a `cmag_` one;
//  - the per-classroom token of old Github workflows, which let anyone
//    holding it report for every repo in the class (see
//    verifyAutogradeCallbackToken).
// `ClassmojiService.autogradeReport.resolveReporter` applies the first two.

const REPORT_TOKEN_PREFIX = 'cmag_';

/** The report token of a repo with this salt, and the hash to store for it. */
export function autogradeReportToken(
  gitRepoId: string,
  salt: string
): { token: string; hash: string } {
  const mac = createHmac('sha256', secret()).update(`report:${gitRepoId}:${salt}`);
  const token = `${REPORT_TOKEN_PREFIX}${mac.digest('base64url')}`;
  return { token, hash: hashAutogradeReportToken(token) };
}

/** A random token and its hash: for a workflow whose repo Classmoji has no row for. */
export function mintAutogradeReportToken(): { token: string; hash: string } {
  const token = `${REPORT_TOKEN_PREFIX}${randomBytes(32).toString('base64url')}`;
  return { token, hash: hashAutogradeReportToken(token) };
}

/** What `git_repos.autograde_token_hash` holds for a token. */
export function hashAutogradeReportToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

export const isAutogradeReportToken = (token: unknown): token is string =>
  typeof token === 'string' && /^cmag_[A-Za-z0-9_-]{43}$/.test(token);

function secret(): string {
  const value = process.env.AUTOGRADE_CALLBACK_SECRET;
  if (!value) throw new Error('AUTOGRADE_CALLBACK_SECRET is not set');
  return value;
}

function safeEqual(expected: string, token: string): boolean {
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(token, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Token for one repository: `repoPath` is its full path (`owner/name`, or a Gitlab `group/…/name`). */
export function signAutogradeRepoToken(classroomSlug: string, repoPath: string): string {
  return createHmac('sha256', secret())
    .update(`repo:${classroomSlug}:${repoPath.toLowerCase()}`)
    .digest('hex');
}

/** The legacy per-classroom token. Only for verifying old Github workflows. */
export function signAutogradeCallbackToken(classroomSlug: string): string {
  return createHmac('sha256', secret()).update(classroomSlug).digest('hex');
}

/**
 * Whether `token` may report results for `repoPath` in this classroom: the
 * repo's own token, or (with `allowLegacyClassroomToken`, Github only) the old
 * per-classroom token.
 */
export function verifyAutogradeCallbackToken(
  classroomSlug: string,
  token: string | null | undefined,
  {
    repoPath,
    allowLegacyClassroomToken = false,
  }: { repoPath?: string | null; allowLegacyClassroomToken?: boolean } = {}
): boolean {
  if (!process.env.AUTOGRADE_CALLBACK_SECRET || !token) return false;
  try {
    if (repoPath && safeEqual(signAutogradeRepoToken(classroomSlug, repoPath), token)) return true;
    if (allowLegacyClassroomToken && safeEqual(signAutogradeCallbackToken(classroomSlug), token)) {
      return true;
    }
  } catch {
    return false;
  }
  return false;
}
