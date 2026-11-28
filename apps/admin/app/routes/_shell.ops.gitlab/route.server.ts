import * as gitlabInstanceService from '@classmoji/services/gitlab-instance';
import { platformAuditRow, type PlatformAuditEntry } from '~/utils/audit.server';
import { prisma, requirePlatformAdmin } from '~/utils/db.server';
import type { ActionFunctionArgs, LoaderFunctionArgs } from 'react-router';

/**
 * Self-managed GitLab instances requested at /gitlab/setup. A new one waits
 * here for approval (never automatic): nobody can sign in through it until a
 * platform admin approves it, because everyone at that school would sign in
 * through the requester's OAuth application. Declining deletes the request.
 * Turning an approved one off stops sign-in and new connections through it;
 * classrooms already on it keep working. "Replace credentials" is for when the
 * OAuth application on the instance was deleted, its secret rotated, or the
 * school's Gitlab admin made an instance-wide one to replace a person's.
 */

export interface InstanceRow {
  id: string;
  host: string;
  clientId: string;
  disabled: boolean;
  pending: boolean;
  createdAt: string;
  requester: {
    name: string | null;
    username: string | null;
    email: string | null;
    emailConfirmed: boolean;
    isAdmin: boolean;
    since: string | null;
    note: string | null;
    /** The email's domain is the host's (or a parent of it), e.g. cs.school.edu under school.edu. */
    emailMatchesHost: boolean;
  };
  createdBy: string | null;
  groups: number;
  connections: number;
}

function emailMatchesHost(email: string | null, host: string): boolean {
  const domain = email?.split('@')[1]?.toLowerCase();
  if (!domain) return false;
  const hostname = new URL(host).hostname.toLowerCase();
  return hostname === domain || hostname.endsWith(`.${domain}`);
}

export async function loadGitLabInstances({ request }: LoaderFunctionArgs) {
  await requirePlatformAdmin(request);
  const rows = await gitlabInstanceService.list();
  return {
    defaultHost: gitlabInstanceService.defaultHost(),
    rows: rows.map((r): InstanceRow => ({
      id: r.id,
      host: r.host,
      clientId: r.client_id,
      disabled: Boolean(r.disabled_at),
      pending: !r.approved_at,
      createdAt: r.created_at.toISOString(),
      requester: {
        name: r.requester_name,
        username: r.requester_username,
        email: r.requester_email,
        emailConfirmed: r.requester_email_confirmed,
        isAdmin: r.requester_is_admin,
        since: r.requester_since?.toISOString() ?? null,
        note: r.request_note,
        emailMatchesHost: emailMatchesHost(r.requester_email, r.host),
      },
      createdBy: r.created_by?.name ?? r.created_by?.email ?? null,
      groups: r._count.git_organizations,
      connections: r._count.connections,
    })),
  };
}

/**
 * Approve, decline, turn on or off, and replace credentials each save the
 * change and its platform audit row in ONE transaction (the service runs it):
 * a change that cannot be recorded does not happen, and one that fails (an
 * instance already gone, a decline of an approved one) records nothing, nor
 * does approving an instance already approved (saved and sent as before). The
 * row names the instance and its host; for credentials, the Application ID
 * and that a secret was set, never the secret. A health check reads only.
 */
export async function gitLabInstancesAction({ request }: ActionFunctionArgs) {
  const { user: admin } = await requirePlatformAdmin(request);
  const form = await request.formData();
  const intent = String(form.get('intent') ?? '');
  const instanceId = String(form.get('instanceId') ?? '');
  if (!instanceId) return { error: 'No instance named.' };
  const svc = gitlabInstanceService;

  /** The platform row of a change to this instance, by this admin. */
  const audit = async (
    action: PlatformAuditEntry['action'],
    data: Record<string, string | boolean> = {}
  ) => {
    // The host, so a declined instance (its row deleted) is still named.
    const instance = await prisma.gitLabInstance.findUnique({
      where: { id: instanceId },
      select: { host: true },
    });
    return platformAuditRow({
      actorId: admin.id,
      action,
      targetType: 'gitlab_instance',
      targetId: instanceId,
      data: { host: instance?.host ?? null, ...data },
    });
  };

  try {
    if (intent === 'approve') {
      await svc.approve(instanceId, { audit: await audit('gitlab_instance.approve') });
      return { ok: true };
    }
    if (intent === 'reject') {
      await svc.reject(instanceId, { audit: await audit('gitlab_instance.reject') });
      return { ok: true };
    }
    if (intent === 'toggle') {
      const disabled = form.get('disabled') === 'true';
      await svc.setDisabled(instanceId, disabled, {
        audit: await audit('gitlab_instance.toggle', { disabled }),
      });
      return { ok: true };
    }
    if (intent === 'check') {
      return { health: await svc.checkHealth(instanceId) };
    }
    if (intent === 'credentials') {
      const clientId = String(form.get('clientId') ?? '').trim();
      const clientSecret = String(form.get('clientSecret') ?? '').trim();
      if (!clientId || !clientSecret)
        return { error: 'Both the Application ID and Secret are needed.' };
      await svc.updateCredentials(instanceId, clientId, clientSecret, {
        audit: await audit('gitlab_instance.credentials', {
          client_id: clientId,
          client_secret_set: true,
        }),
      });
      return { ok: true };
    }
  } catch (error: unknown) {
    console.error('[admin] gitlab instance update failed:', error);
    return { error: 'Could not update that instance. Try again.' };
  }
  return { error: 'Unknown action.' };
}
