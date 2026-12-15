/**
 * LTI setup for an MCP client: the web's Settings → LTI
 * (`admin.$class.settings.lti`). `lti_connections_list` reads the owner's
 * installs and this classroom's course links, `lti_install_register` registers
 * a client ID + deployment ID, `lti_install_withdraw` withdraws one still
 * waiting for its first launch, `lti_course_unbind` unlinks a course and
 * `lti_course_link_update` switches its embedded reader.
 *
 * WHO: the OWNER (the registry's role gate), then the one rule the web screen
 * reads too, `ltiSetupRefusal`:
 *   - `not_available` (platform admins only while `LTI_ADMINS_ONLY`): answered as not
 *     found, recording nothing;
 *   - `classroom_not_open` (not ACTIVE, archived or an example): refused and
 *     recorded as `feature_off`.
 * Every tool is hidden from Ask Moji (`ASK_MOJI_HIDDEN_TOOLS`) and refused
 * for it and for a token minted under View as (`refuseAgentOrViewAs`): an
 * install binds the owner's LMS in their name. Linking a course is done only
 * by a launch from the LMS course, which proves its instructor controls it:
 * no tool links one.
 *
 * Audit: the LTI service writes each change's `LTI_CONNECTION` row for the
 * caller (`serviceActor`); the tools write none. The list is the owner's own
 * registrations and the classroom's settings: no VIEW row.
 */

import {
  LtiRefusal,
  connectionsForOwner,
  ltiRowState,
  ltiSetupRefusal,
  registerInstall,
  setCourseLinkEmbedded,
  unbindCourseLink,
  withdrawInstall,
} from '@classmoji/services/lti';
import { z } from 'zod';
import type { ClassroomContext } from '../authz/classroomContext.ts';
import { noteServiceAudit, serviceActor } from '../mcp/audit.ts';
import { ToolError } from '../mcp/errors.ts';
import type { ToolContext, ToolDefinition } from '../mcp/registry.ts';
import { OWNER_ONLY, ok, refuseAgentOrViewAs, requireClassroomCtx } from './shared.ts';

const NOT_OPEN =
  'LTI is available in a class that is active, not archived and not an example class.';

/**
 * The LTI rule after the registry's OWNER gate, as the web screen applies it:
 * answered as not found while LTI is not open to the caller, then refused for
 * Ask Moji and under View as, then refused in a classroom that is not open.
 */
function ltiClassroom(ctx: ToolContext): ClassroomContext {
  const classroom = requireClassroomCtx(ctx);
  const row = classroom.classroom;
  if (!row) throw new ToolError('internal', 'Classroom context missing (tool misregistered?)');
  const setup = ltiSetupRefusal(ctx.viewer.userId, {
    status: classroom.status,
    is_archived: row.is_archived,
    is_example: row.is_example,
  });
  if (setup === 'not_available') {
    throw new ToolError('not_found', 'LTI setup is not available.', 'LTI_NOT_AVAILABLE');
  }
  refuseAgentOrViewAs(ctx);
  if (setup === 'classroom_not_open') {
    throw new ToolError('forbidden', NOT_OPEN, 'LTI_CLASSROOM_NOT_OPEN', undefined, {
      refusal: 'feature_off',
    });
  }
  return classroom;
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
    'deployment ID, state: awaiting_first_launch, awaiting_approval, approved or disabled), ' +
    "this class's linked LMS courses (course_links: id, course key, learner accounts, embedded, " +
    'state), how many other classes use its Github organization or Gitlab group (each ' +
    'Coursera course needs one of its own), and the tool URLs to give the LMS (with the Canvas ' +
    'custom field). Owner only.',
  scope: 'read',
  roles: OWNER_ONLY,
  inputSchema: { classroom: classroomArg },
  handler: async (args, ctx) => {
    const classroom = ltiClassroom(ctx);
    const view = await connectionsForOwner({
      userId: ctx.viewer.userId,
      classroomId: classroom.classroomId,
    });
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
      },
    });
  },
};

interface RegisterArgs {
  classroom: string;
  platform_id: string;
  client_id: string;
  deployment_id: string;
}

export const ltiInstallRegisterTool: ToolDefinition<RegisterArgs> = {
  name: 'lti_install_register',
  title: 'Register an LTI install',
  description:
    'Registers the client ID and deployment ID an LMS gave Classmoji, on one of the platforms ' +
    'lti_connections_list names. The install waits for its first launch from the LMS, then for ' +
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
  },
  handler: async (args, ctx) => {
    const classroom = ltiClassroom(ctx);
    try {
      const { install, created, audit } = await registerInstall(
        {
          platformId: args.platform_id,
          clientId: args.client_id,
          deploymentId: args.deployment_id,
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
    "learners' LMS sessions end. Members keep their membership and their work. Linking it " +
    'again takes a new launch from the course and a new approval. Owner only.',
  scope: 'write',
  roles: OWNER_ONLY,
  annotations: { destructive: true, idempotent: false, openWorld: false },
  rateLimit: { capacity: 5, refillPerSecond: 0.1 },
  inputSchema: { classroom: classroomArg, course_link_id: linkIdArg },
  handler: async (args, ctx) => {
    const classroom = ltiClassroom(ctx);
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
  embedded: boolean;
}

export const ltiCourseLinkUpdateTool: ToolDefinition<LinkUpdateArgs> = {
  name: 'lti_course_link_update',
  title: 'Update an LMS course link',
  description:
    "Switches a linked LMS course's embedded reader in a class you own: on, each LMS item " +
    "opens its page or quiz without Classmoji's navigation. changed: false when it was " +
    'already set. Owner only.',
  scope: 'write',
  roles: OWNER_ONLY,
  annotations: { destructive: false, idempotent: true, openWorld: false },
  inputSchema: {
    classroom: classroomArg,
    course_link_id: linkIdArg,
    embedded: z.boolean().describe('Whether LMS items open without Classmoji navigation'),
  },
  handler: async (args, ctx) => {
    const classroom = ltiClassroom(ctx);
    try {
      const { changed, audit } = await setCourseLinkEmbedded({
        linkId: args.course_link_id,
        classroomId: classroom.classroomId,
        embedded: args.embedded,
        actor: serviceActor(ctx, 'lti_course_link_update'),
      });
      noteServiceAudit(ctx, audit);
      return ok({ course_link_id: args.course_link_id, embedded: args.embedded, changed });
    } catch (error) {
      throw asToolError(error);
    }
  },
};
