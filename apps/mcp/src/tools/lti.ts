/**
 * LTI setup for an MCP client: the web's Settings → LTI
 * (`admin.$class.settings.lti`). `lti_connections_list` reads the owner's
 * installs and this classroom's course links, `lti_install_register` registers
 * a client ID + deployment ID, `lti_install_withdraw` withdraws one still
 * waiting for its first launch, `lti_course_unbind` unlinks a course and
 * `lti_course_link_update` switches its embedded reader and (Canvas) its
 * gradebook sync (the roster tools: `ltiGradebook.ts`). `lti_pairing_undo`
 * undoes a student's LMS link in a Classmoji-accounts class (the web's
 * "Undo LMS link" and "Undo and remove" on the Students page).
 *
 * WHO: the OWNER (the registry's role gate). The setup tools then apply the
 * one rule the web screen reads too, `ltiSetupRefusal`:
 *   - `not_available` (platform admins only while `LTI_ADMINS_ONLY`): answered as not
 *     found, recording nothing;
 *   - `not_accepted` (an OWNER whose invite is not accepted): refused and
 *     recorded as `role`;
 *   - `classroom_not_open` (not ACTIVE, archived or an example): refused and
 *     recorded as `feature_off`, except the course links `lti_connections_list`
 *     names and `lti_course_unbind`, so the class can let go of its LMS course.
 * `lti_pairing_undo` is not setup: like the web Students page it takes the
 * OWNER gate, the registry's mutation rule and an accepted invite (refused as
 * `role` otherwise), not `not_available` or `classroom_not_open`. It
 * is the remedy for a wrong link, and a classroom has pairings only once a
 * platform admin approved its course link.
 * Every tool is hidden from Ask Moji (`ASK_MOJI_HIDDEN_TOOLS`) and refused
 * for it and for a token minted under View as (`refuseAgentOrViewAs`): an
 * install binds the owner's LMS in their name. Linking a course is done only
 * by a launch from the LMS course, which proves its instructor controls it:
 * no tool links one.
 *
 * Audit: the LTI and pairing services write each change's rows for the
 * caller (`serviceActor`); the tools write none. The list is the owner's own
 * registrations and the classroom's settings: no VIEW row.
 */

import {
  LTI_NOT_ACCEPTED_TEXT,
  LtiRefusal,
  connectionsForOwner,
  ltiRowState,
  ltiSetupRefusal,
  registerInstall,
  setCourseLinkEmbedded,
  unbindCourseLink,
  withdrawInstall,
} from '@classmoji/services/lti';
import { gradebookSyncLink, setCourseLinkGradebookSync } from '@classmoji/services/lti-gradebook';
import {
  LtiPairingRefusal,
  UNDO_NOT_ACCEPTED_TEXT,
  undoPairingRefusal,
  undoPairing,
} from '@classmoji/services/lti-pairing';
import { uuidString } from '@classmoji/utils/zod-formats';
import { z } from 'zod';
import type { ClassroomContext } from '../authz/classroomContext.ts';
import { noteServiceAudit, serviceActor } from '../mcp/audit.ts';
import { ToolError } from '../mcp/errors.ts';
import type { ToolContext, ToolDefinition } from '../mcp/registry.ts';
import { gradebookToolError } from './ltiGradebook.ts';
import { OWNER_ONLY, ok, refuseAgentOrViewAs, requireClassroomCtx } from './shared.ts';

const NOT_OPEN =
  'LTI is available in a class that is active, not archived and not an example class.';

/**
 * The LTI rule after the registry's OWNER gate, as the web screen applies it:
 * answered as not found while LTI is not open to the caller, then refused for
 * Ask Moji and under View as, then refused in a classroom that is not open
 * (`allowClosed`: let through, `closed` true).
 */
function ltiClassroom(
  ctx: ToolContext,
  { allowClosed = false } = {}
): ClassroomContext & { closed: boolean } {
  const classroom = requireClassroomCtx(ctx);
  const row = classroom.classroom;
  if (!row) throw new ToolError('internal', 'Classroom context missing (tool misregistered?)');
  const setup = ltiSetupRefusal(
    ctx.viewer.userId,
    {
      status: classroom.status,
      is_archived: row.is_archived,
      is_example: row.is_example,
    },
    classroom.membership
  );
  if (setup === 'not_available') {
    throw new ToolError('not_found', 'LTI setup is not available.', 'LTI_NOT_AVAILABLE');
  }
  refuseAgentOrViewAs(ctx);
  if (setup === 'not_accepted') {
    throw new ToolError('forbidden', LTI_NOT_ACCEPTED_TEXT, 'LTI_NOT_ACCEPTED', undefined, {
      refusal: 'role',
    });
  }
  if (setup === 'classroom_not_open' && !allowClosed) {
    throw new ToolError('forbidden', NOT_OPEN, 'LTI_CLASSROOM_NOT_OPEN', undefined, {
      refusal: 'feature_off',
    });
  }
  return { ...classroom, closed: setup !== null };
}

/**
 * A refusal of the LTI service as the caller's error. A course link of
 * another classroom answers exactly like a missing one, recorded as
 * `other_classroom`.
 */
function asToolError(error: unknown): unknown {
  if (!(error instanceof LtiRefusal)) return error;
  if (error.code === 'not_found') {
    return new ToolError(
      'not_found',
      error.message,
      'NOT_FOUND',
      undefined,
      error.foreign ? { refusal: 'other_classroom' } : undefined
    );
  }
  return new ToolError('invalid_params', error.message, error.code.toUpperCase());
}

const classroomArg = z.string().describe("Classroom reference as 'org/slug'");
const linkIdArg = z.string().min(1).max(100).describe('A course link id from lti_connections_list');

export const ltiConnectionsListTool: ToolDefinition<{ classroom: string }> = {
  name: 'lti_connections_list',
  title: 'LTI connections',
  description:
    'LTI 1.3 setup of a class you own: the LMS platforms you can register an install on ' +
    '(platforms: id, name, kind), the installs you registered in any class (client ID, ' +
    'deployment ID, canvas_host: the Canvas address it was registered with, state: awaiting_first_launch, awaiting_approval, approved or disabled; ' +
    'needs_canvas_host: true for a Canvas install with no address, which can never make its first launch: withdraw it and register it again with one), ' +
    "this class's linked LMS courses (course_links: id, course_key, course_title or null, learner accounts, embedded, " +
    'gradebook_sync, state), what stops the launches of an install or a course link from above ' +
    '(launch_stop: platform_off, install_off, install_not_approved or null), how many other classes use its Github organization or Gitlab group (each ' +
    'Coursera course needs one of its own), the tool URLs to give the LMS (with the Canvas ' +
    'custom field, and the Canvas privacy level that shares names and emails, which linking a ' +
    'Classmoji account needs), and the LTI Advantage permissions to grant (permissions: scope URL, name, ' +
    'needed: always, gradebook_sync, or roster: for gradebook sync or Classmoji accounts; use). ' +
    'A class that is not active, is archived or is an example answers its course_links only. ' +
    'Owner only.',
  scope: 'read',
  roles: OWNER_ONLY,
  inputSchema: { classroom: classroomArg },
  handler: async (args, ctx) => {
    const classroom = ltiClassroom(ctx, { allowClosed: true });
    const view = await connectionsForOwner({
      userId: ctx.viewer.userId,
      classroomId: classroom.classroomId,
    });
    if (classroom.closed) {
      return ok({
        classroom: args.classroom,
        note: `${NOT_OPEN} Its course links can only be unlinked (lti_course_unbind).`,
        course_links: view.courseLinks,
      });
    }
    return ok({
      classroom: args.classroom,
      platforms: view.platforms,
      installs: view.installs,
      course_links: view.courseLinks,
      learner_accounts: view.learnerAccounts,
      other_classrooms_in_organization: view.otherClassroomsInOrganization,
      tool_urls: view.toolUrls && {
        login_url: view.toolUrls.loginUrl,
        redirect_url: view.toolUrls.redirectUrl,
        target_link_url: view.toolUrls.targetLinkUrl,
        jwks_url: view.toolUrls.jwksUrl,
        canvas_custom_fields: view.toolUrls.canvasCustomFields,
        canvas_privacy_level: 'Public',
      },
      permissions: view.permissions,
    });
  },
};

interface RegisterArgs {
  classroom: string;
  platform_id: string;
  client_id: string;
  deployment_id: string;
  canvas_host?: string;
}

export const ltiInstallRegisterTool: ToolDefinition<RegisterArgs> = {
  name: 'lti_install_register',
  title: 'Register an LTI install',
  description:
    'Registers the client ID and deployment ID an LMS gave Classmoji, on one of the platforms ' +
    'lti_connections_list names. A Canvas platform also needs canvas_host, the school’s ' +
    'Canvas address as the browser shows it (canvas.school.edu, school.instructure.com): ' +
    'the first launch must come from it, and it cannot be changed (withdraw and register ' +
    'again). Other platforms take none. The install waits for its first launch from the LMS, then for ' +
    "Classmoji's approval. Registering the same one again answers created: false. Refused when " +
    'an install that has had its first launch already holds it, and past the number of ' +
    'installs one owner may have waiting for a first launch (lti_install_withdraw frees one). ' +
    'Owner only.',
  scope: 'write',
  roles: OWNER_ONLY,
  // A claim in the owner's name, counted toward their pending installs, that
  // stands for good once the LMS launches it: destructive, so clients ask
  // first. Repeating it adds nothing.
  annotations: { destructive: true, idempotent: true, openWorld: false },
  rateLimit: { capacity: 5, refillPerSecond: 1 / 60 },
  inputSchema: {
    classroom: classroomArg,
    platform_id: z.string().min(1).max(100).describe('A platform id from lti_connections_list'),
    client_id: z.string().min(1).max(255).describe('The client ID the LMS gave Classmoji'),
    deployment_id: z.string().min(1).max(255).describe('The deployment ID the LMS gave Classmoji'),
    canvas_host: z
      .string()
      .max(300)
      .optional()
      .describe('Canvas platforms only: the school’s Canvas address, a host name only'),
  },
  handler: async (args, ctx) => {
    const classroom = ltiClassroom(ctx);
    try {
      const { install, created, audit } = await registerInstall(
        {
          platformId: args.platform_id,
          clientId: args.client_id,
          deploymentId: args.deployment_id,
          canvasHost: args.canvas_host ?? null,
          userId: ctx.viewer.userId,
          // Only the per-owner cap applies here. An MCP request comes from the
          // client's own servers (claude.ai's, say), so its address is shared by
          // every user of that client: a per-address cap would count them all
          // together.
          ip: null,
        },
        {
          actor: serviceActor(ctx, 'lti_install_register'),
          classroomId: classroom.classroomId,
        }
      );
      noteServiceAudit(ctx, audit);
      return ok({
        created,
        install: {
          id: install.id,
          platform_id: install.platform_id,
          client_id: install.client_id,
          deployment_id: install.deployment_id,
          canvas_host: install.canvas_host,
          state: ltiRowState(install),
          created_at: install.created_at,
        },
      });
    } catch (error) {
      throw asToolError(error);
    }
  },
};

export const ltiInstallWithdrawTool: ToolDefinition<{ classroom: string; install_id: string }> = {
  name: 'lti_install_withdraw',
  title: 'Withdraw an LTI install',
  description:
    'Withdraws an install you registered that is still waiting for its first launch ' +
    '(state awaiting_first_launch in lti_connections_list), so it no longer counts toward ' +
    'the installs you may have waiting. Refused once the LMS has launched it, and while it is ' +
    'switched off (state disabled). Owner only.',
  scope: 'write',
  roles: OWNER_ONLY,
  annotations: { destructive: true, idempotent: false, openWorld: false },
  rateLimit: { capacity: 5, refillPerSecond: 0.1 },
  inputSchema: {
    classroom: classroomArg,
    install_id: z.string().min(1).max(100).describe('An install id from lti_connections_list'),
  },
  handler: async (args, ctx) => {
    const classroom = ltiClassroom(ctx);
    try {
      const { audit } = await withdrawInstall({
        installId: args.install_id,
        userId: ctx.viewer.userId,
        classroomId: classroom.classroomId,
        actor: serviceActor(ctx, 'lti_install_withdraw'),
      });
      noteServiceAudit(ctx, audit);
      return ok({ withdrawn: true, install_id: args.install_id });
    } catch (error) {
      throw asToolError(error);
    }
  },
};

export const ltiCourseUnbindTool: ToolDefinition<{ classroom: string; course_link_id: string }> = {
  name: 'lti_course_unbind',
  title: 'Unlink an LMS course',
  description:
    'Unlinks an LMS course from a class you own: the course stops opening the class and its ' +
    "learners' LMS sessions end, and scores stop. Members keep their membership and their work. " +
    'Linking it again takes a new launch from the course and a new approval, and gradebook sync ' +
    'can then add a second Canvas column for an assignment that has its own item in the course. ' +
    'A link still waiting for approval opened nothing: only the request goes. Works in a class ' +
    'that is archived or not active too. Owner only.',
  scope: 'write',
  roles: OWNER_ONLY,
  annotations: { destructive: true, idempotent: false, openWorld: false },
  rateLimit: { capacity: 5, refillPerSecond: 0.1 },
  inputSchema: { classroom: classroomArg, course_link_id: linkIdArg },
  handler: async (args, ctx) => {
    const classroom = ltiClassroom(ctx, { allowClosed: true });
    try {
      const { endedSessions, audit } = await unbindCourseLink({
        linkId: args.course_link_id,
        classroomId: classroom.classroomId,
        actor: serviceActor(ctx, 'lti_course_unbind'),
      });
      noteServiceAudit(ctx, audit);
      return ok({
        unbound: true,
        course_link_id: args.course_link_id,
        ended_sessions: endedSessions,
      });
    } catch (error) {
      throw asToolError(error);
    }
  },
};

interface LinkUpdateArgs {
  classroom: string;
  course_link_id: string;
  embedded?: boolean;
  gradebook_sync?: boolean;
}

export const ltiCourseLinkUpdateTool: ToolDefinition<LinkUpdateArgs> = {
  name: 'lti_course_link_update',
  title: 'Update an LMS course link',
  description:
    "Switches a linked LMS course's settings in a class you own. embedded: a launch naming " +
    "an item shows it alone, without Classmoji's navigation; one naming none opens the " +
    'class with its class navigation. gradebook_sync (Canvas only): ' +
    "Classmoji makes a column in the course's gradebook for each published repository, " +
    'quiz and file upload assignment learners can see, none where a learner launched the assignment from ' +
    'the course, and sends matched students their scores (lti_roster_list); the LMS keeps ' +
    'those columns and their scores when it is turned off. Give at least one; nothing is ' +
    'changed when either is refused. changed: false when it was already set; sync_started ' +
    '(turned on): whether the first sync started now; when not, sync_note says why. ' +
    'Owner only.',
  scope: 'write',
  roles: OWNER_ONLY,
  // Gradebook sync makes columns in the LMS that Classmoji never deletes.
  annotations: { destructive: true, idempotent: true, openWorld: true },
  inputSchema: {
    classroom: classroomArg,
    course_link_id: linkIdArg,
    embedded: z
      .boolean()
      .optional()
      .describe('Whether LMS items open without Classmoji navigation'),
    gradebook_sync: z
      .boolean()
      .optional()
      .describe("Whether Classmoji keeps columns in the Canvas course's gradebook"),
  },
  handler: async (args, ctx) => {
    const classroom = ltiClassroom(ctx);
    if (args.embedded === undefined && args.gradebook_sync === undefined) {
      throw new ToolError(
        'invalid_params',
        'Give embedded, gradebook_sync or both.',
        'NOTHING_TO_UPDATE'
      );
    }
    const actor = serviceActor(ctx, 'lti_course_link_update');
    let changed = false;
    let started: boolean | undefined;
    let syncNote: string | undefined;
    try {
      // Everything refusable is refused before the first write.
      if (args.gradebook_sync !== undefined) {
        await gradebookSyncLink({
          linkId: args.course_link_id,
          classroomId: classroom.classroomId,
        });
      }
      if (args.embedded !== undefined) {
        const result = await setCourseLinkEmbedded({
          linkId: args.course_link_id,
          classroomId: classroom.classroomId,
          embedded: args.embedded,
          actor,
        });
        noteServiceAudit(ctx, result.audit);
        changed ||= result.changed;
      }
      if (args.gradebook_sync !== undefined) {
        const result = await setCourseLinkGradebookSync({
          linkId: args.course_link_id,
          classroomId: classroom.classroomId,
          on: args.gradebook_sync,
          actor,
        });
        noteServiceAudit(ctx, result.audit);
        changed ||= result.changed;
        if (args.gradebook_sync && result.changed) {
          started = result.started;
          syncNote = result.syncNote ?? undefined;
        }
      }
      return ok({
        course_link_id: args.course_link_id,
        ...(args.embedded !== undefined ? { embedded: args.embedded } : {}),
        ...(args.gradebook_sync !== undefined ? { gradebook_sync: args.gradebook_sync } : {}),
        changed,
        ...(started !== undefined ? { sync_started: started } : {}),
        ...(syncNote ? { sync_note: syncNote } : {}),
      });
    } catch (error) {
      throw gradebookToolError(asToolError(error));
    }
  },
};

/**
 * A refusal of the pairing service as the caller's error. A class that does
 * not link LMS learners to Classmoji accounts is refused and recorded as
 * `feature_off`; a user with no LMS link here (another classroom's included)
 * answers as not found.
 */
function asPairingError(error: unknown): unknown {
  if (!(error instanceof LtiPairingRefusal)) return error;
  switch (error.code) {
    case 'not_classmoji_mode':
      return new ToolError('forbidden', error.message, 'LTI_NOT_CLASSMOJI_ACCOUNTS', undefined, {
        refusal: 'feature_off',
      });
    case 'not_paired':
    case 'not_a_student':
      return new ToolError('not_found', error.message, error.code.toUpperCase());
    default:
      return new ToolError('invalid_params', error.message, error.code.toUpperCase());
  }
}

interface PairingUndoArgs {
  classroom: string;
  user_id: string;
  remove?: boolean;
  confirm?: true;
}

/**
 * How "undo and remove" answers each way its removal started. `staff`: a
 * member of the teaching team, whose staff role stays (the block waits on it).
 */
function removalAnswer(kind: 'started' | 'not_started' | 'timed_out', staff: boolean): string {
  if (kind === 'started') {
    return staff
      ? 'started: only their STUDENT membership goes; their teaching-team role stays, and ' +
          'once it goes they cannot join as a student again until roster_block_lift lets them back in'
      : 'started';
  }
  const undone = staff
    ? 'the LMS link was undone; their teaching-team role stays, and once it goes they cannot ' +
      'join as a student again until roster_block_lift lets them back in'
    : 'the LMS link was undone and their account is blocked (LMS launches, the class invite link)';
  return kind === 'not_started'
    ? `not_started: ${undone}, but the removal did not start. Call roster_remove_student, or ` +
        'roster_block_lift to let them back in.'
    : `timed_out: ${undone}, but the background job service did not answer in time, so the ` +
        'removal may or may not have started. Check get_roster in a minute; calling ' +
        'roster_remove_student within two minutes will not start a second removal.';
}

export const ltiPairingUndoTool: ToolDefinition<PairingUndoArgs> = {
  name: 'lti_pairing_undo',
  title: "Undo a student's LMS link",
  description:
    "Undoes a student's or former student's LMS link in a class you own whose LMS learners " +
    'sign in with their Classmoji account: their next launch from the LMS asks them to link an ' +
    'account again, and their LMS sessions here end. Their work, repositories, grades and ' +
    'membership stay; other classes keep their link; their block from an earlier removal ' +
    'stays, while the LMS identity is freed for the next account it links. ' +
    'remove: true (with confirm: true) also removes a current student from the class, as ' +
    'roster_remove_student does (it can remove them from the Github organization); a ' +
    'teaching-team role they hold stays, and only their STUDENT membership goes. Refused for ' +
    'an account an LMS launch made. Owner only: an owner who has not accepted their invite is ' +
    'refused (LTI_NOT_ACCEPTED).',
  scope: 'write',
  roles: OWNER_ONLY,
  // With remove it starts the removal, which can reach the Github organization.
  annotations: { destructive: true, idempotent: false, openWorld: true },
  rateLimit: { capacity: 10, refillPerSecond: 0.2 },
  inputSchema: {
    classroom: classroomArg,
    user_id: uuidString().describe(
      "The student's user id (get_roster: rows with lms_linked: true)"
    ),
    remove: z.boolean().optional().describe('Also remove the student from the class'),
    confirm: z
      .literal(true)
      .optional()
      .describe(
        'Required with remove — acknowledges this can remove the student from the Github org'
      ),
  },
  handler: async (args, ctx) => {
    const classroom = requireClassroomCtx(ctx);
    refuseAgentOrViewAs(ctx);
    if (undoPairingRefusal(classroom.membership)) {
      throw new ToolError('forbidden', UNDO_NOT_ACCEPTED_TEXT, 'LTI_NOT_ACCEPTED', undefined, {
        refusal: 'role',
      });
    }
    const remove = args.remove === true;
    if (remove && args.confirm !== true) {
      throw new ToolError(
        'invalid_params',
        'remove: true needs confirm: true: it can remove the student from the Github organization.',
        'CONFIRM_REQUIRED'
      );
    }
    try {
      const { keys, endedSessions, removal, staff, audit } = await undoPairing({
        classroomId: classroom.classroomId,
        userId: args.user_id,
        actor: serviceActor(ctx, 'lti_pairing_undo'),
        remove,
      });
      noteServiceAudit(ctx, audit);
      return ok({
        undone: true,
        user_id: args.user_id,
        keys,
        ended_sessions: endedSessions,
        ...(removal
          ? { removal: removalAnswer('runId' in removal ? 'started' : removal.error, staff) }
          : {}),
      });
    } catch (error) {
      throw asPairingError(error);
    }
  },
};
