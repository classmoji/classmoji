import * as lti from '@classmoji/services/lti';
import type { ActionFunctionArgs, LoaderFunctionArgs } from 'react-router';
import { platformAuditRow, type PlatformAuditEntry } from '~/utils/audit.server';
import { prisma, requirePlatformAdmin } from '~/utils/db.server';
import { ltiActionError, notFound, userNames } from '~/utils/lti.server';

/**
 * LTI platforms: the LMSs Classmoji accepts launches from. A platform admin
 * adds one (Coursera's comes with the migration that seeds it; any other is
 * entered here), edits it, records or clears its login-replay check, and
 * turns it off or on. Adding or editing one first reads its keys URL
 * (`probePlatformKeys`): a platform whose keys cannot be read is not saved.
 * An edit moves its proven installs' API origin and token URL with it, and
 * an edit of a URL (issuer, auth, keys, token or API origin) or of
 * `multi_tenant` clears every install's approval. The kind and
 * `multi_tenant` cannot change once an install has been proven, or while LMS
 * users hold keys of the platform: the form shows them as fixed then, and the
 * service refuses an edit of either. Each change is saved with its
 * `platform_audit_logs` row in ONE transaction (the service runs it): a
 * change that cannot be recorded does not happen. The row holds the
 * platform's id, its kind and which fields changed (an edit also names the
 * installs it unapproved or moved); never its name or URLs. A request that
 * changes nothing (an edit with the same values, a switch already that way)
 * writes neither.
 */

export const PLATFORM_KINDS = ['canvas', 'coursera', 'other'] as const;
export type PlatformKind = (typeof PLATFORM_KINDS)[number];

const PLATFORM_FIELDS = [
  'name',
  'issuer',
  'auth_url',
  'keys_url',
  'token_url',
  'api_origin',
  'multi_tenant',
  'kind',
] as const;

export interface PlatformRow {
  id: string;
  name: string;
  issuer: string;
  authUrl: string;
  keysUrl: string;
  tokenUrl: string;
  apiOrigin: string;
  multiTenant: boolean;
  kind: PlatformKind;
  replayCheckedAt: string | null;
  replayCheckedBy: string | null;
  disabled: boolean;
  installs: number;
  courseLinks: number;
  /** The kind and `multi_tenant` can no longer change (`lti.isPlatformFrozen`). */
  frozen: boolean;
}

export async function loadLtiPlatforms({ request }: LoaderFunctionArgs) {
  await requirePlatformAdmin(request);
  const platforms = await lti.listPlatforms();
  const [names, frozen] = await Promise.all([
    userNames(platforms.map(p => p.replay_checked_by)),
    Promise.all(platforms.map(p => lti.isPlatformFrozen(p))),
  ]);
  return {
    rows: platforms.map((p, i): PlatformRow => ({
      id: p.id,
      name: p.name,
      issuer: p.issuer,
      authUrl: p.auth_url,
      keysUrl: p.keys_url,
      tokenUrl: p.token_url,
      apiOrigin: p.api_origin,
      multiTenant: p.multi_tenant,
      kind: p.kind,
      replayCheckedAt: p.replay_checked_at?.toISOString() ?? null,
      replayCheckedBy: p.replay_checked_by ? (names.get(p.replay_checked_by) ?? null) : null,
      disabled: Boolean(p.disabled_at),
      installs: p._count.installs,
      courseLinks: p._count.course_links,
      frozen: frozen[i],
    })),
  };
}

/** The platform form as typed, or null when the kind is not one of the three. */
function readPlatformInput(form: FormData): lti.PlatformInput | null {
  const kind = String(form.get('kind') ?? '');
  if (!(PLATFORM_KINDS as readonly string[]).includes(kind)) return null;
  const field = (name: string) => String(form.get(name) ?? '');
  return {
    name: field('name'),
    issuer: field('issuer'),
    auth_url: field('auth_url'),
    keys_url: field('keys_url'),
    token_url: field('token_url'),
    api_origin: field('api_origin'),
    multi_tenant: form.get('multi_tenant') === 'on' || form.get('multi_tenant') === 'true',
    kind: kind as PlatformKind,
  };
}

export async function ltiPlatformsAction({ request }: ActionFunctionArgs) {
  const { user: admin } = await requirePlatformAdmin(request);
  const form = await request.formData();
  const intent = String(form.get('intent') ?? '');
  const platformId = String(form.get('platformId') ?? '');

  const row = (
    action: PlatformAuditEntry['action'],
    targetId: string,
    data: Record<string, string | number | boolean | string[]>
  ) => platformAuditRow({ actorId: admin.id, action, targetType: 'lti_platform', targetId, data });

  try {
    if (intent === 'create') {
      const input = readPlatformInput(form);
      if (!input) return { error: 'Choose a kind.' };
      await lti.createPlatform(input, {
        audit: id =>
          row('lti.platform.create', id, { kind: input.kind, multi_tenant: input.multi_tenant }),
      });
      return { ok: true, intent };
    }

    if (!platformId) return { error: 'No platform named.' };
    const current = await prisma.ltiPlatform.findUnique({ where: { id: platformId } });
    if (!current) return notFound();

    if (intent === 'update') {
      const input = readPlatformInput(form);
      if (!input) return { error: 'Choose a kind.' };
      // Which fields change, by name, for the row (checked and normalized as
      // the service stores them; a refused value throws here, as it would there).
      const next = lti.checkPlatformInput(input);
      const changed = PLATFORM_FIELDS.filter(f => next[f] !== current[f]);
      if (changed.length === 0) return { ok: true, intent, replayReset: false };
      const { replayReset } = await lti.updatePlatform(platformId, input, {
        audit: result =>
          row('lti.platform.update', platformId, {
            kind: next.kind,
            multi_tenant: next.multi_tenant,
            changed: [...changed],
            unapproved_count: result.unapprovedCount,
            unapproved_installs: result.unapprovedInstalls,
            moved_count: result.movedCount,
            moved_installs: result.movedInstalls,
            ended_session_users: result.endedSessionUsers,
          }),
      });
      return { ok: true, intent, replayReset };
    }
    if (intent === 'replay_check') {
      const passed = form.get('passed') === 'true';
      if (Boolean(current.replay_checked_at) === passed) return { ok: true, intent };
      await lti.setPlatformReplayCheck(platformId, admin.id, passed, {
        audit: row('lti.platform.replay_check', platformId, { kind: current.kind, passed }),
      });
      return { ok: true, intent };
    }
    if (intent === 'disable') {
      const disabled = form.get('disabled') === 'true';
      if (Boolean(current.disabled_at) === disabled) return { ok: true, intent };
      await lti.setPlatformDisabled(platformId, disabled, {
        audit: row('lti.platform.disable', platformId, { kind: current.kind, disabled }),
      });
      return { ok: true, intent };
    }
  } catch (error: unknown) {
    return ltiActionError(error, 'platform');
  }
  return { error: 'Unknown action.' };
}
