/**
 * Audit rows for live editing: COLLAB_JOIN / COLLAB_LEAVE per socket,
 * UPDATE for a person's structural edit of a deck (slides inserted, deleted,
 * moved), and ACCESS_DENIED for a refused join to a doc that exists, in the
 * doc's classroom: a member's with their role, and a signed-in person who
 * holds no role there as that classroom's one non-member row for the day
 * (`recordNonMemberRefusal`, counted). Every row names its surface in
 * `data.tool` (`collab`, or `live_editor` for an edit) and, when a platform
 * admin is viewing as the user ("View as", read from the session at join),
 * carries `impersonated_by`.
 *
 * Every row's resource type is the doc kind's (`COLLAB_AUDIT_RESOURCE`: PAGES
 * or SLIDES), the same name the MCP tools and the checkpoint task write.
 *
 * Fire and forget: an audit failure never blocks or fails a connection, and
 * no join or edit waits for its row. The real sink writes through the audit
 * service's `record`, which tries a failed write once more and then leaves one
 * `audit_miss` line with the row. The writes still in flight are kept, so a
 * shutdown waits for them (`flushPendingAudit`, with a bound) before the
 * process exits. A row skipped because the connection lacks what it needs (a
 * role, the doc's kind or id) leaves one `audit_miss` line too
 * (`noteSkippedAudit`).
 */
import { logAuditMiss } from '@classmoji/services/audit';
import type { AuditResourceType } from '@classmoji/services/audit-resource-types';

export interface AuditEntry {
  userId: string;
  classroomId: string;
  role: string;
  action: 'COLLAB_JOIN' | 'COLLAB_LEAVE' | 'ACCESS_DENIED' | 'UPDATE';
  resourceType: AuditResourceType;
  resourceId: string;
  /** `tool` names the surface: `collab` (joins, leaves, refusals), `live_editor` (edits). */
  data: { tool: string } & Record<string, unknown>;
  /** The platform admin viewing as the user ("View as"): `impersonated_by` on the row. */
  impersonatedBy?: string | null;
}

/** A refused join by someone who holds no role in the doc's classroom. */
export interface NonMemberRefusal {
  userId: string;
  classroomId: string;
  /** The platform admin viewing as them ("View as"): a daily row of its own. */
  impersonatedBy?: string | null;
}

export interface AuditSink {
  record(entry: AuditEntry): Promise<unknown>;
  recordNonMemberRefusal(refusal: NonMemberRefusal): Promise<unknown>;
}

/** The audit writes started and not yet settled (a shutdown waits for them). */
const pending = new Set<Promise<void>>();

/** Keep `write` until it settles; a rejection is logged and dropped. */
function track(write: () => Promise<unknown>, label: string): void {
  const settled = Promise.resolve()
    .then(write)
    .then(
      () => undefined,
      err => {
        console.error(`[collab] audit ${label} failed:`, err);
      }
    )
    .finally(() => pending.delete(settled));
  pending.add(settled);
}

export function recordAudit(sink: AuditSink | undefined, entry: AuditEntry): void {
  if (!sink) return;
  // Called, never awaited: the connection goes on at once.
  track(() => sink.record(entry), `${entry.action} for ${entry.userId}`);
}

export function recordNonMemberRefusal(
  sink: AuditSink | undefined,
  refusal: NonMemberRefusal
): void {
  if (!sink) return;
  // Called, never awaited: a rejection (or a throw) is logged and dropped.
  track(() => sink.recordNonMemberRefusal(refusal), `ACCESS_DENIED for ${refusal.userId}`);
}

/** How many audit writes are still in flight (tests). */
export const pendingAuditCount = (): number => pending.size;

/**
 * Wait for the audit writes still in flight, at most `timeoutMs`: run on
 * shutdown, once every connection has closed (its LEAVE row queued), so the
 * process does not exit with rows half written. Resolves either way.
 */
export async function flushPendingAudit(timeoutMs = 2_000): Promise<void> {
  if (pending.size === 0) return;
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([
    Promise.allSettled([...pending]),
    new Promise<void>(resolve => {
      timer = setTimeout(resolve, timeoutMs);
      timer.unref?.();
    }),
  ]);
  if (timer) clearTimeout(timer);
}

/**
 * A row this server owed but could not build, because the connection lacks
 * what it needs (`missing`, e.g. `role`): one `audit_miss` line with what is
 * known of it, as the audit service leaves for a row it could not write.
 */
export function noteSkippedAudit(missing: string[], row: Record<string, unknown>): void {
  logAuditMiss(`collab: row not written, missing ${missing.join(', ')}`, row);
}

/**
 * The real sink: `ClassmojiService.audit.record` and
 * `ClassmojiService.audit.recordNonMemberRefusal`, neither of which throws for
 * a failed write (each leaves an `audit_miss` line). Every structural UPDATE
 * is its own row; a reconnect's repeated JOIN (or LEAVE) within seconds is
 * counted on the row it repeats.
 */
export function createServiceAuditSink(
  write: (data: {
    user_id: string;
    classroom_id: string;
    role: string;
    action: AuditEntry['action'];
    resource_type: AuditResourceType;
    resource_id: string;
    data: Record<string, unknown>;
  }) => Promise<unknown>,
  nonMemberRefusal: (refusal: NonMemberRefusal) => Promise<unknown>
): AuditSink {
  return {
    record: entry =>
      write({
        user_id: entry.userId,
        classroom_id: entry.classroomId,
        role: entry.role,
        action: entry.action,
        resource_type: entry.resourceType,
        resource_id: entry.resourceId,
        data: entry.impersonatedBy
          ? { ...entry.data, impersonated_by: entry.impersonatedBy }
          : entry.data,
      }),
    recordNonMemberRefusal: refusal =>
      nonMemberRefusal({
        userId: refusal.userId,
        classroomId: refusal.classroomId,
        ...(refusal.impersonatedBy ? { impersonatedBy: refusal.impersonatedBy } : {}),
      }),
  };
}
