/**
 * The LMS gradebook sync for an MCP client: the web's Gradebook → LMS
 * (`admin.$class.grades_.lms`). `lti_roster_list` reads the linked Canvas
 * courses' rosters and how each learner is matched to a student here,
 * `lti_grade_sync_status` reads each grade target's sync state (the last
 * score sent and when, a score the LMS refused), `lti_roster_match` confirms,
 * picks or undoes a match, and `lti_course_sync` asks for a sync now or has
 * removed columns made again.
 * Turning gradebook sync on is `lti_course_link_update` (owner setup). A
 * dropped student's removal is `roster_remove_student`, the same removal.
 *
 * WHO: the registry's OWNER/TEACHER gate, then `rosterViewer`, the one rule
 * the web screen reads: the caller's ACCEPTED OWNER or TEACHER membership (a
 * pending invite is refused, recorded as `role`). Only the OWNER gets the
 * LMS email (always unverified by Classmoji) and the drop proposals. The
 * writes add the registry's mutation rule. Every tool is hidden from Ask
 * Moji (`ASK_MOJI_HIDDEN_TOOLS`) and refused for it in its handler: the
 * roster is LMS data about people. None is available under View as (a token
 * minted while a platform admin views as the user), reads included
 * (`refuseAgentOrViewAs`, recorded as `impersonating`); the web screen's View
 * as reads are the way to see it as someone else.
 *
 * Audit: the two reads write a VIEW row (`auditRead`: `LTI_ROSTER` and
 * `LTI_GRADE`, the classroom, with the filters given); the gradebook service
 * writes each change's row for the caller (`serviceActor`).
 */

import {
  LtiGradebookRefusal,
  MATCHES,
  ROSTER_PAGE_DEFAULT,
  ROSTER_PAGE_MAX,
  courseLinksForStaff,
  gradeSyncStatus,
  gradebookReadAudit,
  matchRosterMember,
  REMAKE_COLUMNS_MAX,
  remakeColumns,
  requestCourseSync,
  rosterForStaff,
  rosterViewer,
  type RosterViewer,
} from '@classmoji/services/lti-gradebook';
import { uuidString } from '@classmoji/utils/zod-formats';
import { z } from 'zod';
import type { ClassroomContext } from '../authz/classroomContext.ts';
import { noteServiceAudit, serviceActor } from '../mcp/audit.ts';
import { ToolError } from '../mcp/errors.ts';
import type { ToolContext, ToolDefinition } from '../mcp/registry.ts';
import { OWNER_TEACHER, ok, refuseAgentOrViewAs, requireClassroomCtx } from './shared.ts';

/**
 * A refusal of the gradebook service as the caller's error. A row or link of
 * another classroom answers exactly like a missing one, recorded as
 * `other_classroom`; a link that does not sync, or a column made again with
 * gradebook sync off, is refused as `feature_off`; a match of the caller's
 * own account as `self`.
 */
export function gradebookToolError(error: unknown): unknown {
  if (!(error instanceof LtiGradebookRefusal)) return error;
  switch (error.code) {
    case 'not_found':
      return new ToolError(
        'not_found',
        error.message,
        'NOT_FOUND',
        undefined,
        error.foreign ? { refusal: 'other_classroom' } : undefined
      );
    case 'not_eligible':
      return new ToolError('forbidden', error.message, 'LTI_NOT_SYNCING', undefined, {
        refusal: 'feature_off',
      });
    case 'gradebook_off':
      return new ToolError('forbidden', error.message, 'GRADEBOOK_SYNC_OFF', undefined, {
        refusal: 'feature_off',
      });
    case 'self':
      return new ToolError('forbidden', error.message, 'SELF', undefined, { refusal: 'self' });
    default:
      return new ToolError('invalid_params', error.message, error.code.toUpperCase());
  }
}

/**
 * The gate after the registry's: refused for Ask Moji and under View as,
 * then the caller's accepted OWNER or TEACHER membership (a pending invite is
 * refused, recorded as the role the registry read).
 */
async function staffViewer(
  ctx: ToolContext
): Promise<{ classroom: ClassroomContext; viewer: RosterViewer }> {
  const classroom = requireClassroomCtx(ctx);
  refuseAgentOrViewAs(ctx);
  const viewer = await rosterViewer({
    classroomId: classroom.classroomId,
    userId: ctx.viewer.userId,
  });
  if (!viewer.canRead) {
    throw new ToolError(
      'forbidden',
      'Only the accepted owner or teachers of the class can see its LMS roster.',
      'INVITE_NOT_ACCEPTED',
      undefined,
      { refusal: 'role', refusalRole: classroom.role }
    );
  }
  return { classroom, viewer };
}

const classroomArg = z.string().describe("Classroom reference as 'org/slug'");
const linkIdArg = z.string().min(1).max(100);
const limitArg = z
  .number()
  .int()
  .min(1)
  .max(ROSTER_PAGE_MAX)
  .optional()
  .describe(`Rows per page, at most ${ROSTER_PAGE_MAX} (default ${ROSTER_PAGE_DEFAULT})`);
const cursorArg = z
  .string()
  .min(1)
  .max(100)
  .optional()
  .describe('next_cursor from the previous page');

interface RosterListArgs {
  classroom: string;
  course_link_id?: string;
  match?: (typeof MATCHES)[number];
  cursor?: string;
  limit?: number;
}

export const ltiRosterListTool: ToolDefinition<RosterListArgs> = {
  name: 'lti_roster_list',
  title: 'LMS roster',
  description:
    "The class's linked LMS courses (course_links: id, platform, course key, gradebook_sync, " +
    'syncs, last sync time and error) and their learners as the LMS lists them (rows: LMS ' +
    'name; match: none, proposed, conflict, launch (the learner launched from the LMS) or ' +
    'confirmed (staff matched them); the matched student, a proposed student ' +
    '(proposal_flagged: that student launched as another LMS user), conflict candidates ' +
    "(with confirmed_at: staff's match set aside until staff act), when they dropped). " +
    'Each person: id, name, git login. Only the owner gets the LMS email (never verified by ' +
    "Classmoji), each person's email masked, and drop_proposed (a matched student who left " +
    'the LMS course: roster_remove_student removes them). Synced daily and by ' +
    'lti_course_sync. Owner and teachers.',
  scope: 'read',
  roles: OWNER_TEACHER,
  annotations: { openWorld: false },
  // People's LMS identities and their matches: a staff read of student data.
  auditRead: {
    resourceType: 'LTI_ROSTER',
    ids: (args, classroom) =>
      gradebookReadAudit(classroom.classroomId, {
        courseLinkId: args.course_link_id,
        match: args.match,
      }),
  },
  inputSchema: {
    classroom: classroomArg,
    course_link_id: linkIdArg.optional().describe('Only this course link'),
    match: z.enum(MATCHES).optional().describe('Only rows with this match'),
    cursor: cursorArg,
    limit: limitArg,
  },
  handler: async (args, ctx) => {
    const { classroom, viewer } = await staffViewer(ctx);
    const [links, page] = await Promise.all([
      courseLinksForStaff(classroom.classroomId),
      rosterForStaff({
        classroomId: classroom.classroomId,
        viewer,
        courseLinkId: args.course_link_id,
        match: args.match,
        cursor: args.cursor,
        limit: args.limit,
      }),
    ]);
    return ok({ classroom: args.classroom, course_links: links, ...page });
  },
};

interface SyncStatusArgs {
  classroom: string;
  course_link_id?: string;
  assignment_id?: string;
  refused_only?: boolean;
  cursor?: string;
  limit?: number;
}

export const ltiGradeSyncStatusTool: ToolDefinition<SyncStatusArgs> = {
  name: 'lti_grade_sync_status',
  title: 'LMS grade sync state',
  description:
    "Each grade target's sync state in the class's linked LMS courses, for current accepted " +
    'students: the assignment or page, the student, where it goes (item: a learner launched ' +
    'it in the LMS; column: a gradebook column Classmoji made; column_gone: removed in ' +
    'Canvas, nothing is sent to it), the last score sent (out of 100, null for a cleared ' +
    'score) and when it was computed, the last score the LMS refused and when (sent again ' +
    'until the LMS accepts it; refused_reason unpublished: the LMS assignment is not ' +
    'published; gone: the LMS removed the launched item, nothing is sent to it until the ' +
    'student opens it from the LMS again), and the deadline last handled for missing work. ' +
    'refused_only: only targets ' +
    'with a refusal. removed_columns, on the first page: columns removed in Canvas (id, ' +
    'course link, assignment); one restored in Canvas (Settings, Restore Deleted Items, or ' +
    'the course /undelete page) is found again by a course sync, or lti_course_sync ' +
    'remake_column_ids makes a new one. Owner and teachers.',
  scope: 'read',
  roles: OWNER_TEACHER,
  annotations: { openWorld: false },
  // Students' scores as sent to the LMS: a staff read of student data.
  auditRead: {
    resourceType: 'LTI_GRADE',
    ids: (args, classroom) =>
      gradebookReadAudit(classroom.classroomId, {
        courseLinkId: args.course_link_id,
        assignmentId: args.assignment_id,
        refusedOnly: args.refused_only,
      }),
  },
  inputSchema: {
    classroom: classroomArg,
    course_link_id: linkIdArg.optional().describe('Only this course link'),
    assignment_id: uuidString().optional().describe('Only this assignment'),
    refused_only: z.boolean().optional().describe('Only targets the LMS refused a score for'),
    cursor: cursorArg,
    limit: limitArg,
  },
  handler: async (args, ctx) => {
    const { classroom, viewer } = await staffViewer(ctx);
    const page = await gradeSyncStatus({
      classroomId: classroom.classroomId,
      viewer,
      courseLinkId: args.course_link_id,
      assignmentId: args.assignment_id,
      refusedOnly: args.refused_only === true,
      cursor: args.cursor,
      limit: args.limit,
    });
    return ok({ classroom: args.classroom, ...page });
  },
};

interface RosterMatchArgs {
  classroom: string;
  member_id: string;
  action: 'confirm' | 'pick' | 'unmatch';
  user_id?: string;
}

export const ltiRosterMatchTool: ToolDefinition<RosterMatchArgs> = {
  name: 'lti_roster_match',
  title: 'Match an LMS learner',
  description:
    'Matches one LMS roster row (lti_roster_list) to a student of the class: confirm its ' +
    'proposed student, pick a student (user_id: a conflict candidate or any student here), or ' +
    "unmatch staff's match (confirmed, or one a conflict set aside). A matched student's " +
    'scores go to the LMS gradebook columns under that learner; unmatching stops them ' +
    '(scores already sent stay in the LMS). A learner matched by their own LMS launch is ' +
    'changed by undoing their LMS link (lti_pairing_undo), not here. Nobody changes the ' +
    'match of their own account. Owner and teachers.',
  scope: 'write',
  roles: OWNER_TEACHER,
  // Sends a student's scores to an LMS user: what was sent stays there.
  annotations: { destructive: true, idempotent: true, openWorld: true },
  rateLimit: { capacity: 30, refillPerSecond: 0.5 },
  inputSchema: {
    classroom: classroomArg,
    member_id: uuidString().describe('A roster row id from lti_roster_list'),
    action: z.enum(['confirm', 'pick', 'unmatch']),
    user_id: uuidString().optional().describe("With pick: the student's user id"),
  },
  handler: async (args, ctx) => {
    const { classroom } = await staffViewer(ctx);
    if (args.action === 'pick' && !args.user_id) {
      throw new ToolError('invalid_params', 'pick needs user_id.', 'USER_ID_REQUIRED');
    }
    try {
      const { changed, audit } = await matchRosterMember({
        classroomId: classroom.classroomId,
        memberId: args.member_id,
        change:
          args.action === 'pick' ? { kind: 'pick', userId: args.user_id! } : { kind: args.action },
        callerId: ctx.viewer.userId,
        actor: serviceActor(ctx, 'lti_roster_match'),
      });
      noteServiceAudit(ctx, audit);
      return ok({ member_id: args.member_id, action: args.action, changed });
    } catch (error) {
      throw gradebookToolError(error);
    }
  },
};

interface CourseSyncArgs {
  classroom: string;
  course_link_id: string;
  remake_column_ids?: string[];
}

export const ltiCourseSyncTool: ToolDefinition<CourseSyncArgs> = {
  name: 'lti_course_sync',
  title: 'Sync an LMS course now',
  description:
    'Asks for a sync of one linked Canvas course now: its roster is read again and matched, ' +
    'and with gradebook sync on its missing columns are made and matched students queued for ' +
    'their scores. Once a minute per course at most (repeated: true when one was just ' +
    'started). Refused for a course that does not sync (gradebook sync off in a class whose ' +
    'learners do not sign in with Classmoji accounts, or the link not approved). ' +
    'remake_column_ids: columns removed in Canvas (removed_columns of lti_grade_sync_status) ' +
    'to make again as new columns at a sync started for them, whatever the minute ' +
    '(columns_remade; requested: false when it did not start, the daily sync makes them); ' +
    'refused with gradebook sync off. A column restored in Canvas instead is found again by ' +
    'the next sync. Owner and teachers.',
  scope: 'write',
  roles: OWNER_TEACHER,
  // Sends matched students' scores to the LMS: what was sent stays there.
  annotations: { destructive: true, idempotent: true, openWorld: true },
  rateLimit: { capacity: 5, refillPerSecond: 1 / 60 },
  inputSchema: {
    classroom: classroomArg,
    course_link_id: linkIdArg.describe('A course link id from lti_roster_list'),
    remake_column_ids: z
      .array(uuidString())
      .min(1)
      .max(REMAKE_COLUMNS_MAX)
      .optional()
      .describe('Removed columns of this course to make again'),
  },
  handler: async (args, ctx) => {
    const { classroom } = await staffViewer(ctx);
    if (args.remake_column_ids) {
      try {
        const { remade, syncStarted, audit } = await remakeColumns({
          classroomId: classroom.classroomId,
          courseLinkId: args.course_link_id,
          columnIds: args.remake_column_ids,
          actor: serviceActor(ctx, 'lti_course_sync'),
        });
        noteServiceAudit(ctx, audit);
        return ok({
          course_link_id: args.course_link_id,
          requested: syncStarted,
          columns_remade: remade,
        });
      } catch (error) {
        throw gradebookToolError(error);
      }
    }
    try {
      const { repeated, audit } = await requestCourseSync({
        classroomId: classroom.classroomId,
        courseLinkId: args.course_link_id,
        actor: serviceActor(ctx, 'lti_course_sync'),
      });
      noteServiceAudit(ctx, audit);
      return ok({
        course_link_id: args.course_link_id,
        requested: true,
        repeated,
      });
    } catch (error) {
      throw gradebookToolError(error);
    }
  },
};
