/**
 * Per-user token buckets for the account merge, so one account cannot send
 * Github sign-ins, try merges or ask for previews in bulk. Starting a Github
 * proof and confirming a merge share one; the preview (a read, but one that
 * looks through every table) has its own. In memory, like
 * joinLinkRate.server.ts, so each webapp machine counts for itself: with two
 * machines a person may get twice the numbers below. The limit only slows
 * things down; what a merge may do is decided by the proof.
 */

/** A burst of 5 attempts, then 10 an hour. */
export const ACCOUNT_MERGE_RATE_LIMIT = { capacity: 5, perHour: 10 } as const;
/** The preview: a burst of 20, then 60 an hour. */
export const ACCOUNT_MERGE_PREVIEW_RATE_LIMIT = { capacity: 20, perHour: 60 } as const;

const buckets = new Map<string, { tokens: number; at: number }>();
const IDLE_MS = 2 * 60 * 60 * 1000;

/** True when the user may try now; false means slow down. */
export function allowAccountMergeAttempt(
  userId: string,
  now: number = Date.now(),
  kind: 'attempt' | 'preview' = 'attempt'
): boolean {
  const { capacity, perHour } =
    kind === 'preview' ? ACCOUNT_MERGE_PREVIEW_RATE_LIMIT : ACCOUNT_MERGE_RATE_LIMIT;
  const key = `${kind}:${userId}`;
  if (buckets.size > 5000) {
    for (const [k, b] of buckets) if (now - b.at > IDLE_MS) buckets.delete(k);
  }
  const bucket = buckets.get(key) ?? { tokens: capacity, at: now };
  bucket.tokens = Math.min(capacity, bucket.tokens + ((now - bucket.at) / 3_600_000) * perHour);
  bucket.at = now;
  const allowed = bucket.tokens >= 1;
  if (allowed) bucket.tokens -= 1;
  buckets.set(key, bucket);
  return allowed;
}
