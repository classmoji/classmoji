import { assertProTier, getAuthSession, requireClassroomStaff } from '@classmoji/auth/server';
import { refusalRecorded } from '@classmoji/auth/refusal-audit';
import { isSlugOrId } from '@classmoji/utils';
import type { AuditResourceType } from '@classmoji/services/audit-resource-types';

/**
 * The classroom-status mutation gate, re-exported from the platform package it
 * now lives in.
 *
 * It moved out of this file when the webapp grew a forms list of its own: two
 * apps apply the same rule, the webapp cannot import from apps/pages, and a
 * second copy is a second thing to keep in step. Re-exported under the name the
 * four forms routes here already import, so none of them changed.
 */
export { formMutationBlocked } from '@classmoji/auth/server';

/**
 * The forms subtree's gate.
 *
 * Composes the audited platform guards rather than cloning them: staff access
 * comes from `requireClassroomStaff` (OWNER | TEACHER, denials auto-logged,
 * classroom-status entry rule applied), the Pro decision from the lifted
 * `assertProTier`. Nothing here re-implements a role check.
 *
 * WHY EVERY LOADER *AND* ACTION MUST CALL IT: `root.tsx` exempts the public
 * fill paths from the login redirect, and an exemption that recognizes shapes
 * cannot also be a second wall behind the routes it exempts. For the forms
 * subtree the route-level gate is the wall. A loader-only gate would leave the
 * status select, the delete button, and the builder's save as unauthenticated
 * POST endpoints — the classic "the list is protected so the mutations must be"
 * mistake.
 */

/** The forms vocabulary in audit rows, shared with the webapp redirect route. */
const FORMS_RESOURCE = 'FORMS' as const satisfies AuditResourceType;

/**
 * Redirect a session-less caller to the webapp login, the way `root.tsx` does,
 * instead of letting the platform guard's bare 401 surface.
 *
 * Both are safe — neither serves any data — but they are not equally useful. On
 * a document request the root loader and this one race, and which of a redirect
 * and a 401 the client ends up seeing is a framework detail. Answering with the
 * same redirect from both makes an anonymous GET of an admin forms path land on
 * the login page deterministically, which is what the gate spec asserts.
 *
 * `url` is the loader's normalized one: on a client-side navigation the request
 * is the `.data` fetch, which is not a page to come back to.
 */
const loginRedirect = (url: URL): Response => {
  const webappUrl = process.env.WEBAPP_URL || 'http://localhost:3000';
  return new Response(null, {
    status: 302,
    headers: { Location: `${webappUrl}?redirect=${encodeURIComponent(url.href)}` },
  });
};

export interface FormAdminContext {
  userId: string;
  classroom: { id: string; slug: string; name?: string | null; status?: string };
  membership: { role: string };
  /** The platform admin viewing as `userId` ("View as"), else null: for audit rows. */
  impersonatedBy: string | null;
}

/**
 * Assert the caller may manage forms in this classroom: signed in, OWNER or
 * TEACHER, and the classroom is on Pro.
 *
 * Order matters. Access first, Pro second: a stranger probing `/{slug}/forms`
 * must not learn a classroom's billing tier, and running the subscription
 * lookup before the membership check would answer differently for a Pro
 * classroom than for a free one.
 *
 * @throws Response 302 (no session), 403 (not staff, or not Pro), 404 (no such
 *   classroom) — thrown, so route loaders let them propagate.
 */
export async function assertFormAdmin(
  classroomSlug: string,
  { request, url }: { request: Request; url: URL },
  options: {
    action?: string;
    /** For a write: the tool a plan refusal is recorded under (an ACCESS_DENIED row, reason `plan`). */
    writeTool?: string;
  } = {}
): Promise<FormAdminContext> {
  // What cannot be a slug names no classroom, unread. The answers are the
  // guard's own, in its order: the session first, then the classroom.
  if (!isSlugOrId(classroomSlug)) {
    if (!(await getAuthSession(request, { allowConfined: true }))) throw loginRedirect(url);
    throw new Response('Classroom not found', {
      status: 404,
      headers: { 'Content-Type': 'text/plain' },
    });
  }

  let access;
  try {
    access = await requireClassroomStaff(request, classroomSlug, {
      resourceType: FORMS_RESOURCE,
      action: options.action ?? 'access',
    });
  } catch (thrown) {
    if (thrown instanceof Response && thrown.status === 401) throw loginRedirect(url);
    throw thrown;
  }

  if (options.writeTool) {
    const gate = access as unknown as FormAdminContext;
    await refusalRecorded(
      request,
      {
        userId: gate.userId,
        classroom: gate.classroom,
        role: gate.membership?.role,
        impersonatedBy: gate.impersonatedBy,
      },
      { tool: options.writeTool, reason: 'plan' },
      () => assertProTier(classroomSlug)
    );
  } else {
    await assertProTier(classroomSlug);
  }

  return access as unknown as FormAdminContext;
}
