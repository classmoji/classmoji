import { namedAction } from '~/utils/namedAction.server';

import {
  ClassmojiService,
  HelperService,
  StaffServiceError,
  ungradedCountsBeforeSettling,
  ungradedOutcomeCounts,
  type StaffRemovalStart,
  type UngradedChoice,
  type UngradedSlotsOutcome,
} from '@classmoji/services';
import { signStaffInviteToken } from '@classmoji/auth/invite-token';
import { STAFF_ROLE_NOUN, STAFF_ROLES, type StaffRole } from '@classmoji/utils';
import { normalizeEmail, INVALID_EMAIL_MESSAGE } from '@classmoji/utils/email';
import { reportError } from '@classmoji/utils/error-report';
import { ActionTypes } from '~/constants';
import { waitForRunCompletion } from '~/utils/helpers';
import { auditActor } from '~/utils/auditActor.server';
import { requireClassroomAdmin, assertClassroomMutationAllowed } from '~/utils/routeAuth.server';
import type { Route } from './+types/route';
import { recordMutationRefusal, recordRefusal } from '@classmoji/auth/refusal-audit';
import type { StaffRemovalBlock } from '@classmoji/services/lti-block';

/**
 * The role is client input, so it is checked here rather than trusted. The
 * service asserts it again (`invalid_role`) — this only buys a message that
 * names the problem.
 */
const parseRole = (value: unknown): StaffRole | null =>
  typeof value === 'string' && (STAFF_ROLES as readonly string[]).includes(value)
    ? (value as StaffRole)
    : null;

/**
 * The login is client input in exactly the way the role is, so it gets the same
 * treatment: checked here, where the answer is an inline message, rather than
 * left to throw somewhere downstream and surface as a 500 through the route
 * error boundary.
 *
 * SHAPE ONLY. Login rules differ by provider (GitHub allows alphanumerics and
 * dashes; GitLab also dots and underscores), so this asks for a plausible
 * single token and leaves the question of who it is to the service, which
 * answers with staff_not_found.
 */
const parseLogin = (value: unknown): string | null => {
  if (typeof value !== 'string') return null;
  const login = value.replace('@', '').trim();
  return login.length > 0 && login.length <= 100 && !/\s/.test(login) ? login : null;
};

/** The grader flag reaches a Prisma boolean column — anything else is a 500. */
const parseGraderFlag = (value: unknown): boolean | null =>
  typeof value === 'boolean' ? value : null;

/** The owner's optional name for the person: anything but some text is none. */
const parseName = (value: unknown): string | null =>
  typeof value === 'string' && value.trim().length > 0 ? value.trim() : null;

/** Invitation ids, which the service looks up in this classroom only. */
const parseIds = (value: unknown): string[] =>
  Array.isArray(value)
    ? value.filter((id): id is string => typeof id === 'string').slice(0, 50)
    : [];

/** What happens to a removed grader's ungraded submissions (see HelperService.startStaffRemoval). */
const UNGRADED_CHOICES = [
  'reassign',
  'unassign',
  'keep',
] as const satisfies readonly UngradedChoice[];

/**
 * null → no choice sent (keep, the old behaviour); undefined → a value that is
 * not one of the three, refused rather than guessed at.
 */
const parseUngradedChoice = (value: unknown): UngradedChoice | null | undefined => {
  if (value === undefined || value === null) return null;
  return typeof value === 'string' && (UNGRADED_CHOICES as readonly string[]).includes(value)
    ? (value as UngradedChoice)
    : undefined;
};

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/**
 * Said when removing this role makes a removal block written for them apply.
 * `done`: the removal run is known to have completed, so the role is gone.
 */
const blockAppliesNote = (block: NonNullable<StaffRemovalBlock>, done: boolean) => {
  if (block === 'applies') {
    return (
      "They were removed as a student earlier, so they can't rejoin as a student until you let " +
      'them back in from Students.'
    );
  }
  // Their removal as a student never finished: the STUDENT row is still there.
  return (
    "They're still on the roster as a student, and " +
    (done
      ? 'their LMS launches are now blocked.'
      : 'once the role is gone, their LMS launches will be blocked.') +
    ' Remove them as a student, or let them back in, from Students.'
  );
};
const withBlockNote = (text: string, block: StaffRemovalBlock, done: boolean) =>
  block ? `${text.endsWith('.') ? text : `${text}.`} ${blockAppliesNote(block, done)}` : text;

/** The success callout: the removal, then what became of the ungraded slots. */
const removalMessage = (ungraded: UngradedSlotsOutcome | null): string => {
  if (!ungraded) return 'Staff member removed';

  const parts = ['Staff member removed.'];
  const subs = (n: number) => plural(n, 'ungraded submission', 'ungraded submissions');

  if (ungraded.choice === 'keep') {
    parts.push(`${subs(ungraded.kept)} still assigned to them.`);
  } else {
    const moved = ungraded.reassigned.reduce((sum, r) => sum + r.count, 0);
    if (moved > 0) {
      const who = ungraded.reassigned.map(r => `${r.login} ${r.count}`).join(', ');
      parts.push(
        ungraded.queued
          ? `${subs(moved)} being reassigned in the background (${who}).`
          : `${subs(moved)} reassigned (${who}).`
      );
    }
    if (ungraded.fallback === 'no_eligible_graders') {
      parts.push('No other graders are available, so their submissions were unassigned instead.');
    }
    const dropped = ungraded.unassigned + ungraded.alreadyCovered;
    if (dropped > 0) {
      parts.push(
        `${subs(dropped)} ${ungraded.queued ? 'being unassigned in the background' : 'unassigned'}.`
      );
    }
    if (ungraded.unassignedIneligible > 0) {
      parts.push(
        `${plural(ungraded.unassignedIneligible, 'was', 'were')} unassigned because the grader picked for them is no longer a grader.`
      );
    }
  }
  if (ungraded.failed > 0) {
    parts.push(
      `${plural(ungraded.failed, 'submission', 'submissions')} could not be changed and still list them as grader.`
    );
  }
  return parts.join(' ');
};

/**
 * Turn a StaffServiceError into the sentence the instructor needs.
 *
 * Each of these is a different thing to go and fix, so collapsing them into one
 * "Failed to…" (which is what this route used to do) hid the only useful part of
 * the failure. Anything that is not a StaffServiceError is a bug or an outage,
 * not a caller mistake, and keeps the generic fallback.
 */
const staffErrorMessage = (error: unknown, fallback: string, isGitLab = false): string => {
  if (!(error instanceof StaffServiceError)) return fallback;

  switch (error.code) {
    case 'invalid_email':
      return INVALID_EMAIL_MESSAGE;
    case 'invite_too_soon':
      return 'That invitation was just sent. Wait a minute before sending it again.';
    case 'classroom_closed':
      return 'This class does not take new staff: it is archived, or it is the Example Course.';
    case 'too_many_invites':
      return 'This class has too many invitations. Cancel some before inviting more people.';
    case 'staff_not_found':
      return 'That person no longer holds that role in this class — reload the page.';
    case 'no_org_configured':
      return isGitLab
        ? 'This classroom has no linked Gitlab group, so staff cannot be managed yet.'
        : 'This classroom has no linked Github organization, so staff cannot be managed yet.';
    case 'last_owner':
      return 'This is the only owner who has accepted. Another owner has to accept their invite before this one can be removed.';
    case 'grader_flag_invalid':
      return 'The grader flag applies to assistants and teachers only — owners do not join the grading pool.';
    case 'invalid_role':
      return 'That is not a teaching-staff role.';
    default:
      return fallback;
  }
};

/**
 * Mutations for the Teaching Staff screen — OWNER only, and this gate is this
 * action's OWN.
 *
 * React Router runs the matched LEAF action first; a parent layout loader only
 * runs afterwards, for revalidation. So nothing about sitting under /admin gates
 * anything here. The route's LOADER reads at the teaching-team tier (an
 * assistant may see who is on the team); these writes are deliberately narrower
 * and must stay that way. Granting OWNER in particular is an owner-only act:
 * this gate is the only thing standing behind the client's confirmation dialog.
 */
export const action = async ({ request, params }: Route.ActionArgs) => {
  const classSlug = params.class!;

  const gate = await requireClassroomAdmin(request, classSlug, {
    resourceType: 'STAFF',
    action: 'manage_staff',
  });
  const { classroom, membership } = gate;
  await recordMutationRefusal(
    request,
    { userId: gate.userId, classroom, role: membership?.role },
    'web:admin.staff'
  );
  assertClassroomMutationAllowed({ status: classroom.status, role: membership!.role });
  const isGitLab = classroom.git_organization?.provider === 'GITLAB';

  /**
   * Invitations go out under the owner's name and hand out roles in their
   * class, so a platform admin viewing as them sends and cancels none.
   */
  const refusedViewingAs = async (action: string = ActionTypes.SAVE_USER) => {
    if (!gate.impersonatedBy) return null;
    await recordRefusal(
      request,
      {
        userId: gate.userId,
        classroom,
        role: membership?.role,
        impersonatedBy: gate.impersonatedBy,
      },
      { tool: 'web:admin.staff', reason: 'impersonating' }
    );
    return {
      action,
      error: 'Staff invitations are not available while viewing as another user.',
    };
  };

  // namedAction picks the branch from the query string, so the branch is known
  // even when the body is not readable — which is what decides the ActionTypes
  // below. Getting that wrong would leave the progress callout the client
  // opened spinning until the page unmounted, since the two are matched by it.
  const isRemoval = new URL(request.url).search.startsWith('?/removeStaff');

  let data: Record<string, unknown>;
  try {
    const body = await request.json();
    if (typeof body !== 'object' || body === null || Array.isArray(body)) {
      throw new Error('body is not an object');
    }
    data = body as Record<string, unknown>;
  } catch {
    return {
      action: isRemoval ? ActionTypes.REMOVE_USER : ActionTypes.SAVE_USER,
      error: 'Could not read that request. Reload the page and try again.',
    };
  }

  return namedAction(request, {
    /** Inviting an address that is invited already sends the email again: that is Resend. */
    async inviteStaff() {
      const refused = await refusedViewingAs();
      if (refused) return refused;

      const role = parseRole(data.role);
      if (!role) {
        return { action: ActionTypes.SAVE_USER, error: 'Pick a role for this staff member.' };
      }
      const email = normalizeEmail(data.email);
      if (!email) return { action: ActionTypes.SAVE_USER, error: INVALID_EMAIL_MESSAGE };

      try {
        // Roles are ADDITIVE: accepting one while holding a different role
        // here adds a membership rather than replacing theirs.
        const result = await ClassmojiService.staffInvite.inviteStaff({
          classroomId: classroom.id,
          email,
          role,
          name: parseName(data.name),
          signLink: signStaffInviteToken,
          // The service records the invitation for this owner.
          actor: await auditActor(request, gate, 'web:staff.invite'),
        });
        if (result.status === 'already_member') {
          return {
            action: ActionTypes.SAVE_USER,
            error: `${result.member} is already ${STAFF_ROLE_NOUN[role]} in this class.`,
          };
        }
        if (!result.emailSent) {
          return {
            action: ActionTypes.SAVE_USER,
            error: 'The invitation is saved, but the email was not sent. Use Resend to try again.',
          };
        }
        return {
          action: ActionTypes.SAVE_USER,
          success:
            result.status === 'resent'
              ? `Sent the invitation to ${email} again`
              : `Invited ${email} as ${STAFF_ROLE_NOUN[role]}`,
        };
      } catch (error: unknown) {
        console.error('inviteStaff failed:', error);
        return {
          action: ActionTypes.SAVE_USER,
          error: staffErrorMessage(error, 'Could not send the invitation. Please try again.'),
        };
      }
    },

    async cancelInvite() {
      const refused = await refusedViewingAs();
      if (refused) return refused;
      const { cancelled } = await ClassmojiService.staffInvite.cancelInvites(
        classroom.id,
        { ids: parseIds([data.inviteId]) },
        await auditActor(request, gate, 'web:staff.cancel_invite')
      );
      return cancelled > 0
        ? { action: ActionTypes.SAVE_USER, success: 'Invitation cancelled' }
        : {
            action: ActionTypes.SAVE_USER,
            error: 'That invitation is no longer open. Reload the page.',
          };
    },

    async updateStaff() {
      const role = parseRole(data.role);
      if (!role) {
        return { action: ActionTypes.SAVE_USER, error: 'That is not a teaching-staff role.' };
      }

      const login = parseLogin(data.login);
      if (!login) {
        return {
          action: ActionTypes.SAVE_USER,
          error: 'Could not tell which staff member that was — reload the page.',
        };
      }

      const isGrader = parseGraderFlag(data.isGrader);
      if (isGrader === null) {
        return {
          action: ActionTypes.SAVE_USER,
          error: 'The grader flag has to be yes or no.',
        };
      }

      try {
        // The role travels with the login: memberships are unique on
        // (classroom, user, role), so a user who holds two roles here has two
        // rows and the flag belongs to exactly one of them.
        await ClassmojiService.staff.updateStaff({
          classroomId: classroom.id,
          login,
          role,
          isGrader,
          // The service records a change of the flag for this owner.
          actor: await auditActor(request, gate, 'web:staff.update'),
        });
        return {
          success: 'Staff member updated',
          action: ActionTypes.SAVE_USER,
        };
      } catch (error: unknown) {
        // Same shape as the sibling branches: a service failure becomes a
        // callout, not a trip through the route error boundary.
        console.error('updateStaff failed:', error);
        return {
          action: ActionTypes.SAVE_USER,
          error: staffErrorMessage(error, 'Failed to update staff member.', isGitLab),
        };
      }
    },

    async removeStaff() {
      const role = parseRole(data.role);
      if (!role) {
        return { action: ActionTypes.REMOVE_USER, error: 'That is not a teaching-staff role.' };
      }

      const login = parseLogin(data.login);
      if (!login) {
        return {
          action: ActionTypes.REMOVE_USER,
          error: 'Could not tell which staff member that was — reload the page.',
        };
      }

      // Absent means the page offered no choice (it saw no ungraded slots):
      // the service then keeps them, which is what removal always did. A value
      // that is present must be one of the three.
      const ungradedSubmissions = parseUngradedChoice(data.ungradedSubmissions);
      if (ungradedSubmissions === undefined) {
        return {
          action: ActionTypes.REMOVE_USER,
          error: 'Pick what happens to their ungraded submissions.',
        };
      }

      // Their other open invitations here, when the owner chose to cancel them.
      const inviteIds = parseIds(data.cancelInviteIds);
      if (inviteIds.length > 0) {
        const refused = await refusedViewingAs(ActionTypes.REMOVE_USER);
        if (refused) return refused;
      }

      // The removal's row, the plan-owner hand-off it may cause and the
      // grader moves of their ungraded submissions are recorded for this owner.
      const actor = await auditActor(request, gate, 'web:staff.remove');

      let started: StaffRemovalStart;
      let finalStatus: string | undefined;
      // Whether this role was the last staff row holding off a removal block.
      let blockApplies: StaffRemovalBlock = null;
      try {
        // The service resolves the target from the DB by (classroom, login,
        // role) and builds the task payload entirely server-side. It refuses a
        // missing role or the LAST owner before triggering anything, which is
        // why those failures arrive here rather than inside the task.
        //
        // Whether the ungraded-slot choice applies at all (no grader-flagged
        // ASSISTANT or TEACHER role left afterwards) is decided there too,
        // from the DB — never from what the page believed.
        started = await HelperService.startStaffRemoval({
          classroomId: classroom.id,
          login,
          role,
          ungradedSubmissions,
          actor,
        });
        // The removal is queued: a failed read leaves the note out, never
        // answers that the removal failed.
        blockApplies = await ClassmojiService.ltiBlock
          .staffRemovalAppliesBlock({
            classroomId: classroom.id,
            userId: started.userId,
            role: started.role,
          })
          .catch(() => null);

        finalStatus = (await waitForRunCompletion(started.runId))?.status as string | undefined;
      } catch (error: unknown) {
        // Nothing has been moved yet: slots are settled only after the
        // removal run has succeeded.
        console.error('removeStaff failed:', error);
        return {
          action: ActionTypes.REMOVE_USER,
          error: staffErrorMessage(
            error,
            'Failed to remove staff member. Please try again.',
            isGitLab
          ),
        };
      }

      // They are gone by now: a failure here says so, and the rest goes on.
      let notCancelled = '';
      if (inviteIds.length > 0) {
        try {
          await ClassmojiService.staffInvite.cancelInvites(
            classroom.id,
            { ids: inviteIds },
            await auditActor(request, gate, 'web:staff.cancel_invite')
          );
        } catch (error: unknown) {
          console.error('removeStaff: invitations not cancelled:', error);
          reportError(error, {
            surface: 'staff.cancel_invites',
            tags: { classroom_id: classroom.id },
          });
          notCancelled =
            ' Their open invitation was not cancelled, so they could still accept it: cancel it in the list.';
        }
      }

      // waitForRunCompletion throws on a failed run but hands back undefined
      // when its subscription ends without a terminal run. Only a run KNOWN to
      // have completed may have its slots moved. (With nothing to move, the
      // reply is what it always was.)
      const completed = finalStatus === 'COMPLETED' || finalStatus === 'COMPLETED_SUCCESSFULLY';
      if (started.choice && !completed) {
        // Still running: recorded as such, with nothing moved (the same counts
        // as a completed removal's row, all zero). The web offers no follow-up
        // for it, so the row carries no follow-up marker.
        await ClassmojiService.staff.recordStaffRemoval(actor, {
          classroomId: classroom.id,
          userId: started.userId,
          role: started.role,
          choice: started.choice,
          removal: 'in_progress',
          ungraded: ungradedCountsBeforeSettling(started.choice, started.ungradedCount),
        });
        return {
          action: ActionTypes.REMOVE_USER,
          error:
            withBlockNote(
              'The removal is still in progress, so their ungraded submissions were not changed. Once it finishes, they stay listed as grader on those submissions — reassign them from the repository or assignment page.',
              blockApplies,
              false
            ) + notCancelled,
        };
      }

      // The removal is done; now carry out the choice. This never throws —
      // anything it could not change is counted in `failed`.
      const ungraded = started.choice
        ? await HelperService.settleUngradedSlots({
            classroomId: classroom.id,
            graderId: started.userId,
            choice: started.choice,
            departingName: started.name || started.login,
            expectedCount: started.ungradedCount,
            // Each move is recorded as its grader rows, for this owner.
            actor,
          })
        : null;

      // The route's row for the removal: the role, and what became of their
      // ungraded submissions (counts only). For a completed removal the run's
      // row says completed; this one is written only when slots were at stake
      // (`removal: 'settled'`, staff.recordStaffRemoval).
      await ClassmojiService.staff.recordStaffRemoval(actor, {
        classroomId: classroom.id,
        userId: started.userId,
        role: started.role,
        choice: started.choice,
        removal: completed ? 'completed' : 'in_progress',
        ungraded: ungraded ? ungradedOutcomeCounts(ungraded) : null,
      });

      const removed = withBlockNote(removalMessage(ungraded), blockApplies, completed);
      return notCancelled
        ? {
            error: `${removed.replace(/\.?$/, '.')}${notCancelled}`,
            action: ActionTypes.REMOVE_USER,
          }
        : { success: removed, action: ActionTypes.REMOVE_USER };
    },
  });
};
