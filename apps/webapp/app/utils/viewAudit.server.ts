/**
 * The VIEW row of a staff screen that shows other people's data (the roster,
 * teams, the token ledger, the grading queue, a submission), the web
 * counterpart of the MCP's `auditRead` (apps/mcp/src/mcp/audit.ts): the same
 * resource type and data keys as the MCP row for the same data, under the
 * screen's own `tool` (`web:<area>.<view>`).
 *
 * Written by the loader after its gate, awaited, through the webapp funnel
 * (`addClassroomAuditLog`, which adds `impersonated_by` under View as and
 * writes through the audit service's `record`: a failed write is tried once
 * more, then logged as `audit_miss`, and the page renders as it would have).
 *
 * One row per load of the screen. A row's data holds ids and counts only, and
 * nothing that changes between two loads of the same data, so a revalidation
 * within the audit service's window is counted on the first row (`count`)
 * rather than written again. A HEAD request writes nothing (no data is sent).
 * A prefetch is recorded like a load: the browser can hand the prefetched
 * response to the navigation that follows, which then makes no request of its
 * own.
 *
 * A person reading their OWN state is not recorded: call this only for a
 * screen that shows other people's data to the caller.
 */

import type { AuditResourceType } from '@classmoji/services/audit-resource-types';
import { addClassroomAuditLog } from '~/utils/helpers';

/** What a classroom gate (`assertClassroomAccess` and its wrappers) hands back. */
export interface ViewGate {
  userId: string;
  classroom: { id: string };
  membership: { role: string } | null;
}

export interface ViewRow {
  /** The audit vocabulary's name, the MCP row's for the same data. */
  resourceType: AuditResourceType;
  /** The one record a single-record screen shows (a submission, a team); a list has none. */
  resourceId?: string | null;
  /** The surface: `web:<area>.<view>`. */
  tool: string;
  /** Ids, counts and filters only: never names, emails or free text. */
  data?: Record<string, string | number | boolean | null>;
}

export async function recordView(request: Request, gate: ViewGate, row: ViewRow): Promise<void> {
  if (request.method === 'HEAD') return;
  await addClassroomAuditLog({
    request,
    classroomId: gate.classroom.id,
    userId: gate.userId,
    role: gate.membership?.role,
    action: 'VIEW',
    resourceType: row.resourceType,
    resourceId: row.resourceId ?? null,
    metadata: { tool: row.tool, ...row.data },
  });
}
