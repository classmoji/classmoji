import Tasks from '@classmoji/tasks';
import { verifyAutogradeCallbackToken } from '@classmoji/services/autograde-token';
import { reportError } from '@classmoji/utils/error-report';

import type { Route } from './+types/route';

/**
 * POST /api/autograde — autograding results from a student repo's CI (Github
 * Actions or Gitlab CI).
 *
 * The workflow Classmoji commits to a student repo posts here
 * (AUTOGRADE_CALLBACK_URL) instead of straight to Trigger.dev, so it carries no
 * Trigger.dev credential: only its own repo's callback token, checked here
 * before anything runs. A request without a valid token for the repo it names
 * starts nothing, and each repo gets a small budget, so a student can't turn
 * their own workflow into a flood.
 *
 * Results stay advisory (a student can edit their own workflow); the ingest
 * task checks the token again.
 *
 * No session and no Origin check: the caller is a CI job, not a browser, and
 * no cookie is read. The repo's token in the body is the whole gate.
 *
 * The secret is read inside the handler, so a deployment without it answers
 * 503 on this one path instead of failing to boot (and instead of telling
 * every workflow its token is wrong).
 */

interface AutogradeBody {
  payload?: {
    classroomSlug?: unknown;
    repo?: unknown;
    sha?: unknown;
    run_id?: unknown;
    run_attempt?: unknown;
    actor?: unknown;
    token?: unknown;
    results?: unknown;
  };
}

export const MAX_BODY_BYTES = 256 * 1024;
const WINDOW_MS = 60_000;
export const MAX_PER_WINDOW = 20;

// In memory, like feedbackRate.server.ts: the webapp runs on one machine. The
// ingest task holds each repo to the same budget against the database.
const recent = new Map<string, number[]>();

/** Whether this repo may report again now (sliding one-minute window). */
function withinBudget(repo: string, now = Date.now()): boolean {
  const times = (recent.get(repo) ?? []).filter(t => now - t < WINDOW_MS);
  if (times.length >= MAX_PER_WINDOW) {
    recent.set(repo, times);
    return false;
  }
  times.push(now);
  recent.set(repo, times);
  if (recent.size > 10_000) recent.clear();
  return true;
}

/** For tests: forget every repo's budget. */
export function resetAutogradeBudgets(): void {
  recent.clear();
}

/**
 * The body as text, or null once it passes `max` bytes. A declared length over
 * the cap is refused before anything is read; a missing or wrong length cannot
 * get more through, because the read itself stops (and cancels the stream) at
 * the cap. Same shape as `readCappedBody` in apps/errors/src/envelope.ts.
 */
async function readCappedText(request: Request, max: number): Promise<string | null> {
  const declared = request.headers.get('content-length');
  if (declared !== null && /^\d+$/.test(declared.trim()) && Number(declared) > max) return null;
  if (!request.body) return '';
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/** Reported once per process (one object): every CI run would repeat it. */
const SECRET_NOT_SET = new Error('AUTOGRADE_CALLBACK_SECRET is not set');

const str = (value: unknown): string | undefined =>
  typeof value === 'string' || typeof value === 'number' ? String(value) : undefined;

function json(body: unknown, status: number, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...headers },
  });
}

export const loader = async () => json({ error: 'method not allowed' }, 405);

export const action = async ({ request }: Route.ActionArgs) => {
  if (request.method !== 'POST') return json({ error: 'method not allowed' }, 405);

  if (!process.env.AUTOGRADE_CALLBACK_SECRET) {
    console.warn('[api.autograde] AUTOGRADE_CALLBACK_SECRET is not set; refusing');
    reportError(SECRET_NOT_SET, { surface: 'autograde.config', level: 'warning' });
    return json({ error: 'not configured' }, 503);
  }

  const text = await readCappedText(request, MAX_BODY_BYTES);
  if (text === null) return json({ error: 'report too large' }, 413);

  let body: AutogradeBody | null;
  try {
    body = JSON.parse(text) as AutogradeBody | null;
  } catch {
    return json({ error: 'invalid request body' }, 400);
  }

  const payload = body && typeof body === 'object' ? body.payload : undefined;
  const classroomSlug = typeof payload?.classroomSlug === 'string' ? payload.classroomSlug : '';
  const repo = typeof payload?.repo === 'string' ? payload.repo : '';
  const sha = typeof payload?.sha === 'string' ? payload.sha : '';
  const results = payload?.results;
  if (
    !classroomSlug ||
    !repo ||
    !sha ||
    !results ||
    typeof results !== 'object' ||
    Array.isArray(results)
  ) {
    return json({ error: 'missing fields' }, 400);
  }

  const token = typeof payload?.token === 'string' ? payload.token : null;
  if (!verifyAutogradeCallbackToken(classroomSlug, token, { repoPath: repo })) {
    return json({ error: 'invalid token' }, 401);
  }

  if (!withinBudget(repo.toLowerCase())) {
    return json({ error: 'too many reports; try again in a minute' }, 429, { 'Retry-After': '60' });
  }

  const runId = str(payload?.run_id);
  const runAttempt = str(payload?.run_attempt);
  await Tasks.ingestAutogradeResultTask.trigger(
    {
      classroomSlug,
      repo,
      sha,
      run_id: runId,
      run_attempt: runAttempt,
      actor: str(payload?.actor),
      token: token ?? undefined,
      results: results as Record<string, { name?: string; result?: string }>,
    },
    // The workflow retries its post when the answer is lost: the same attempt
    // of a run starts one ingest run, not two.
    runId && runAttempt
      ? {
          idempotencyKey: `autograde:${repo.toLowerCase()}:${sha}:${runId}:${runAttempt}`,
          idempotencyKeyTTL: '1h',
        }
      : undefined
  );
  return json({ accepted: true }, 202);
};
