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
