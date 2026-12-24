/**
 * Teaching-staff tools — staff_add / staff_update / staff_remove.
 *
 * ROUTE-DERIVED TIER: the web actions live in
 * apps/webapp/app/routes/admin.$class.staff/action.ts, gated by
 * requireClassroomAdmin — OWNER only for all three. Both that screen and these
 * tools cover the whole staff range (ASSISTANT / TEACHER / OWNER), which is why
 * granting OWNER carries its own confirm gate.
 *
 * Backbone: ClassmojiService.staff.* and staffInvite.* (one code path with the
 * web route). Staff join by accepting an invitation in the web app: staff_add
 * sends one, or sends it again, and staff_remove with an email cancels one.
 * No tool accepts one, on purpose (AGENTS.md): an agent never takes on a role
 * for its user from a link it read.
 *
 * S1: classroomId is ALWAYS ctx.classroom.classroomId, never request input, so
 * every membership lookup inside the service is already classroom-scoped. A
 * login that names nobody, or someone who does not hold that role *here*, comes
 * back as the same `staff_not_found` → the uniform scopedNotFound, so a
 * cross-classroom probe cannot enumerate foreign staff.
 */

import { gitTermsFor } from '../resources/shape.ts';
import {
  ClassmojiService,
  HelperService,
  StaffServiceError,
  waitForRunOutcome,
  type StaffRemovalStart,
  type StaffRole,
  type UngradedSlotsOutcome,
} from '@classmoji/services';
import type { AuditActor } from '@classmoji/services/audit';
import { signStaffInviteToken } from '@classmoji/auth/invite-token';
import { readsAsSamePerson, STAFF_ROLES } from '@classmoji/utils';
import { isValidEmail } from '@classmoji/utils/email';
import { z } from 'zod';
import { ToolError } from '../mcp/errors.ts';
import type { ToolDefinition } from '../mcp/registry.ts';
import {
  noteServiceAudit,
  ok,
  OWNER_ONLY,
  refuseViewAs,
  requireClassroomCtx,
  scopedNotFound,
  serviceActor,
  writeAudit,
} from './shared.ts';

/**
 * Shared prose so all three tools describe the same model. The multi-role rule
 * is the one a caller is most likely to get wrong: roles ADD UP rather than
 * replace, because a membership is unique on (classroom, user, role).
 */
const ROLE_MODEL_NOTE =
  'ASSISTANT is the common case (TAs). Roles are additive: someone who already holds another ' +
  'role in this classroom keeps it and gains this one (they are then treated at their highest ' +
  'role). list_teaching_team shows the current staff, their roles and the open invitations.';

/**
 * Map the service's caller-fixable failures onto tool errors.
 *
 * - `invite_too_soon`, `too_many_invites`, `classroom_closed` → invalid_params
 *   saying what to do.
 * - `staff_not_found` → the uniform scopedNotFound (unknown login and "holds
 *   that role in another classroom" are indistinguishable to the caller).
 * - `no_org_configured` → invalid_params: the classroom is not linked to a git
 *   organization, so staff cannot be managed until that is fixed.
 * - `last_owner` → invalid_params naming the reason: the classroom would be
 *   left with no owner, which is a fixable mistake (add another owner first).
 * - `grader_flag_invalid` → invalid_params: is_grader is meaningless on an
 *   OWNER membership.
 * - `classroom_not_found` is unreachable (the id comes from a resolved ctx) and
 *   anything else is returned unchanged for the registry's generic wrapper.
 */
function mapStaffError(error: unknown): unknown {
  if (!(error instanceof StaffServiceError)) return error;
  switch (error.code) {
    case 'invite_too_soon':
      return new ToolError(
        'invalid_params',
        'This invitation was sent less than a minute ago. Wait a minute first',
        'INVITE_TOO_SOON'
      );
    case 'too_many_invites':
      return new ToolError(
        'invalid_params',
        'This classroom has too many staff invitations. Cancel some first (staff_remove)',
        'TOO_MANY_INVITATIONS'
      );
    case 'classroom_closed':
      return new ToolError(
        'invalid_params',
        'This classroom does not take new staff: it is archived, or it is the Example Course',
        'CLASSROOM_CLOSED'
      );
    case 'staff_not_found':
      return scopedNotFound('Staff member');
    case 'no_org_configured':
      return new ToolError(
        'invalid_params',
        'This classroom has no linked Github organization or Gitlab group — staff cannot be managed'
      );
    case 'last_owner':
      return new ToolError(
        'invalid_params',
        'This is the only owner who has accepted. Another owner has to accept before this one can be removed'
      );
    case 'grader_flag_invalid':
      return new ToolError(
        'invalid_params',
        'is_grader applies to ASSISTANT and TEACHER only — owners do not join the grading pool ' +
          '(they can still be assigned to a submission by hand with grader_assign)'
      );
    case 'ungraded_choice_required': {
      // Refused BEFORE anything is queued: the caller must decide.
      const count = error.ungradedCount ?? 0;
      return new ToolError(
        'invalid_params',
        `They are grader on ${count} ungraded submission${count === 1 ? '' : 's'} and will ` +
          'no longer be an assistant or teacher here. Call again with ungraded_submissions: ' +
          '"reassign" (spread across the other graders), "unassign" (remove them as grader) or ' +
          '"keep" (leave them assigned). Graded submissions are never changed.',
        'UNGRADED_CHOICE_REQUIRED',
        { ungraded_count: count, options: ['reassign', 'unassign', 'keep'] }
      );
    }
    default:
      return error;
  }
}

const emailArg = z
  .string()
  .trim()
  .refine(isValidEmail, 'Invalid email address')
  .meta({ format: 'email' });

interface StaffAddArgs {
  classroom: string;
  email: string;
  role: StaffRole;
  name?: string;
  confirm?: true;
}

/**
 * The raw shape registered with the MCP server (the registry takes a
 * ZodRawShape) and, below it, the same shape closed into an object with the
 * cross-field rule the raw shape cannot express: `confirm` is REQUIRED for
 * OWNER and irrelevant otherwise. Both surfaces are built from this one
 * constant so they cannot drift.
 */
const staffAddShape = {
  classroom: z.string().describe("Classroom reference as 'org/slug'"),
  email: emailArg.describe('Where to send the invitation: any address they read'),
  role: z
    .enum(STAFF_ROLES)
    .describe(
      'ASSISTANT (TA — the usual choice), TEACHER (co-instructor), or OWNER (co-owner: full ' +
        'control, requires confirm:true)'
    ),
  name: z.string().min(1).max(200).optional().describe('Their name, for the email and the list'),
  confirm: z
    .literal(true)
    .optional()
    .describe(
      'Required ONLY when role is OWNER — acknowledges handing over full control of the ' +
        'classroom, including the ability to delete it'
    ),
};

/** staffAddShape + the OWNER-only confirm rule. Exported so tests pin the gate. */
export const staffAddArgsSchema = z.strictObject(staffAddShape).superRefine((args, ctx) => {
  if (args.role === 'OWNER' && args.confirm !== true) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['confirm'],
      message:
        'confirm:true is required when role is OWNER — a co-owner gains full control of the ' +
        'classroom, including deleting it',
    });
  }
});

export const staffAddTool: ToolDefinition<StaffAddArgs> = {
  name: 'staff_add',
  // Sends a REAL email (openWorld). Adds an invitation only: nothing is
  // removed, so not destructive. That holds for role:OWNER too: the extra
  // weight an OWNER grant carries is the confirm gate in staffAddArgsSchema.
  annotations: { destructive: false, openWorld: true },
  title: 'Invite someone to the teaching staff',
  description:
    "Invites someone to the classroom's teaching staff by email, at the given role. Owner only. " +
    'They get an email with a link, open for two weeks: they sign in (or create an account), ' +
    'connect Github or Gitlab, whichever the class runs on, and accept in the web app; no tool ' +
    'accepts for them. Until then they have no access, and list_teaching_team shows them under ' +
    'invitations. To resend an invitation, invite the same address at the same role again: it ' +
    'then lasts two more weeks and the earlier link stops working (at most one email a minute). ' +
    'Someone already on the staff at that role is named and nothing is sent. ' +
    ROLE_MODEL_NOTE +
    ' OWNER requires confirm:true: a co-owner gains full control of the classroom, including ' +
    'deleting it, but is NOT made an admin of the Github organization.',
  scope: 'write',
  roles: OWNER_ONLY,
  // Tighter than the default bucket: every call can send a real email, so
  // cap it at a burst of 5 and roughly 3 per minute sustained.
  rateLimit: { capacity: 5, refillPerSecond: 0.05 },
  inputSchema: staffAddShape,
  handler: async (args, ctx) => {
    const { classroomId } = requireClassroomCtx(ctx);
    refuseViewAs(ctx);

    // The OWNER-only confirm rule lives in the schema; the raw shape the
    // registry hands the SDK cannot carry a cross-field refinement, so it is
    // applied here before anything else runs.
    const parsed = staffAddArgsSchema.safeParse(args);
    if (!parsed.success) {
      throw new ToolError('invalid_params', parsed.error.issues[0]?.message ?? 'Invalid arguments');
    }
    const { email, role, name } = parsed.data;

    let result;
    try {
      // classroomId is ALWAYS the authorized classroom, never request input.
      result = await ClassmojiService.staffInvite.inviteStaff({
        classroomId,
        email,
        role,
        name,
        signLink: signStaffInviteToken,
        // The service records the invitation (STAFF, CREATE or UPDATE) for
        // this caller.
        actor: serviceActor(ctx, 'staff_add'),
      });
    } catch (error) {
      throw mapStaffError(error);
    }

    if (result.status === 'already_member') {
      return ok({
        success: true,
        status: result.status,
        role,
        message: `${result.member} already holds the ${role} role in this classroom. Nothing was sent.`,
      });
    }
    noteServiceAudit(ctx, result.audit);
    return ok({
      success: true,
      status: result.status,
      role,
      email_sent: result.emailSent,
      message: !result.emailSent
        ? 'The invitation is saved, but its email could not be sent. Invite them again to send it.'
        : result.status === 'resent'
          ? 'They were already invited, so the invitation was sent again.'
          : `Invited as ${role}. They have no access until they accept.`,
    });
  },
};

interface StaffUpdateArgs {
  classroom: string;
  login: string;
  role: StaffRole;
  is_grader: boolean;
}

export const staffUpdateTool: ToolDefinition<StaffUpdateArgs> = {
  name: 'staff_update',
  // Flips one flag on our own DB row: no deletion, no GitHub call, and setting
  // the same value twice is a no-op → idempotent.
  annotations: { destructive: false, idempotent: true, openWorld: false },
  title: 'Update a teaching-staff member',
  description:
    'Sets whether a staff member is a grader (is_grader) on their membership at the given role in ' +
    'this classroom. Owner only. Only grader-flagged ASSISTANT and TEACHER members take part in ' +
    'grader_assign_bulk RANDOM distribution; owners do not join the grading pool (grader_assign ' +
    'can still name an owner), so role:OWNER is refused here. Because roles are additive, the role argument picks WHICH membership to ' +
    'update for someone who holds more than one. Identify them by GitHub username; ' +
    'list_teaching_team shows the current staff and their roles.',
  scope: 'write',
  roles: OWNER_ONLY,
  inputSchema: {
    classroom: z.string().describe("Classroom reference as 'org/slug'"),
    login: z.string().min(1).max(100).describe('The staff member GitHub username'),
    role: z
      .enum(STAFF_ROLES)
      .describe('Which membership to update — ASSISTANT or TEACHER (OWNER has no grader flag)'),
    is_grader: z.boolean().describe('Whether this staff member grades submissions'),
  },
  handler: async (args, ctx) => {
    const classroom = requireClassroomCtx(ctx);

    let updated;
    try {
      // Role-scoped inside the service: a user who is both OWNER and ASSISTANT
      // here has two membership rows and only the named one is touched. The
      // service records a change of the flag (STAFF, UPDATE) for this caller;
      // a flag already at that value records nothing.
      updated = await ClassmojiService.staff.updateStaff({
        classroomId: classroom.classroomId,
        login: args.login,
        role: args.role,
        isGrader: args.is_grader,
        actor: serviceActor(ctx, 'staff_update'),
      });
    } catch (error) {
      throw mapStaffError(error);
    }
    noteServiceAudit(ctx, updated.audit);

    return ok({ success: true, login: args.login, role: args.role, is_grader: args.is_grader });
  },
};

/** What happens to a removed grader's ungraded submissions (HelperService.startStaffRemoval). */
const UNGRADED_CHOICES = ['reassign', 'unassign', 'keep'] as const;
type UngradedChoiceArg = (typeof UNGRADED_CHOICES)[number];

interface StaffRemoveArgs {
  classroom: string;
  login?: string;
  email?: string;
  role: StaffRole;
  confirm: true;
  ungraded_submissions?: UngradedChoiceArg;
}

/** One shape for both surfaces (the registry's raw shape and the guard below). */
const staffRemoveShape = {
  classroom: z.string().describe("Classroom reference as 'org/slug'"),
  login: z.string().min(1).max(100).optional().describe('The staff member GitHub username'),
  email: emailArg
    .optional()
    .describe('Instead of login: the address of an open invitation to cancel'),
  role: z.enum(STAFF_ROLES).describe('Which role to remove — the other roles they hold survive'),
  confirm: z
    .literal(true)
    .describe('Must be true — acknowledges this can remove the user from the GitHub org'),
  ungraded_submissions: z
    .enum(UNGRADED_CHOICES)
    .optional()
    .describe(
      'Required when they grade ungraded submissions and keep no ASSISTANT/TEACHER role: ' +
        'reassign, unassign or keep'
    ),
};

/**
 * staff_remove's whole budget, measured from handler entry (the same shape as
 * form_teams_run in ./formTeams.ts): the connector's own timeout is ~60 s. The
 * removal wait gets what is left minus SETTLE_RESERVE_MS, so the inline settle
 * (at most UNGRADED_INLINE_LIMIT slots, four at a time) still fits. If, after
 * the wait, less than MIN_SETTLE_MS remains, nothing is moved and the reply
 * says to call again — the follow-up path finishes it.
 */
const HANDLER_BUDGET_MS = 45_000;
const SETTLE_RESERVE_MS = 12_000;
const MIN_SETTLE_MS = 8_000;

/** The response and audit fields describing what became of the ungraded slots. */
function describeUngraded(outcome: UngradedSlotsOutcome) {
  return {
    choice: outcome.choice,
    total: outcome.total,
    reassigned_to: Object.fromEntries(outcome.reassigned.map(r => [r.login, r.count])),
    unassigned: outcome.unassigned + outcome.alreadyCovered,
    // Of `unassigned`: the grader planned for them had left the grader pool.
    ...(outcome.unassignedIneligible > 0
      ? { unassigned_grader_ineligible: outcome.unassignedIneligible }
      : {}),
    kept: outcome.kept,
    failed: outcome.failed,
    // Above the inline limit the moves run in the background: the numbers
    // are the plan those runs carry out.
    queued: outcome.queued,
    ...(outcome.fallback ? { fallback: outcome.fallback } : {}),
  };
}

/** A member or an invitation, never both. Exported so tests pin it and the confirm gate. */
export const staffRemoveArgsSchema = z
  .strictObject(staffRemoveShape)
  .refine(args => (args.login === undefined) !== (args.email === undefined), {
    message: 'Give login for a staff member, or email for an open invitation',
  });

type StaffRemoveTool = ToolDefinition<StaffRemoveArgs>;

export const staffRemoveTool: StaffRemoveTool = {
  name: 'staff_remove',
  // Can remove the user from the GitHub org entirely → destructive + openWorld.
  // Requires confirm:true (enforced by the schema).
  annotations: { destructive: true, openWorld: true },
  title: 'Remove a teaching-staff member from the classroom',
  description:
    'Removes one role (login), or cancels an open invitation (email). Owner only, requires ' +
    'confirm:true. Any other role they hold here survives with its access. A background ' +
    'workflow removes them ' +
    'from the classroom GitHub staff team unless another staff role keeps them on it, and, if no ' +
    'other class of theirs is there, from the GitHub organization (an unaccepted invitation is ' +
    'withdrawn; org owners stay). The last owner cannot be removed. open_invitations in ' +
    'the response may be theirs too (matched_by address or name): check with the owner, then ' +
    'cancel them. UNGRADED SUBMISSIONS: if this leaves them with no grader-flagged ' +
    'ASSISTANT or TEACHER role while they are grader on submissions with no grade yet, ' +
    'ungraded_submissions is required and the refusal gives the count. reassign spreads them ' +
    'over the other eligible graders, least-loaded per assignment (unassigns when there are ' +
    'none); unassign removes them as grader; keep leaves them. Graded submissions never ' +
    'change. Slots move only after the removal finishes, so this call waits for it. If it is ' +
    'still running (removal_pending) or the slots newly need a decision (needs_decision), ' +
    'nothing changes: call again with the same login, role and ungraded_submissions once ' +
    'list_teaching_team no longer shows the role. The response reports ungraded_submissions: ' +
    'reassigned_to (count per grader login), unassigned, kept, failed; and ' +
    'launch_block_applies when this was the last staff role holding off their removal as a ' +
    'student.',
  scope: 'write',
  roles: OWNER_ONLY,
  // Same tight bucket as staff_add: every call can revoke GitHub organization
  // access, so cap it at a burst of 5 and roughly 3 per minute sustained.
  rateLimit: { capacity: 5, refillPerSecond: 0.05 },
  inputSchema: staffRemoveShape,
  handler: async (args, ctx) => {
    // The wait is budgeted from HERE: everything before it counts.
    const entry = Date.now();
    const classroom = requireClassroomCtx(ctx);

    // confirm:true is in the schema the SDK validates, and re-parsed here so the
    // gate is structural rather than dependent on that one validation running
    // (same belt-and-braces as staff_add).
    const parsed = staffRemoveArgsSchema.safeParse(args);
    if (!parsed.success) {
      throw new ToolError('invalid_params', parsed.error.issues[0]?.message ?? 'Invalid arguments');
    }

    const classroomId = classroom.classroomId;
    const { login, email, role } = parsed.data;
    const choiceArg = parsed.data.ungraded_submissions ?? null;
    // Who the removal's row, the plan-owner hand-off and the grader moves
    // are recorded for.
    const actor = serviceActor(ctx, 'staff_remove');

    if (login === undefined) {
      refuseViewAs(ctx);
      const { cancelled, audit } = await ClassmojiService.staffInvite.cancelInvites(
        classroomId,
        { email: email!, role },
        actor
      );
      if (cancelled === 0) throw scopedNotFound('Invitation');
      noteServiceAudit(ctx, audit);
      return ok({
        success: true,
        invitation_cancelled: true,
        role,
        message: 'Invitation cancelled. The link in their email no longer works.',
      });
    }

    let started: StaffRemovalStart;
    try {
      // The shared entry point resolves the target from the DB by (classroom,
      // login, role) and builds the removal-task payload ENTIRELY server-side.
      // Its refusals (not found, last owner) run first, then the
      // ungraded-submissions refusal (requireChoice): nothing is queued or
      // moved until the caller has decided.
      started = await HelperService.startStaffRemoval({
        classroomId,
        login,
        role,
        ungradedSubmissions: choiceArg,
        requireChoice: true,
        actor,
      });
    } catch (error) {
      // The follow-up to a removal that could not finish settling: the role is
      // already gone, and the caller is now giving the decision for the slots
      // that were left. Only a real open removal qualifies
      // (staff.previewLeftoverSlots); anything else stays the uniform not-found.
      if (choiceArg && error instanceof StaffServiceError && error.code === 'staff_not_found') {
        return settleLeftover(ctx, actor, {
          classroomId,
          login,
          role,
          choice: choiceArg,
        });
      }
      throw mapStaffError(error);
    }
    // Whether this role was the last staff row holding off a removal block
    // (a failed read leaves the note out: the removal is queued).
    const blockApplies = await ClassmojiService.ltiBlock
      .staffRemovalAppliesBlock({ classroomId, userId: started.userId, role: started.role })
      .catch(() => null);
    const blockNote =
      blockApplies === 'applies'
        ? ' They were removed as a student earlier, so once this role goes they cannot join ' +
          'again as a student (LMS launches, the class invite link) until you lift the block ' +
          'with roster_block_lift.'
        : blockApplies === 'applies_enrolled'
          ? // Their removal as a student never finished: the STUDENT row is still there.
            " They're still on the roster as a student, and once this role goes their LMS " +
            'launches are blocked. Remove them as a student with roster_remove_student, or ' +
            'lift the block with roster_block_lift.'
          : '';
    const blockField = blockApplies
      ? {
          launch_block_applies: true,
          ...(blockApplies === 'applies_enrolled' ? { still_enrolled: true } : {}),
        }
      : {};

    // Slots move only once the removal has SUCCEEDED. Wait (bounded) whenever
    // they hold ungraded slots at all — not only when these are at stake — so
    // a second call removing their other role sees this one finished.
    let removal: 'queued' | 'completed' | 'failed' | 'pending' = 'queued';
    let outcome: UngradedSlotsOutcome | null = null;
    // Why a completed removal still leaves the slots open for a follow-up call.
    let followup: 'needs_decision' | 'settle_deferred' | null = null;
    let strandedCount = 0;
    if (started.heldUngradedCount > 0) {
      const timeoutMs = Math.max(0, entry + HANDLER_BUDGET_MS - SETTLE_RESERVE_MS - Date.now());
      const waited = await waitForRunOutcome(started.runId, { timeoutMs });
      removal =
        waited.outcome === 'completed'
          ? 'completed'
          : waited.outcome === 'failed'
            ? 'failed'
            : 'pending';

      if (removal === 'completed' && started.choice) {
        if (entry + HANDLER_BUDGET_MS - Date.now() < MIN_SETTLE_MS) {
          followup = 'settle_deferred';
        } else {
          outcome = await HelperService.settleUngradedSlots({
            classroomId,
            graderId: started.userId,
            choice: started.choice,
            departingName: started.name || started.login,
            expectedCount: started.ungradedCount,
            // Each move is recorded as its grader rows; this tool's STAFF row
            // sums them up (`ungraded_submissions`).
            actor,
          });
          noteServiceAudit(ctx, outcome.audit);
        }
      } else if (removal === 'completed') {
        // Nothing was at stake when this call started, but a parallel removal
        // of their other role may have finished too: ask again, now.
        strandedCount = await ClassmojiService.staff.countStrandedSlots(
          classroomId,
          started.userId
        );
        if (strandedCount > 0) followup = 'needs_decision';
      }
    }

    const ungraded = outcome
      ? describeUngraded(outcome)
      : followup === 'needs_decision'
        ? { needs_decision: true, count: strandedCount }
        : followup === 'settle_deferred' || (removal === 'pending' && started.choice)
          ? { choice: started.choice, pending: true, count: started.ungradedCount }
          : started.choice
            ? // At stake, but the removal did not finish: nothing was moved.
              { choice: started.choice, total: started.ungradedCount, moved: 0 }
            : null;

    // The markers staff.previewLeftoverSlots accepts for a follow-up call
    // (`removal: 'pending'`, `followup`) are kept on this tool's rows only.
    noteServiceAudit(
      ctx,
      await ClassmojiService.staff.recordStaffRemoval(actor, {
        classroomId,
        userId: started.userId,
        login: started.login,
        role: started.role,
        choice: started.choice,
        removal,
        followup,
        ungraded,
      })
    );

    if (removal === 'failed') {
      throw new ToolError(
        'internal',
        `The removal of the ${started.role} role failed in the background. Nothing was changed ` +
          'on their ungraded submissions. Check list_teaching_team and try again.'
      );
    }

    // Invitations here that read as theirs: they could still accept one.
    const theirs = (await ClassmojiService.staffInvite.listInvites(classroomId)).flatMap(
      ({ name, email, role: invitedRole, state }) => {
        const matched_by = readsAsSamePerson(started, { name, email });
        return matched_by ? [{ name, email, role: invitedRole, state, matched_by }] : [];
      }
    );
    // The owner is about to read those addresses.
    if (theirs.length > 0) {
      await writeAudit(ctx, {
        action: 'VIEW',
        resource_type: 'STAFF',
        data: { tool: 'staff_remove', invitations: theirs.length },
      });
    }
    const openInvitations = theirs.length > 0 ? { open_invitations: theirs } : {};

    if (removal === 'pending') {
      return ok({
        success: true,
        queued: true,
        removal_pending: true,
        login: started.login,
        user_id: started.userId,
        role: started.role,
        ...(ungraded ? { ungraded_submissions: ungraded } : {}),
        ...openInvitations,
        ...blockField,
        message:
          (started.choice
            ? `Removal of the ${started.role} role is still running, so their ${started.ungradedCount} ` +
              'ungraded submissions were NOT changed. Once list_teaching_team no longer shows the ' +
              'role, call staff_remove again with the same login, role and ungraded_submissions.'
            : `Removal of the ${started.role} role is still running in the background.`) +
          blockNote,
      });
    }

    const again =
      'call staff_remove again with the same login and role and ungraded_submissions ' +
      '(reassign, unassign or keep).';
    return ok({
      success: true,
      queued: removal === 'queued',
      ...(removal === 'completed' ? { removal_completed: true } : {}),
      login: started.login,
      user_id: started.userId,
      role: started.role,
      ...(ungraded ? { ungraded_submissions: ungraded } : {}),
      ...blockField,
      ...openInvitations,
      message:
        (followup === 'needs_decision'
          ? `Removed the ${started.role} role. Another removal finished at the same time, so they ` +
            `are no longer a grader here and are assigned ${strandedCount} ungraded ` +
            `submission${strandedCount === 1 ? '' : 's'}. Nothing was changed; ${again}`
          : followup === 'settle_deferred'
            ? `Removed the ${started.role} role, but there was no time left to move their ` +
              `${started.ungradedCount} ungraded submissions; nothing was changed. To finish, ${again}`
            : removal === 'completed'
              ? `Removed the ${started.role} role.`
              : gitTermsFor(ctx).platform === 'Gitlab'
                ? `Removal of the ${started.role} role queued — updating their class subgroup access on Gitlab in the background.`
                : `Removal of the ${started.role} role queued — removing the Github staff team membership (and org access if they hold no other role there) in the background.`) +
        blockNote,
    });
  },
};

/**
 * The second half of a removal that could not finish settling (removal_pending,
 * needs_decision or a deferred settle): the role is gone, a staff_remove audit
 * row for this user and role marks the removal open (< 24h), the person keeps
 * no grader-flagged ASSISTANT/TEACHER role here and still holds ungraded slots
 * — so carry out the decision now. Anyone else is the same uniform not-found
 * as any other miss. `keep` changes nothing and records nothing.
 */
async function settleLeftover(
  ctx: Parameters<StaffRemoveTool['handler']>[1],
  actor: AuditActor,
  {
    classroomId,
    login,
    role,
    choice,
  }: { classroomId: string; login: string; role: StaffRole; choice: UngradedChoiceArg }
) {
  let leftover;
  try {
    leftover = await ClassmojiService.staff.previewLeftoverSlots({ classroomId, login, role });
  } catch (error) {
    throw mapStaffError(error);
  }

  if (choice === 'keep') {
    return ok({
      success: true,
      changed: false,
      login: leftover.login,
      user_id: leftover.userId,
      role,
      message: 'Nothing changed; their ungraded submissions stay assigned to them.',
    });
  }

  const outcome = await HelperService.settleUngradedSlots({
    classroomId,
    graderId: leftover.userId,
    choice,
    departingName: leftover.name || leftover.login,
    expectedCount: leftover.ungradedCount,
    // Each move is recorded as its grader rows; the STAFF row below sums them up.
    actor,
  });
  noteServiceAudit(ctx, outcome.audit);
  const ungraded = describeUngraded(outcome);

  noteServiceAudit(
    ctx,
    await ClassmojiService.staff.recordLeftoverSettled(actor, {
      classroomId,
      userId: leftover.userId,
      login: leftover.login,
      role,
      choice,
      ungraded,
    })
  );

  return ok({
    success: true,
    removal_already_done: true,
    login: leftover.login,
    user_id: leftover.userId,
    role,
    ungraded_submissions: ungraded,
    message: 'The role was already removed; their ungraded submissions have now been handled.',
  });
}
