import type { Role } from '@classmoji/database/client';
import type { AuditActor } from '@classmoji/services/audit';
import { requestImpersonator } from './requestImpersonator.ts';

/** The part of a classroom gate's result an actor is built from. */
export interface AuditActorGate {
  userId: string;
  membership: { role: Role } | null | undefined;
}

/**
 * Who a shared service records a change for when the service writes the audit
 * row itself: the gate's user and role, `tool` naming the surface and action
 * (`web:grades.add`, `pages:media.delete`), and the platform admin viewing as
 * the user, if any, from the request's server-side session
 * (`requestImpersonator`, as the webapp's `addClassroomAuditLog` reads it).
 * The caller then writes no row of its own.
 *
 * The webapp's `~/utils/auditActor.server` is this function; the media
 * handlers, which every app mounts, build theirs here.
 */
export async function auditActor(
  request: Request,
  gate: AuditActorGate,
  tool: string
): Promise<AuditActor> {
  const role = gate.membership?.role;
  if (!role) throw new Error(`auditActor(${tool}): the gate resolved no classroom role`);
  return {
    userId: gate.userId,
    role,
    tool,
    impersonatedBy: await requestImpersonator(request),
  };
}
