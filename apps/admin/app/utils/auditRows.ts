/**
 * How the classroom and person pages print a classroom audit row. The
 * resource type is printed by its current name (`auditResourceLabel`), so a
 * row written before the vocabulary converged reads the same as a new one
 * about the same thing ("assignment", whether the row says ASSIGNMENTS or
 * ASSIGNMENT).
 */
import { isSystemAuditData } from '@classmoji/services/audit';
import { auditResourceLabel } from '@classmoji/services/audit-resource-types';

interface StoredRow {
  action: string;
  resource_type: string;
  data: unknown;
}

/** The row's `data.tool`, or null. */
export const auditTool = (data: unknown): string | null =>
  data && typeof data === 'object' && 'tool' in data
    ? String((data as { tool?: unknown }).tool)
    : null;

/**
 * The job or webhook a system row was written by (`data.actor` 'system', no
 * user; its `data.tool` names the source), or null for a person's row. The
 * marker is recognised by the audit service's own `isSystemAuditData`; the
 * database ties the same marker to a null user.
 */
export const auditSystemSource = (data: unknown): string | null => {
  if (!isSystemAuditData(data)) return null;
  const { tool } = data as { tool?: unknown };
  return typeof tool === 'string' && tool ? tool : 'unknown';
};

/** "update assignment", "access denied pages": the classroom page's activity line. */
export const classroomActivityText = (row: StoredRow): string =>
  `${row.action.toLowerCase().replace('_', ' ')} ${auditResourceLabel(row.resource_type, auditTool(row.data))}`;

/** "Created tags", "Changed assignment": a person's change history line. */
export const personHistoryText = (row: StoredRow): string =>
  `${row.action === 'CREATE' ? 'Created' : row.action === 'DELETE' ? 'Deleted' : 'Changed'} ${auditResourceLabel(row.resource_type, auditTool(row.data))}`;
