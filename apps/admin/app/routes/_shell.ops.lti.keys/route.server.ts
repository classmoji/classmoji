import { TOOL_KEY_CACHE_WAIT_MS, createToolKey, listToolKeys } from '@classmoji/auth/lti-tool-key';
import { ltiToolUrls } from '@classmoji/services/lti';
import type { ActionFunctionArgs, LoaderFunctionArgs } from 'react-router';
import { platformAuditRow } from '~/utils/audit.server';
import { requirePlatformAdmin } from '~/utils/db.server';

/**
 * Classmoji's own LTI signing keys, published at /lti/jwks.json. "Generate"
 * makes the first key, which may sign at once; "Rotate" makes a new one that
 * may sign a day later, once LMS key caches have fetched it, and the older key
 * retires then. Both are one call, saved with its platform row in ONE
 * transaction; the row says whether it was a rotation, never a key.
 */

export interface ToolKeyRow {
  id: string;
  kid: string;
  createdAt: string;
  signsFrom: string;
  retiredAt: string | null;
  canSign: boolean;
}

export async function loadLtiToolKeys({ request }: LoaderFunctionArgs) {
  await requirePlatformAdmin(request);
  const keys = await listToolKeys();
  return {
    /** Where LMSs read them, whole. */
    jwksUrl: ltiToolUrls()?.jwksUrl ?? '/lti/jwks.json',
    /** How long after it is made a rotated key starts signing. */
    rotationWaitMs: TOOL_KEY_CACHE_WAIT_MS,
    rows: keys.map((k): ToolKeyRow => ({
      id: k.id,
      kid: k.kid,
      createdAt: k.createdAt.toISOString(),
      signsFrom: k.signsFrom.toISOString(),
      retiredAt: k.retiredAt?.toISOString() ?? null,
      canSign: k.canSign,
    })),
  };
}

export async function ltiToolKeysAction({ request }: ActionFunctionArgs) {
  const { user: admin } = await requirePlatformAdmin(request);
  const form = await request.formData();
  if (String(form.get('intent') ?? '') !== 'create') return { error: 'Unknown action.' };
  try {
    const rotation = (await listToolKeys()).some(k => k.canSign && !k.retiredAt);
    const key = await createToolKey({
      audit: platformAuditRow({
        actorId: admin.id,
        action: 'lti.key.create',
        targetType: 'lti_tool_key',
        data: { rotation },
      }),
    });
    return { ok: true, rotation, signsFrom: key.signsFrom.toISOString() };
  } catch (error: unknown) {
    console.error('[admin] lti tool key create failed:', error);
    return { error: 'Could not make a key. Try again.' };
  }
}
