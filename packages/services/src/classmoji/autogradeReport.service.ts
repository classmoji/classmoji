import { randomBytes } from 'node:crypto';
import getPrisma from '@classmoji/database';
import {
  autogradeReportToken,
  hashAutogradeReportToken,
  isAutogradeReportToken,
  verifyAutogradeCallbackToken,
} from '../autograding/callbackToken.ts';
import { AUTOGRADE_MAX_NAME_LENGTH, type AutogradeResults } from '../autograding/report.ts';
import { recordResult } from './autogradingResult.service.ts';

/**
 * An autograding report from a student repo's CI: who sent it, and saving it.
 * Shared by the web app's `POST /api/autograde` and the two ingest tasks.
 */

/**
 * The repository a report token speaks for, or null.
 *
 * A `cmag_…` token names its repository by itself: the row whose stored hash
 * matches. What the report says about classroom and repo is not read. The
 * older HMAC token proves only the classroom and repo path it was made from,
 * so those come from the report, and it is refused once the repository has a
 * `cmag_` token's hash (which is why that hash is never cleared).
 */
export async function resolveReporter(report: {
  token: unknown;
  classroomSlug?: unknown;
  repo?: unknown;
}): Promise<{ gitRepoId: string } | null> {
  const { token } = report;
  if (isAutogradeReportToken(token)) {
    const row = await getPrisma().gitRepo.findUnique({
      where: { autograde_token_hash: hashAutogradeReportToken(token) },
      select: { id: true },
    });
    return row ? { gitRepoId: row.id } : null;
  }

  const { classroomSlug, repo } = report;
  if (typeof token !== 'string' || typeof classroomSlug !== 'string' || typeof repo !== 'string') {
    return null;
  }
  if (!verifyAutogradeCallbackToken(classroomSlug, token, { repoPath: repo })) return null;
  const name = repo.split('/').pop();
  if (!name) return null;
  const row = await getPrisma().gitRepo.findFirst({
    where: { name, classroom: { slug: classroomSlug } },
    select: { id: true, autograde_token_hash: true },
  });
  if (!row || row.autograde_token_hash) return null;
  return { gitRepoId: row.id };
}

const newSalt = () => randomBytes(16).toString('hex');

/**
 * The report token to write into a repository's workflow, or null when
 * Classmoji has no row for the repo. Derived from the row's salt (made on
 * first use), so every write of the workflow carries the same token and two
 * writers at once cannot disagree. Store `hash` with `setTokenHash` once the
 * workflow is committed: until then the repo's older token keeps working.
 */
export async function reportTokenFor(where: {
  classroomSlug: string;
  repoName: string;
}): Promise<{ gitRepoId: string; token: string; hash: string } | null> {
  const row = await getPrisma().gitRepo.findFirst({
    where: { name: where.repoName, classroom: { slug: where.classroomSlug } },
    select: { id: true, autograde_token_salt: true },
  });
  if (!row) return null;
  let salt = row.autograde_token_salt;
  if (!salt) {
    // Whichever writer is first sets it; the rest read that one.
    await getPrisma().gitRepo.updateMany({
      where: { id: row.id, autograde_token_salt: null },
      data: { autograde_token_salt: newSalt() },
    });
    const fresh = await getPrisma().gitRepo.findUnique({
      where: { id: row.id },
      select: { autograde_token_salt: true },
    });
    salt = fresh?.autograde_token_salt ?? null;
    if (!salt) return null;
  }
  return { gitRepoId: row.id, ...autogradeReportToken(row.id, salt) };
}

/**
 * Revoke a repository's report token: a new salt, and the hash of the token
 * it gives, which is in no file until the workflow is next written. Reports
 * from the repo are refused until then.
 */
export async function rotateToken(gitRepoId: string): Promise<void> {
  const salt = newSalt();
  await getPrisma().gitRepo.update({
    where: { id: gitRepoId },
    data: {
      autograde_token_salt: salt,
      autograde_token_hash: autogradeReportToken(gitRepoId, salt).hash,
    },
  });
}

/**
 * Keep the hash of the report token a repository's committed workflow holds.
 * Returns 0, and keeps nothing, when the repo is gone or its token was
 * rotated since the workflow was built: that file's token must stay refused.
 */
export async function setTokenHash(gitRepoId: string, hash: string): Promise<number> {
  const row = await getPrisma().gitRepo.findUnique({
    where: { id: gitRepoId },
    select: { autograde_token_salt: true },
  });
  if (!row?.autograde_token_salt) return 0;
  if (autogradeReportToken(gitRepoId, row.autograde_token_salt).hash !== hash) return 0;
  const { count } = await getPrisma().gitRepo.updateMany({
    where: { id: gitRepoId, autograde_token_salt: row.autograde_token_salt },
    data: { autograde_token_hash: hash },
  });
  return count;
}

// The classroom-resources graders set `outputs.result` to a base64-encoded
// JSON ({ version, status: 'pass'|'fail'|'error', tests: [...] }). Decode it
// for the real verdict: the step's `outcome` is always 'success' because the
// graders catch failures internally and exit 0.
function graderPassed(resultBase64?: unknown): boolean {
  // Buffer.from allocates from an object that has a `length`: strings only.
  if (typeof resultBase64 !== 'string' || !resultBase64) return false;
  try {
    const parsed = JSON.parse(Buffer.from(resultBase64, 'base64').toString('utf8'));
    const status = parsed?.status ?? parsed?.tests?.[0]?.status;
    return status === 'pass';
  } catch {
    return false;
  }
}

export interface SaveReportInput {
  sha: string;
  runId: string | null;
  runAttempt: string | null;
  results: AutogradeResults;
}

export type SaveReportOutcome =
  | { ok: true; repeat: true }
  | { ok: true; totalTests: number; passedTests: number };

/**
 * Save a checked report (see `isAutogradeResults`, `isCommitSha`, `runNumber`)
 * as one result row. The workflow retries its post when the answer is lost,
 * so the same attempt of a run can arrive twice: the second is a repeat.
 */
export async function saveReport(
  gitRepoId: string,
  { sha, runId, runAttempt, results }: SaveReportInput
): Promise<SaveReportOutcome> {
  if (runId && runAttempt) {
    const repeat = await getPrisma().autogradingResult.findFirst({
      where: { git_repo_id: gitRepoId, commit_sha: sha, run_id: runId, run_attempt: runAttempt },
      select: { id: true },
    });
    if (repeat) return { ok: true, repeat: true };
  }

  // Each grader's result as a pass/fail outcome, in the { name, outcome }
  // shape the result card renders.
  const entries = Object.entries(results);
  const details: Record<string, { name?: string; outcome: 'success' | 'failure' }> = {};
  let passedTests = 0;
  for (const [id, entry] of entries) {
    const passed = graderPassed(entry?.result);
    if (passed) passedTests += 1;
    details[id] = {
      name:
        typeof entry?.name === 'string'
          ? entry.name.slice(0, AUTOGRADE_MAX_NAME_LENGTH)
          : undefined,
      outcome: passed ? 'success' : 'failure',
    };
  }
  const totalTests = entries.length;
  const conclusion = totalTests > 0 && passedTests === totalTests ? 'success' : 'failure';

  try {
    await recordResult({
      gitRepoId,
      commitSha: sha,
      runId,
      runAttempt,
      conclusion,
      totalTests,
      passedTests,
      details,
    });
  } catch (error: unknown) {
    // Two deliveries of the same attempt raced past the check above: the
    // unique index kept the first.
    if ((error as { code?: string })?.code === 'P2002') return { ok: true, repeat: true };
    throw error;
  }
  return { ok: true, totalTests, passedTests };
}
