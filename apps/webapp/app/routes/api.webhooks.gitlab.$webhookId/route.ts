import { createHash } from 'node:crypto';
import Tasks from '@classmoji/tasks';
import { ClassmojiService } from '@classmoji/services';
import { checkDelivery, deliveryId } from '@classmoji/services/gitlab-webhook-check';
import { reportError } from '@classmoji/utils/error-report';
import {
  UploadTooLargeError,
  declaredBodyTooLarge,
  readLimitedBody,
} from '@classmoji/utils/upload-limit';

import type { Route } from './+types/route';

/**
 * POST /api/webhooks/gitlab/:webhookId — project hooks of a school's own
 * Gitlab.
 *
 * Each approved Gitlab has its own address here (the id is random, stored on
 * its `gitlab_instances` row, and not a secret: it only selects whose
 * credentials the delivery is checked against). So approving a school's Gitlab
 * needs no code and no deploy. gitlab.com and gitlab.classmoji.io do not come
 * here: they deliver to Trigger.dev endpoints.
 *
 * In order: find the Gitlab, read the body (capped), check the signature or
 * the token against that Gitlab's own, drop events Classmoji never reads,
 * store the fields the handlers read (a redelivery is stored once, and a
 * Gitlab has a budget per minute), start the task, and answer. The answer
 * means "stored": if the task cannot be started now, `inbound-events-dispatch`
 * starts it from the row.
 *
 * No session and no Origin check: the caller is a Gitlab server, not a
 * browser, and no cookie is read.
 */

/** A push hook lists at most 20 commits; this is far above any real one. */
export const MAX_BODY_BYTES = 1024 * 1024;

function json(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
  });
}

/**
 * Far above a school's busiest minute. Gitlab does not redeliver, so a
 * delivery past it is dropped: the poll still records pushes, issue events
 * are lost.
 */
const MAX_PER_MINUTE = 1200;

const str = (value: unknown): string | undefined => (typeof value === 'string' ? value : undefined);
const num = (value: unknown): number | undefined => (typeof value === 'number' ? value : undefined);
const paths = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter(item => typeof item === 'string') : [];

/**
 * What the handlers read of a delivery (packages/tasks/src/webhooks/gitlab.ts)
 * and nothing else: a hook body also carries names, commit messages and issue
 * text, which have no business in the table. Commit author emails stay: they
 * tell Classmoji's own commits from a student's.
 */
function projection(body: Record<string, unknown>): Record<string, unknown> {
  const project = (body.project ?? {}) as Record<string, unknown>;
  const attrs = (body.object_attributes ?? {}) as Record<string, unknown>;
  const commits = Array.isArray(body.commits) ? (body.commits as Record<string, unknown>[]) : [];
  return JSON.parse(
    JSON.stringify({
      object_kind: str(body.object_kind),
      ref: str(body.ref),
      before: str(body.before),
      after: str(body.after),
      total_commits_count: num(body.total_commits_count),
      commits: commits.map(commit => ({
        added: paths(commit?.added),
        modified: paths(commit?.modified),
        removed: paths(commit?.removed),
        author: { email: str((commit?.author as Record<string, unknown> | undefined)?.email) },
      })),
      project: {
        id: num(project.id),
        default_branch: str(project.default_branch),
        path_with_namespace: str(project.path_with_namespace),
        web_url: str(project.web_url),
      },
      object_attributes: {
        id: num(attrs.id),
        action: str(attrs.action),
        closed_at: str(attrs.closed_at) ?? null,
      },
    })
  );
}

/** The events a handler exists for (the same set the Trigger.dev endpoints filter to). */
function isRead(event: string | null, body: unknown): boolean {
  if (event === 'Push Hook') return true;
  if (event !== 'Issue Hook') return false;
  const action = (body as { object_attributes?: { action?: unknown } } | null)?.object_attributes
    ?.action;
  return action === 'close' || action === 'reopen';
}

export const loader = async () => json({ error: 'method not allowed' }, 405);

export const action = async ({ request, params }: Route.ActionArgs) => {
  if (request.method !== 'POST') return json({ error: 'method not allowed' }, 405);

  const receiver = await ClassmojiService.gitlabInstance.findWebhookReceiver(
    params.webhookId ?? ''
  );
  if (!receiver) return json({ error: 'not found' }, 404);

  if (declaredBodyTooLarge(request.headers, MAX_BODY_BYTES)) {
    return json({ error: 'payload too large' }, 413);
  }
  let raw: Uint8Array;
  try {
    raw = request.body ? await readLimitedBody(request.body, MAX_BODY_BYTES) : new Uint8Array();
  } catch (error: unknown) {
    if (error instanceof UploadTooLargeError) return json({ error: 'payload too large' }, 413);
    throw error;
  }

  const check = checkDelivery(request.headers, raw, receiver);
  if (!check.ok) return json({ error: 'unauthorized' }, 401);

  let body: unknown;
  try {
    body = JSON.parse(new TextDecoder().decode(raw));
  } catch {
    return json({ error: 'invalid request body' }, 400);
  }
  const event = request.headers.get('x-gitlab-event');
  if (!body || typeof body !== 'object' || Array.isArray(body) || !isRead(event, body)) {
    return json({ ignored: true }, 200);
  }

  if (check.signed && !receiver.signedDeliverySeen) {
    await ClassmojiService.gitlabInstance.noteSignedDelivery(receiver.instanceId);
  }

  const accepted = await ClassmojiService.inboundEvent.accept(
    {
      source: 'gitlab',
      scopeId: receiver.instanceId,
      // Gitlab's own id for the delivery, the same across its retries. Servers
      // too old to send one are deduplicated by content.
      dedupKey: deliveryId(request.headers) ?? createHash('sha256').update(raw).digest('hex'),
      event,
      payload: projection(body as Record<string, unknown>) as object,
    },
    { max: MAX_PER_MINUTE, since: new Date(Date.now() - 60_000) }
  );
  if (accepted.limited) {
    return new Response(JSON.stringify({ error: 'too many deliveries' }), {
      status: 429,
      headers: { 'Content-Type': 'application/json', 'Retry-After': '60' },
    });
  }
  const { id, duplicate } = accepted;
  if (duplicate) return json({ accepted: true, duplicate: true }, 200);

  try {
    await Tasks.gitlabInstanceWebhookTask.trigger(
      { eventId: id },
      { idempotencyKey: Tasks.inboundEventRunKey(id), idempotencyKeyTTL: '24h' }
    );
    await ClassmojiService.inboundEvent.markDispatched(id);
  } catch (error: unknown) {
    // Stored, so not lost: the dispatch task starts the run.
    reportError(error, { surface: 'gitlab_webhook.dispatch', tags: { inbound_event_id: id } });
  }
  return json({ accepted: true }, 200);
};
