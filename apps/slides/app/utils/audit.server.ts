/**
 * The slides app's audit rows, through one funnel: every row names its
 * surface (`data.tool`, a `slides:` name, required by the type), and a row
 * written while a platform admin is viewing as the user ("View as") carries
 * `impersonated_by`, the admin's user id, read from the request's server-side
 * session (`requestImpersonator`: the answer the request's slide gate already
 * read). The funnel adds the key, so no route adds it itself.
 *
 * A row is written after its change (`ClassmojiService.audit.record`): a
 * failed write is reported (`audit_miss`), never thrown, so the route answers
 * as it would have.
 */
import type { AuditLogAction, Role } from '@classmoji/database/client';
import type { AuditResourceType } from '@classmoji/services/audit-resource-types';
import { requestImpersonator } from '@classmoji/auth/request-impersonator';
import { ClassmojiService } from '@classmoji/services';

/** A row's `data`: `tool` names the surface; the rest is ids, codes and values. */
export type SlidesAuditData = { tool: `slides:${string}` } & Record<string, unknown>;

export interface SlidesAuditRow {
  user_id: string;
  classroom_id: string;
  role: Role;
  resource_type: AuditResourceType;
  resource_id?: string | null;
  action: AuditLogAction;
  data: SlidesAuditData;
}

/** The row as the audit service takes it, with the viewing admin when there is one. */
export const attributedRow = (row: SlidesAuditRow, impersonatedBy: string | null) =>
  (impersonatedBy
    ? { ...row, data: { ...row.data, impersonated_by: impersonatedBy } }
    : row) as Parameters<typeof ClassmojiService.audit.record>[0];

/** Record a row for something `request` has already changed. */
export const recordAudit = async (request: Request, row: SlidesAuditRow) =>
  ClassmojiService.audit.record(attributedRow(row, await requestImpersonator(request)));
