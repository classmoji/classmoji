import { NO_SERVICE_AUDIT, type ServiceAudit } from './audit.service.ts';
import * as classroomLifecycleService from './classroomLifecycle.service.ts';
import type { ActiveClassroomSummary } from './planOwner.service.ts';

/**
 * The Free plan's one-active-class rule at classroom creation, shared by the
 * Github and Gitlab create paths.
 *
 * With a free slot, the classroom is created ACTIVE, and the create
 * transaction re-checks under the plan-owner lock (`assertCanCreateActive`),
 * so two creates at once cannot both take the slot. Without one, the page is
 * told which of the creator's classes hold it; picking one ("Archive X and
 * continue") creates the new classroom LOCKED, so it holds no slot while the
 * Github/Gitlab provisioning runs, and only after that succeeds are the old
 * class archived and the new one activated, in one step
 * (`classroomLifecycle.swapActive`). A failed provisioning leaves the old
 * class exactly as it was.
 *
 * Both functions take the lifecycle service they call (the sibling service
 * by default, as `classroomCreate.service.ts` uses them), which their tests
 * stub.
 */

/** The lifecycle calls the gate makes (`classroomLifecycle.service.ts`). */
export interface CreateGateLifecycle {
  allowanceFor: (typeof classroomLifecycleService)['allowanceFor'];
  swapActive: (typeof classroomLifecycleService)['swapActive'];
}

/** What the create page needs to offer "Archive X and continue". */
export interface ActiveClassLimitPayload {
  error: string;
  activeClassLimit: { activeClassrooms: ActiveClassroomSummary[] };
}

export type CreateGate =
  | { ok: true; status: 'ACTIVE' | 'LOCKED'; archiveClassroomId: string | null }
  | { ok: false; response: ActiveClassLimitPayload | { error: string } };

export const limitPayload = (
  message: string,
  activeClassrooms: ActiveClassroomSummary[]
): ActiveClassLimitPayload => ({ error: message, activeClassLimit: { activeClassrooms } });

export const gateClassroomCreate = async (
  userId: string,
  archiveClassroomId: unknown,
  lifecycle: Pick<CreateGateLifecycle, 'allowanceFor'> = classroomLifecycleService
): Promise<CreateGate> => {
  const allowance = await lifecycle.allowanceFor(userId);
  if (allowance.canCreate) return { ok: true, status: 'ACTIVE', archiveClassroomId: null };

  if (typeof archiveClassroomId !== 'string' || !archiveClassroomId) {
    return {
      ok: false,
      response: limitPayload(
        'The Free plan includes one active class at a time. Archive your current class to start another, or upgrade to Pro.',
        allowance.active
      ),
    };
  }
  // Only one of the classes that hold their slot: their own, by construction.
  if (!allowance.active.some(classroom => classroom.id === archiveClassroomId)) {
    return { ok: false, response: { error: 'That class is not one of your active classes.' } };
  }
  return { ok: true, status: 'LOCKED', archiveClassroomId };
};

/** What "Archive X and continue" answers once it has run. */
export interface ArchiveAndContinueResult {
  /** A sentence for the page when the swap could not happen, else null. */
  activationWarning: string | null;
  /** The swap's audit rows: written, or owed and not written. */
  audit: ServiceAudit;
}

/**
 * After provisioning: archive the chosen class and activate the new one.
 * When that could not happen (the new class then stays locked and the old one
 * active), `activationWarning` says so for the page.
 */
export const finishArchiveAndContinue = async ({
  newClassroomId,
  archiveClassroomId,
  userId,
  tool,
  impersonatedBy = null,
  via,
  clientId,
  lifecycle = classroomLifecycleService,
}: {
  newClassroomId: string;
  archiveClassroomId: string;
  userId: string;
  /** Names the surface on the swap's audit rows (`web:classroom.create_archive_and_continue`). */
  tool: string;
  /** The platform admin viewing as the user ("View as"), for the audit rows. */
  impersonatedBy?: string | null;
  /** The surface's marks on the swap's rows (the MCP's `via` and client); none on the web. */
  via?: string;
  clientId?: string | null;
  lifecycle?: Pick<CreateGateLifecycle, 'swapActive'>;
}): Promise<ArchiveAndContinueResult> => {
  try {
    const audit = await lifecycle.swapActive({
      activateClassroomId: newClassroomId,
      archiveClassroomId,
      actorUserId: userId,
      tool,
      ...(impersonatedBy ? { impersonatedBy } : {}),
      ...(via ? { via } : {}),
      ...(clientId ? { clientId } : {}),
    });
    return { activationWarning: null, audit: audit ?? NO_SERVICE_AUDIT };
  } catch (error: unknown) {
    console.error('[create-classroom] archive-and-continue failed:', error);
    return {
      activationWarning:
        'Your new class was created but is still locked, and your other class is still active. Archive it in its Class Settings, then set the new class to Active.',
      audit: NO_SERVICE_AUDIT,
    };
  }
};
