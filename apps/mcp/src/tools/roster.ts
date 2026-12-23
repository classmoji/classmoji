/**
 * Roster tools — roster_add_student / roster_remove_student (plan §5.2 gap 5).
 *
 * Tier: OWNER only (requireClassroomAdmin → ['OWNER'] on both web routes,
 * admin.$class.students add/remove).
 *
 * ADD mirrors admin.$class.students.add: the DB split + email composition are
 * shared via ClassmojiService.roster.addStudents (extracted so route + tool
 * take one path); this tool triggers the returned emails. It sends REAL emails.
 * Students already in the class are skipped (no email, not counted) and listed
 * in `already_enrolled`; an address with a pending invitation is invited, and
 * emailed, again. It does NOT touch GitHub — activation stays student-driven.
 *
 * REMOVE triggers the single-source-of-truth remove_user_from_organization
 * task (never reimplemented). Like the web action, this tool resolves the
 * student from the database by (classroom, login/user_id), never from the
 * request, and builds the task payload server-side (buildRemoveUserPayload).
 * It is destructive and requires confirm: true, because when the student
 * belongs to no other class in the GitHub org the task removes them from the
 * org (revoking access and deleting their private forks). The trigger is
 * awaited, with a short budget (one attempt, `REMOVAL_TRIGGER_TIMEOUT_MS`);
 * the run is not. A trigger that fails answers an error saying the removal
 * was not started, writes no row, and leaves the student in place. One that
 * runs out of time writes no row either, but may still reach Trigger.dev, so
 * its error says the removal may or may not have started. The trigger carries
 * an idempotency key for this membership, held for two minutes: a retry within
 * them gets the run the timed-out trigger started, if it did, rather than a
 * second one.
 */

import getPrisma, { GIT_IDENTITY } from '@classmoji/database';
import { gitTermsFor } from '../resources/shape.ts';
import { buildRemoveUserPayload, ClassmojiService } from '@classmoji/services';
import { gitUsername } from '@classmoji/utils';
import { signInviteToken } from '@classmoji/auth/invite-token';
import Tasks from '@classmoji/tasks';
import { tasks } from '@trigger.dev/sdk';
import { z } from 'zod';
import { uuidString } from '@classmoji/utils/zod-formats';
import { isValidEmail } from '@classmoji/utils/email';
import { reportError } from '@classmoji/utils/error-report';
import { ToolError } from '../mcp/errors.ts';
import type { ToolDefinition } from '../mcp/registry.ts';
import {
  noteServiceAudit,
  ok,
  OWNER_ONLY,
  requireClassroomCtx,
  scopedNotFound,
  serviceActor,
  writeAudit,
} from './shared.ts';

interface RosterAddStudentArgs {
  classroom: string;
  students: Array<{ email: string; name?: string }>;
}

export const rosterAddStudentTool: ToolDefinition<RosterAddStudentArgs> = {
  name: 'roster_add_student',
  // Sends real invitation emails (openWorld). Adds rows only — nothing removed.
  annotations: { destructive: false, openWorld: true },
  title: 'Add students to the roster',
  description:
    'Adds students to the classroom roster by email (bulk). Owner only. Existing Classmoji users ' +
    'are enrolled immediately (on Github still pending their org invite; on Gitlab active right away ' +
    'if they already have Gitlab, with their repositories created now, else on their first Gitlab sign-in); ' +
    'unknown emails get an invitation row. Sends a real email to every student it enrolls or invites. ' +
    'Students already in the class are skipped and listed in already_enrolled; an address with a ' +
    'pending invitation is emailed again.',
  scope: 'write',
  roles: OWNER_ONLY,
  inputSchema: {
    classroom: z.string().describe("Classroom reference as 'org/slug'"),
    students: z
      .array(
        z.strictObject({
          // The web form's check: zod's own email format is a different rule,
          // and one address Resend refuses fails the whole invitation batch.
          email: z
            .string()
            .trim()
            .refine(isValidEmail, 'Invalid email address')
            .meta({ format: 'email' })
            .describe('Student email'),
          name: z.string().min(1).max(200).optional().describe('Student name'),
        })
      )
      .min(1)
      .max(200)
      .describe('Students to add (1–200)'),
  },
  handler: async (args, ctx) => {
    const classroom = requireClassroomCtx(ctx);

    // classroomId is ALWAYS the authorized classroom, never request input.
    const result = await ClassmojiService.roster.addStudents({
      classroomId: classroom.classroomId,
      students: args.students,
      signInvite: email => signInviteToken({ email, classroomId: classroom.classroomId }),
      // The service records the add (STUDENT_ROSTER, CREATE) for this caller
      // once the memberships and invites are committed, before any email is
      // sent here; a call that enrolled and invited nobody records nothing.
      actor: serviceActor(ctx, 'roster_add_student'),
    });
    noteServiceAudit(ctx, result.audit);

    if (result.emails.length > 0) {
      await Tasks.sendBatchEmailTask.trigger({ emails: result.emails.map(e => e.payload) });
    }
    // Gitlab students who already have Gitlab: create their projects now.
    for (const activation of result.activations) {
      await tasks.trigger('activate_membership', activation);
    }

    return ok({
      success: true,
      added: result.addedExistingUsers,
      invited: result.invitedNewUsers,
      // Addresses of students already in the class: nothing was sent to them.
      already_enrolled: result.alreadyEnrolled,
      // Addresses refused as undeliverable: nothing was written or sent.
      invalid: result.invalid,
      total: args.students.length,
    });
  },
};

/**
 * How long roster_remove_student waits for Trigger.dev to accept the removal
 * run before answering that it was not started. One attempt, no retries: an
 * outage answers within this budget, not after the SDK's backoff.
 */
export const REMOVAL_TRIGGER_TIMEOUT_MS = 5_000;

/**
 * How long a removal's idempotency key holds. It only has to cover a retry of
 * a trigger that timed out here but reached Trigger.dev after all, so it is
 * short: Trigger.dev clears the key of a run that failed but keeps it for one
 * that completed or was cancelled, and a long key would hand a later retry
 * that old run instead of a new one. The key names the membership, which a
 * completed removal deletes, so a removal of the same person after they join
 * again is a new run.
 */
const REMOVAL_IDEMPOTENCY_TTL = '2m';

/** Thrown when the trigger did not answer within the budget. */
class TriggerTimeoutError extends Error {}

/** Answer `promise`, or throw TriggerTimeoutError after `ms`. */
const withinBudget = <T>(promise: Promise<T>, ms: number): Promise<T> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new TriggerTimeoutError(`no answer in ${ms} ms`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
};

interface RosterRemoveStudentArgs {
  classroom: string;
  student_login?: string;
  user_id?: string;
  confirm: true;
}

export const rosterRemoveStudentTool: ToolDefinition<RosterRemoveStudentArgs> = {
  name: 'roster_remove_student',
  // Can remove the student from the GitHub org (deleting their private forks) →
  // destructive + openWorld. Requires confirm:true (enforced by the schema).
  annotations: { destructive: true, openWorld: true },
  title: 'Remove a student from the classroom',
  description:
    'Removes a student from the classroom. Owner only, destructive, requires confirm:true. ' +
    'Identify the student by student_login or user_id. Triggers the standard removal workflow: ' +
    'on Github it removes them from the classroom Github team and, IF they are in no other class in that ' +
    'Github org, removes them from the org entirely (revoking access and DELETING their private ' +
    'forks) — this is not cleanly reversible; one who has not joined the org yet has their open ' +
    'invitation withdrawn instead. Deletes the classroom membership. Runs in the ' +
    'background; does not delete their assignment repos, but org removal revokes access.',
  scope: 'write',
  roles: OWNER_ONLY,
  inputSchema: {
    classroom: z.string().describe("Classroom reference as 'org/slug'"),
    student_login: z.string().min(1).optional().describe('The student Classmoji login'),
    user_id: uuidString().optional().describe('The student user id (alternative to login)'),
    confirm: z
      .literal(true)
      .describe('Must be true — acknowledges this can remove the student from the Github org'),
  },
  handler: async (args, ctx) => {
    const classroom = requireClassroomCtx(ctx);

    // Classroom-with-git-organization, narrowed by buildRemoveUserPayload below
    // to the fields the task reads.
    const classroomRecord = await ClassmojiService.classroom.findById(classroom.classroomId);
    if (!classroomRecord) throw new ToolError('internal', 'Classroom record unavailable');
    const provider = classroomRecord.git_organization?.provider ?? 'GITHUB';

    // Resolve the target user id server-side (login → user, or a supplied id).
    let userId = args.user_id;
    if (!userId) {
      if (!args.student_login) {
        throw new ToolError('invalid_params', 'Provide student_login or user_id');
      }
      const user = await ClassmojiService.user.findByGitUsername(
        args.student_login,
        classroomRecord.git_organization ?? provider
      );
      if (!user) throw scopedNotFound('Student');
      userId = user.id;
    }

    // S1: the target must be a STUDENT in THIS classroom. Missing and
    // cross-classroom both return the same not_found (no existence leak).
    const membership = await ClassmojiService.classroomMembership.findByClassroomAndUser(
      classroom.classroomId,
      userId,
      'STUDENT'
    );
    if (!membership?.user) throw scopedNotFound('Student');
    const target = membership.user;
    // has_accepted_invite is a MEMBERSHIP field (the web UI merges it onto its
    // client-side user object); the removal task reads it as user.has_accepted_invite.
    const hasAcceptedInvite = membership.has_accepted_invite;
    const identity = await getPrisma().user.findUnique({
      where: { id: target.id },
      select: GIT_IDENTITY,
    });
    const targetLogin = gitUsername(identity, provider);

    // Trigger the single-source-of-truth removal task with a payload built
    // ENTIRELY from resolved DB records — never from client input — and field
    // by field, so it carries only what the task reads. The trigger is awaited
    // (not the run), once and within a short budget: the request's row is
    // written only once the run was accepted. A trigger that fails or runs out
    // of time is logged and reported and writes no row. A rejection answers
    // that the removal was not started (the student stays); a timeout, that
    // it may or may not have started, since the request may still land. The
    // run itself is not waited for, so there is no wait window for a client
    // retry to re-fire a destructive GitHub op, and the idempotency key (this
    // membership, `REMOVAL_IDEMPOTENCY_TTL`) hands a retry within its window
    // the run a timed-out trigger started instead of starting a second.
    try {
      await withinBudget(
        tasks.trigger(
          'remove_user_from_organization',
          {
            payload: buildRemoveUserPayload({
              user: {
                id: target.id,
                login: targetLogin,
                has_accepted_invite: hasAcceptedInvite,
              },
              classroom: classroomRecord,
              role: 'STUDENT',
              // The run records the completed removal (STUDENT_ROSTER, DELETE)
              // for this caller once it has deleted the membership; the row
              // below records the request.
              auditActor: serviceActor(ctx, 'roster_remove_student'),
            }),
          },
          {
            idempotencyKey: `roster-remove-student:${classroom.classroomId}:${membership.id}`,
            idempotencyKeyTTL: REMOVAL_IDEMPOTENCY_TTL,
          },
          { retry: { maxAttempts: 1 } }
        ),
        REMOVAL_TRIGGER_TIMEOUT_MS
      );
    } catch (error: unknown) {
      console.error('[mcp] remove_user_from_organization trigger failed:', error);
      reportError(error, {
        surface: 'mcp.trigger.remove_user_from_organization',
        tags: { user_id: target.id },
      });
      if (error instanceof TriggerTimeoutError) {
        throw new ToolError(
          'internal',
          'The background job service did not answer in time, so the removal may or may not ' +
            'have started. Check get_roster in a minute; calling roster_remove_student again ' +
            'within two minutes will not start a second removal.',
          undefined,
          undefined,
          { cause: error }
        );
      }
      throw new ToolError(
        'internal',
        'The removal was not started: the background job service did not accept it. Nothing ' +
          'was changed and the student is still enrolled. Call roster_remove_student again; a ' +
          'repeat starts at most one removal.',
        undefined,
        undefined,
        { cause: error }
      );
    }

    // The request, once the run has it (`removal: 'requested'`): not that the
    // removal happened; the run's own row says that.
    await writeAudit(ctx, {
      resource_type: 'STUDENT_ROSTER',
      resource_id: target.id,
      action: 'DELETE',
      data: {
        tool: 'roster_remove_student',
        user_id: target.id,
        login: targetLogin,
        had_accepted_invite: hasAcceptedInvite,
        removal: 'requested',
      },
    });

    return ok({
      success: true,
      queued: true,
      user_id: target.id,
      login: targetLogin,
      message: `Student removal queued — removing ${gitTermsFor(ctx).platform} access and the membership in the background.`,
    });
  },
};
