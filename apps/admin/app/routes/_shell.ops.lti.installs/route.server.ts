import * as lti from '@classmoji/services/lti';
import type { ActionFunctionArgs, LoaderFunctionArgs } from 'react-router';
import type { LtiState } from '~/components/lti';
import { auditListView, platformAuditRow, type PlatformAuditEntry } from '~/utils/audit.server';
import { prisma, requirePlatformAdmin } from '~/utils/db.server';
import {
  launchFields,
  ltiActionError,
  notFound,
  userNames,
  type LaunchField,
} from '~/utils/lti.server';

/**
 * LTI installs: a client ID + deployment ID an owner registered on a platform.
 * Its first launch proves it and stores what that launch showed
 * (`proof_launch`: an LMS name and roles); a platform admin then approves it,
 * which the service refuses while the platform has no login-replay check.
 * While LTI is for platform admins only, its pre-rollout LMS user keys are the only learners a
 * launch may provision.
 *
 * The list names LMS users (the proof launches) and registrants, so each load
 * writes its platform VIEW row before the data goes out (none for HEAD).
 * Each change is saved with its platform row in ONE transaction; the row
 * holds ids and counts, never a launch, a name or a key. A request that
 * changes nothing (the switch already that way, the same keys) writes neither.
 */

export interface InstallRow {
  id: string;
  platform: { id: string; name: string; kind: string; replayChecked: boolean };
  clientId: string;
  deploymentId: string;
  /** A Canvas install's: the school's Canvas address its owner registered (read only here). */
  canvasHost: string | null;
  tenant: string | null;
  apiOrigin: string | null;
  tokenUrl: string | null;
  registeredBy: { id: string; name: string } | null;
  approvedBy: string | null;
  proof: LaunchField[] | null;
  provenAt: string | null;
  approvedAt: string | null;
  state: LtiState;
  createdAt: string;
  courseLinks: number;
  prerolloutKeys: string[];
}

export const installState = (i: {
  disabled_at: Date | null;
  approved_at: Date | null;
  proven_at: Date | null;
}): LtiState =>
  i.disabled_at
    ? 'off'
    : i.approved_at
      ? 'approved'
      : i.proven_at
        ? 'awaiting_approval'
        : 'awaiting_first_launch';

export async function loadLtiInstalls({ request }: LoaderFunctionArgs) {
  const { user: admin } = await requirePlatformAdmin(request);
  const installs = await lti.listInstallsForAdmin();
  const names = await userNames(installs.flatMap(i => [i.registered_by, i.approved_by]));
  const rows = installs.map((i): InstallRow => ({
    id: i.id,
    platform: {
      id: i.platform.id,
      name: i.platform.name,
      kind: i.platform.kind,
      replayChecked: Boolean(i.platform.replay_checked_at),
    },
    clientId: i.client_id,
    deploymentId: i.deployment_id,
    canvasHost: i.canvas_host,
    tenant: i.tenant,
    apiOrigin: i.api_origin,
    tokenUrl: i.token_url,
    registeredBy: i.registered_by
      ? { id: i.registered_by, name: names.get(i.registered_by) ?? 'Unknown' }
      : null,
    approvedBy: i.approved_by ? (names.get(i.approved_by) ?? null) : null,
    proof: launchFields(i.proof_launch),
    provenAt: i.proven_at?.toISOString() ?? null,
    approvedAt: i.approved_at?.toISOString() ?? null,
    state: installState(i),
    createdAt: i.created_at.toISOString(),
    courseLinks: i._count.course_links,
    prerolloutKeys: i.prerollout_user_keys,
  }));
  await auditListView(request, {
    actorId: admin.id,
    action: 'lti.installs.view',
    targetType: 'lti_installs',
    filters: [],
    results: { rows: rows.length, total: rows.length },
  });
  return { rows };
}

const PRE_ROLLOUT_HELP =
  'One LMS user key per line: <platform id>|<sub>, or <platform id>|<tenant>|<sub>; at most 200.';

export async function ltiInstallsAction({ request }: ActionFunctionArgs) {
  const { user: admin } = await requirePlatformAdmin(request);
  const form = await request.formData();
  const intent = String(form.get('intent') ?? '');
  const installId = String(form.get('installId') ?? '');
  if (!installId) return { error: 'No install named.' };

  try {
    const install = await prisma.ltiInstall.findUnique({
      where: { id: installId },
      select: { platform_id: true, disabled_at: true, prerollout_user_keys: true },
    });
    if (!install) return notFound();
    const row = (
      action: PlatformAuditEntry['action'],
      data: Record<string, string | number | boolean> = {}
    ) =>
      platformAuditRow({
        actorId: admin.id,
        action,
        targetType: 'lti_install',
        targetId: installId,
        data: { platform_id: install.platform_id, ...data },
      });

    if (intent === 'approve') {
      await lti.approveInstall(installId, admin.id, { audit: row('lti.install.approve') });
      return { ok: true, intent };
    }
    if (intent === 'disable') {
      const disabled = form.get('disabled') === 'true';
      if (Boolean(install.disabled_at) === disabled) return { ok: true, intent };
      await lti.setInstallDisabled(installId, disabled, {
        audit: row('lti.install.disable', { disabled }),
      });
      return { ok: true, intent };
    }
    if (intent === 'delete') {
      await lti.deleteInstall(installId, { audit: row('lti.install.delete') });
      return { ok: true, intent };
    }
    if (intent === 'prerollout') {
      const keys = lti.parsePrerolloutKeys(String(form.get('keys') ?? ''));
      if (!keys) return { error: PRE_ROLLOUT_HELP };
      if (keys.join('\n') === install.prerollout_user_keys.join('\n')) {
        return { ok: true, intent, keys: keys.length };
      }
      // The count only: each key names an LMS user.
      await lti.setPrerolloutUserKeys(installId, keys, {
        audit: row('lti.install.prerollout_keys', { keys: keys.length }),
      });
      return { ok: true, intent, keys: keys.length };
    }
  } catch (error: unknown) {
    return ltiActionError(error, 'install');
  }
  return { error: 'Unknown action.' };
}
