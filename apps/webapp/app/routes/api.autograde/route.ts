import { randomUUID } from 'node:crypto';
import Tasks from '@classmoji/tasks';
import { ClassmojiService } from '@classmoji/services';
import {
  AUTOGRADE_MAX_REPORTS_PER_WINDOW,
  AUTOGRADE_REPORT_WINDOW_MS,
  isAutogradeResults,
  isCommitSha,
  runNumber,
} from '@classmoji/services/autograde-report';
import { reportError } from '@classmoji/utils/error-report';
import {
  UploadTooLargeError,
  declaredBodyTooLarge,
  readLimitedBody,
} from '@classmoji/utils/upload-limit';

import type { Route } from './+types/route';

/**
 * POST /api/autograde — autograding results from a student repo's CI (Github
 * Actions or Gitlab CI).
 *
 * The workflow Classmoji commits to a student repo posts here
 * (AUTOGRADE_CALLBACK_URL) instead of straight to Trigger.dev, so it carries no
 * Trigger.dev credential: only its own repo's report token.
 *
 * The token says which repository reports. A `cmag_…` token is looked up by
 * its hash, and the classroom and repo named in the body are not read; a
 * workflow written before those carries an HMAC of its classroom and repo
 * path, accepted until the repo has a `cmag_` one. A request without a valid
 * token starts nothing.
 *
 * In order: read the body (capped), check its shape, resolve the token, hold
 * the repo to its budget and store the report (one step, under a lock per
 * repo; a second post while one is being stored is answered 429 and the
 * workflow tries again), start the task, and answer 202. The budget counts the repo's stored
 * reports in the database, so it is the same on every machine. 202 means "stored": if the task cannot be started
 * now, `inbound-events-dispatch` starts it from the row. A second post of the
 * same attempt of a run is stored once.
 *
 * Results stay advisory (a student can edit their own workflow).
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
    token?: unknown;
    results?: unknown;
  };
}

export const MAX_BODY_BYTES = 256 * 1024;
export const MAX_PER_WINDOW = AUTOGRADE_MAX_REPORTS_PER_WINDOW;

/**
 * The body as text, or null once it passes `max` bytes. A declared length over
 * the cap is refused before anything is read; a missing or wrong length cannot
 * get more through, because the read itself stops (and cancels the stream) at
 * the cap.
 */
async function readCappedText(request: Request, max: number): Promise<string | null> {
  if (declaredBodyTooLarge(request.headers, max)) return null;
  if (!request.body) return '';
  try {
    return new TextDecoder().decode(await readLimitedBody(request.body, max));
  } catch (error: unknown) {
    if (error instanceof UploadTooLargeError) return null;
    throw error;
  }
}

/** Reported once per process (one object): every CI run would repeat it. */
const SECRET_NOT_SET = new Error('AUTOGRADE_CALLBACK_SECRET is not set');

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
  const sha = payload?.sha;
  const results = payload?.results;
  if (!payload || typeof payload !== 'object' || !sha || !results) {
    return json({ error: 'missing fields' }, 400);
  }
  const runId = runNumber(payload.run_id);
  const runAttempt = runNumber(payload.run_attempt);
  if (
    !isCommitSha(sha) ||
    runId === undefined ||
    runAttempt === undefined ||
    !isAutogradeResults(results)
  ) {
    return json({ error: 'invalid fields' }, 400);
  }

  const reporter = await ClassmojiService.autogradeReport.resolveReporter({
    token: payload.token,
    classroomSlug: payload.classroomSlug,
    repo: payload.repo,
  });
  if (!reporter) return json({ error: 'invalid token' }, 401);
  const { gitRepoId } = reporter;

  const accepted = await ClassmojiService.inboundEvent.accept(
    {
      source: 'autograde',
      scopeId: gitRepoId,
      // The workflow retries its post when the answer is lost: the same
      // attempt of a run is stored once. A workflow from before attempts were
      // sent has nothing to tell two reports apart by.
      dedupKey: runId && runAttempt ? `${sha.toLowerCase()}:${runId}:${runAttempt}` : randomUUID(),
      payload: { sha, run_id: runId, run_attempt: runAttempt, results },
    },
    { max: MAX_PER_WINDOW, since: new Date(Date.now() - AUTOGRADE_REPORT_WINDOW_MS), strict: true }
  );
  if (accepted.limited) {
    return json({ error: 'too many reports; try again in a minute' }, 429, { 'Retry-After': '60' });
  }
  const { id, duplicate } = accepted;
  if (duplicate) return json({ accepted: true }, 202);

  try {
    await Tasks.ingestAutogradeReportTask.trigger(
      { eventId: id },
      { idempotencyKey: Tasks.inboundEventRunKey(id), idempotencyKeyTTL: '24h' }
    );
    await ClassmojiService.inboundEvent.markDispatched(id);
  } catch (error: unknown) {
    // Stored, so not lost: the dispatch task starts the run.
    reportError(error, { surface: 'autograde.dispatch', tags: { inbound_event_id: id } });
  }
  return json({ accepted: true }, 202);
};
