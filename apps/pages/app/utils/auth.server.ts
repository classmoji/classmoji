import { recordMemberOrNonMemberRefusal } from '@classmoji/auth/refusal-audit';
import { assertClassroomMutationAllowed, type ClassroomStatusInput } from '@classmoji/auth/server';
import { getAuthSession } from '~/utils/db.server.ts';
import { sessionReadFailed } from '~/utils/sessionRead.server.ts';
import { findClassroomRole } from '~/utils/classroomRole.server.ts';
import { confinementOf, sessionInClassroom, type ReaderConfinement } from '~/utils/confined.ts';
import type { PageForContent } from '~/types/pages.ts';

/**
 * Classroom-status mutation gate (SEC4) — the platform-wide rule from
 * `@classmoji/auth`: owners may always mutate; non-owners only while the
 * classroom is ACTIVE (LOCKED and UNPUBLISHED are read-only).
 *
 * Returns the platform's typed 403 Response (JSON body
 * `{ error: 'CLASSROOM_LOCKED' | 'CLASSROOM_UNPUBLISHED', message }`) for the
 * action to RETURN as data, or null when mutation is allowed. Returning (not
 * throwing) matters here: a thrown Response from a fetcher-submitted action
 * escalates to the route ErrorBoundary and unmounts the editor.
 */
export function pageMutationBlocked(
  classroom: { status: ClassroomStatusInput['status'] },
  role: string
): Response | null {
  try {
    assertClassroomMutationAllowed({
      status: classroom.status,
      role: role as ClassroomStatusInput['role'],
    });
    return null;
  } catch (thrown) {
    if (thrown instanceof Response) return thrown;
    throw thrown;
  }
}

interface AssertPageAccessOptions {
  request: Request;
  page: PageForContent;
  accessType?: 'view' | 'edit';
  /**
   * Count only a membership whose invite was accepted, as the class site does
   * (`resolveViewer`): an invited-but-never-joined user is not a member there,
   * and must not be one here either. Off by default for the callers that
   * predate it.
   */
  acceptedOnly?: boolean;
  /**
   * Whether a refusal is recorded in the audit log (on by default). Off for a
   * caller that answers the refusal as a missing record (a 404).
   */
  recordRefusal?: boolean;
  /**
   * Admit an LMS learner's confined session (off by default: editing and every
   * other caller treat it as signed out). Admitted, it is a STUDENT of its own
   * classroom and no session at all on another classroom's page. Only for a
   * reader surface (the media download).
   */
  allowConfined?: boolean;
}

interface PageAccessResult {
  canView: boolean;
  canEdit: boolean;
  membership: { role: string } | null;
  userId: string | null;
}

/**
 * Assert page access with visibility-tier checks.
 *
 * Visibility tiers:
 * - Draft pages: only OWNER/TEACHER can view/edit
 * - Private pages: classroom members can view, OWNER/TEACHER can edit
 * - Public pages: anyone can view, OWNER/TEACHER can edit
 */
/**
 * The audit row of a page-access refusal: the caller's role, or the day's
 * non-member row. Under `acceptedOnly` a caller with only a pending invite has
 * no role in the check; their role is read again here (any invite state) so
 * they are not recorded as a non-member, and a pending member refused viewing
 * is not recorded (the page is one they cannot see yet).
 */
async function recordPageRefusal(
  request: Request,
  page: PageForContent,
  result: PageAccessResult,
  acceptedOnly: boolean,
  accessType: 'view' | 'edit',
  confined: ReaderConfinement | null
): Promise<void> {
  if (!result.userId) return;
  let role = result.membership?.role ?? null;
  if (!role && acceptedOnly) {
    role = await findClassroomRole({
      userId: result.userId,
      classroomId: page.classroom_id,
      confined,
    }).catch(() => null);
    if (role && accessType === 'view') return;
  }
  await recordMemberOrNonMemberRefusal(
    request,
    { userId: result.userId, classroom: { id: page.classroom_id }, role },
    { tool: accessType === 'edit' ? 'pages.edit' : 'pages.view', reason: 'role' }
  );
}

export async function assertPageAccess({
  request,
  page,
  accessType = 'view',
  acceptedOnly = false,
  recordRefusal = true,
  allowConfined = false,
}: AssertPageAccessOptions): Promise<PageAccessResult> {
  const result: PageAccessResult = {
    canView: false,
    canEdit: false,
    membership: null,
    userId: null,
  };

  // Try to get auth (may be null for public pages)
  // A failed read leaves only public pages accessible.
  const authData = sessionInClassroom(
    await getAuthSession(request, { allowConfined }).catch(sessionReadFailed),
    page.classroom_id
  );

  if (authData) {
    result.userId = authData.userId;

    // Their role in this classroom: the highest of the rows they hold there.
    const role = await findClassroomRole({
      userId: authData.userId,
      classroomId: page.classroom_id,
      acceptedOnly,
      confined: confinementOf(authData),
    });

    result.membership = role ? { role } : null;

    if (role) {
      const isStaff = role === 'OWNER' || role === 'TEACHER';
      const isTeachingTeam = isStaff || role === 'ASSISTANT';

      // Edit permissions: staff only
      result.canEdit = isStaff;

      // View permissions by page state
      if (page.is_draft) {
        // Drafts: only teaching team can view
        result.canView = isTeachingTeam;
      } else {
        // Published (private or public): any member can view
        result.canView = true;
      }
    }
  }

  // Public pages: anyone can view (even without auth)
  if (page.is_public && !page.is_draft) {
    result.canView = true;
  }

  // Enforce access. A signed-in caller refused editing is recorded (their
  // role, or the day's non-member row); refused viewing only when they hold
  // no role here: a member refused a draft is a page they cannot see yet.
  const refused = accessType === 'edit' ? !result.canEdit : !result.canView;
  if (refused) {
    if (recordRefusal && (accessType === 'edit' || !result.membership)) {
      await recordPageRefusal(
        request,
        page,
        result,
        acceptedOnly,
        accessType,
        confinementOf(authData)
      );
    }
    throw new Response(
      accessType === 'edit'
        ? 'You do not have permission to edit this page'
        : 'You do not have permission to view this page',
      { status: 403 }
    );
  }

  return result;
}
