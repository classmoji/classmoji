/**
 * Payload builder for the `remove_user_from_organization` task.
 *
 * The task reads a small, fixed set of fields: the classroom id and slug (the
 * membership delete and the GitHub team name), and the git-organization fields
 * the provider factory resolves (getGitProvider in ../git/index.ts). Run
 * payloads are stored and rendered by the task runner, so the payload is built
 * field by field from those — handing over a whole classroom or organization
 * record would ship every column on it, including the ones no task reads.
 *
 * Shared by staff.service.removeStaff, the web Students action and the MCP
 * roster_remove_student tool so all produce the identical shape from the same
 * list of fields.
 */
import type { AuditActor } from './audit.service.ts';

/**
 * How long a caller waits for Trigger.dev to accept a removal run before
 * answering that it was not started. One attempt, no retries: an outage
 * answers within this budget, not after the SDK's backoff.
 */
export const REMOVAL_TRIGGER_TIMEOUT_MS = 5_000;

/**
 * How long a removal's idempotency key holds. It only has to cover a retry of
 * a trigger that timed out but reached Trigger.dev after all, so it is short:
 * Trigger.dev clears the key of a run that failed but keeps it for one that
 * completed or was cancelled, and a long key would hand a later retry that old
 * run instead of a new one. The key names the membership, which a completed
 * removal deletes, so a removal of the same person after they join again is a
 * new run.
 */
export const REMOVAL_IDEMPOTENCY_TTL = '2m';

/** Thrown when the removal trigger did not answer within its budget. */
export class RemovalTriggerTimeout extends Error {}

/** Answers `promise`, or throws RemovalTriggerTimeout after `ms`. */
export const withinRemovalBudget = <T>(
  promise: Promise<T>,
  ms: number = REMOVAL_TRIGGER_TIMEOUT_MS
): Promise<T> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new RemovalTriggerTimeout(`no answer in ${ms} ms`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
};

/** The classroom fields the removal task reads. */
export interface RemoveUserClassroom {
  id: string;
  slug: string;
}

/** The git-organization fields the provider factory resolves. */
export interface RemoveUserGitOrganization {
  id: string;
  login: string;
  provider: string;
  github_installation_id: string | null;
  base_url: string | null;
  /** GitLab: the connection whose token acts on the group, and its instance. */
  gitlab_connection_id: string | null;
  gitlab_instance_id: string | null;
  provider_id: string | null;
}

export interface RemoveUserPayload {
  user: { id: string; login: string | null; has_accepted_invite: boolean };
  classroom: RemoveUserClassroom;
  gitOrganization: RemoveUserGitOrganization | null;
  role: string;
  /** Who asked for the removal: a plan-owner hand-off it causes is audited as them. */
  actorUserId: string | null;
  /** The platform admin viewing as that person ("View as"), only when there is one. */
  impersonatedBy?: string;
  /**
   * Who the run records the membership removal for once it has deleted the
   * row (`classroomMembership.remove`: STUDENT_ROSTER or STAFF / DELETE,
   * `removal: 'completed'`), copied field by field from the caller's actor.
   * Every removal names one (web and MCP, student and staff); a staff
   * removal's caller also writes its own row, with what became of the
   * ungraded submissions, once it knows the outcome, when it has something
   * to add (`staff.recordStaffRemoval`). Optional: a run without it records
   * nothing.
   */
  auditActor?: AuditActor;
}

/**
 * Build the task payload from a loaded classroom record (with its
 * git_organization) and the membership being removed.
 *
 * A classroom with no linked git organization yields `gitOrganization: null`;
 * the task asserts on it and stops, exactly as it does for any other payload
 * that cannot name an organization.
 */
export const buildRemoveUserPayload = ({
  user,
  classroom,
  role,
  actorUserId = null,
  impersonatedBy = null,
  auditActor = null,
}: {
  user: { id: string; login: string | null; has_accepted_invite: boolean };
  classroom: {
    id: string;
    slug: string;
    git_organization?: {
      id: string;
      login: string;
      provider: string;
      github_installation_id?: string | null;
      base_url?: string | null;
      gitlab_connection_id?: string | null;
      gitlab_instance_id?: string | null;
      provider_id?: string | null;
    } | null;
  };
  role: string;
  actorUserId?: string | null;
  impersonatedBy?: string | null;
  auditActor?: AuditActor | null;
}): RemoveUserPayload => {
  const gitOrganization = classroom.git_organization;

  return {
    user: {
      id: user.id,
      login: user.login,
      has_accepted_invite: user.has_accepted_invite,
    },
    classroom: { id: classroom.id, slug: classroom.slug },
    gitOrganization: gitOrganization
      ? {
          id: gitOrganization.id,
          login: gitOrganization.login,
          provider: gitOrganization.provider,
          github_installation_id: gitOrganization.github_installation_id ?? null,
          base_url: gitOrganization.base_url ?? null,
          // Without these a GitLab classroom's removal can't reach GitLab.
          gitlab_connection_id: gitOrganization.gitlab_connection_id ?? null,
          gitlab_instance_id: gitOrganization.gitlab_instance_id ?? null,
          provider_id: gitOrganization.provider_id ?? null,
        }
      : null,
    role,
    actorUserId,
    ...(impersonatedBy ? { impersonatedBy } : {}),
    ...(auditActor
      ? {
          auditActor: {
            userId: auditActor.userId,
            role: auditActor.role,
            tool: auditActor.tool,
            ...(auditActor.impersonatedBy ? { impersonatedBy: auditActor.impersonatedBy } : {}),
            ...(auditActor.clientId !== undefined ? { clientId: auditActor.clientId } : {}),
            ...(auditActor.via ? { via: auditActor.via } : {}),
          },
        }
      : {}),
  };
};
