import type { Prisma } from '@classmoji/database/client';
import type { PlatformAuditRow } from '@classmoji/services/audit';
import { prisma } from '~/utils/db.server';

/** One platform audit row, as the admin app names its parts. */
export interface PlatformAuditEntry {
  actorId: string;
  action:
    | 'impersonate.request'
    | 'delivery.toggle'
    | 'delivery.bulk'
    | 'user.view'
    | 'classroom.view'
    | 'export'
    | 'gitlab_instance.approve'
    | 'gitlab_instance.reject'
    | 'gitlab_instance.toggle'
    | 'gitlab_instance.credentials';
  targetType: 'user' | 'users' | 'classroom' | 'classrooms' | 'gitlab_instance';
  targetId?: string | null;
  classroomId?: string | null;
  data?: Prisma.InputJsonValue;
}

/**
 * The `platform_audit_logs` row `entry` stands for, for a service that saves
 * it in one transaction with the change it records (the Gitlab instance
 * switches: `gitlabInstance.approve(id, { audit })`).
 */
export const platformAuditRow = (entry: PlatformAuditEntry): PlatformAuditRow => ({
  actor_id: entry.actorId,
  action: entry.action,
  target_type: entry.targetType,
  target_id: entry.targetId ?? null,
  classroom_id: entry.classroomId ?? null,
  data: entry.data ?? {},
});

/**
 * Writes one platform audit row (see PlatformAuditLog). Awaited by callers:
 * an action that cannot be recorded does not happen. It returns the Prisma
 * query itself, so an action that changes data passes it, with that change,
 * to `prisma.$transaction([...])`: both are saved or neither is. Feedback
 * actions never come through here (decided for #739).
 */
export const platformAudit = (entry: PlatformAuditEntry) =>
  prisma.platformAuditLog.create({
    data: {
      actor_id: entry.actorId,
      action: entry.action,
      target_type: entry.targetType,
      target_id: entry.targetId ?? null,
      classroom_id: entry.classroomId ?? null,
      data: entry.data,
    },
  });

/**
 * A staff read of other people's data, audited once per admin, target and
 * 10 minutes so reloads and tab switches don't flood the log.
 */
export const auditView = async (entry: {
  actorId: string;
  action: 'user.view' | 'classroom.view';
  targetType: 'user' | 'classroom';
  targetId: string;
  classroomId?: string | null;
  data?: Prisma.InputJsonValue;
}) => {
  const recent = await prisma.platformAuditLog.findFirst({
    where: {
      actor_id: entry.actorId,
      action: entry.action,
      target_id: entry.targetId,
      created_at: { gte: new Date(Date.now() - 10 * 60 * 1000) },
    },
    select: { id: true },
  });
  if (!recent) await platformAudit(entry);
};
