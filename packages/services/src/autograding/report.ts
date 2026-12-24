/**
 * The shape and the per-repo budget of an autograding report, shared by the
 * two places one arrives: the web app's `POST /api/autograde` and the
 * `ingest_autograde_result` task (which older workflows still call directly).
 * The report is written by a student repo's CI, so nothing in it is trusted.
 */

/** A repo may report this many times per window; the rest are refused. */
export const AUTOGRADE_REPORT_WINDOW_MS = 60_000;
export const AUTOGRADE_MAX_REPORTS_PER_WINDOW = 20;

/**
 * More graders than an assignment has; with the route's body cap it bounds
 * what one report stores. Ids are not length-checked: a workflow derives them
 * from the teacher's test names, which have no limit.
 */
export const AUTOGRADE_MAX_RESULTS = 1000;
export const AUTOGRADE_MAX_NAME_LENGTH = 200;

const COMMIT_SHA = /^[0-9a-f]{7,64}$/i;
const RUN_NUMBER = /^\d{1,20}$/;

export const isCommitSha = (value: unknown): value is string =>
  typeof value === 'string' && COMMIT_SHA.test(value);

/**
 * A run id or attempt: digits on Github (`run_id`, `run_attempt`) and Gitlab
 * (pipeline and job ids). Null when the report carries none, undefined when it
 * carries something else. The run id becomes part of a link, so it is never
 * stored as sent.
 */
export function runNumber(value: unknown): string | null | undefined {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string' && typeof value !== 'number') return undefined;
  const text = String(value);
  return RUN_NUMBER.test(text) ? text : undefined;
}

export type AutogradeResults = Record<string, { name?: string; result?: string }>;

/** `results` as a workflow builds it: grader id to its name and base64 result. */
export function isAutogradeResults(value: unknown): value is AutogradeResults {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const entries = Object.entries(value);
  if (entries.length > AUTOGRADE_MAX_RESULTS) return false;
  return entries.every(([id, entry]) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return false;
    const { name, result } = entry as { name?: unknown; result?: unknown };
    return (
      (name === undefined || name === null || typeof name === 'string') &&
      (result === undefined || result === null || typeof result === 'string')
    );
  });
}
