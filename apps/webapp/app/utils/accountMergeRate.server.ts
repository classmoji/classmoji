/**
 * Per-user token bucket for the account merge (starting a Github proof and
 * confirming a merge share it), so one account cannot send Github sign-ins or
 * try merges in bulk. In memory, like joinLinkRate.server.ts: the webapp runs
 * on one Fly machine. If it ever scales out, this needs a shared store.
 */

/** A burst of 5 attempts, then 10 an hour. */
export const ACCOUNT_MERGE_RATE_LIMIT = { capacity: 5, perHour: 10 } as const;

const buckets = new Map<string, { tokens: number; at: number }>();
const IDLE_MS = 2 * 60 * 60 * 1000;

/** True when the user may try now; false means slow down. */
export function allowAccountMergeAttempt(userId: string, now: number = Date.now()): boolean {
  const { capacity, perHour } = ACCOUNT_MERGE_RATE_LIMIT;
  if (buckets.size > 5000) {
    for (const [k, b] of buckets) if (now - b.at > IDLE_MS) buckets.delete(k);
  }
  const bucket = buckets.get(userId) ?? { tokens: capacity, at: now };
  bucket.tokens = Math.min(capacity, bucket.tokens + ((now - bucket.at) / 3_600_000) * perHour);
  bucket.at = now;
  const allowed = bucket.tokens >= 1;
  if (allowed) bucket.tokens -= 1;
  buckets.set(userId, bucket);
  return allowed;
}
