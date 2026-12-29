/**
 * File upload assignments (`type` SUBMISSION; "hand-ins" in the code): what
 * the student's submission page, the staff grading page and their comment
 * thread do on the web, with the same rules. Every rule lives in
 * `ClassmojiService.assignmentSubmission` and
 * `ClassmojiService.assignmentSubmissionComment`; the tools resolve the
 * classroom, pass the caller from the token (never an id from the call as the
 * student) and word the refusals.
 *
 *   my_handin              read   STUDENT        their own (or their team's) submission
 *   handin_upload_start    write  STUDENT        reserve one file, answer its signed PUT
 *   handin_submit          write  STUDENT        submit, or submit again until graded
 *   handins_list           read   teaching team  every student's or team's row (VIEW row)
 *   handin_get             read   teaching team  one submission (VIEW row)
 *   handin_grade           write  teaching team  set or remove the grade
 *   handin_feedback_update write  teaching team  write, replace or clear the feedback
 *   handin_late_override   write  teaching team  waive or restore the late penalty
 *   handin_grades_release  write  owner, teacher release or hide the grades
 *   handin_comments_list   read   every role     one thread (VIEW row for a staff read)
 *   handin_comment_add     write  every role     add to a thread
 *   handin_comment_delete  write  every role     delete a comment (own; owner/teacher any)
 *
 * Gates, as on the web (student.$class.handins.$id, admin.$class.handins.$id,
 * api.handin-upload, api.handin-comments): the registry applies the role
 * gate and the mutation rule; every write is refused under View as; a
 * pending student, a graded submission, a student with no team and another
 * classroom's ids are refused by the services, which answer a foreign row
 * exactly like a missing one. Nobody grades their own submission (`self`,
 * recorded). A student's grade and feedback are returned only once the
 * assignment's grades are released.
 *
 * Files: the bytes never pass through this server. `handin_upload_start`
 * answers the same signed PUT the browser gets (exactly the declared size,
 * its own key, minutes to live), as file_upload_start does for course files.
 * Reading a file back has no tool: the web streams it after its gate and
 * never hands out a bucket URL, so these tools return file metadata only.
 *
 * Audit: the services write the rows of every change for `serviceActor`
 * (ids, lengths and counts; never the text or a file name). An upload
 * reservation writes none, as on the web. Staff reads declare `auditRead`;
 * the thread read writes its VIEW row in the handler, since only a staff read
 * (or one under View as) is recorded.
 */

import { ClassmojiService } from '@classmoji/services';
import {
  HANDIN_COMMENT_MAX_CHARS,
  HANDIN_COMMENTS_MAX_PER_THREAD,
  HANDIN_FILE_MAX_BYTES,
  HANDIN_MAX_FILES,
  HANDIN_SUBMISSION_MAX_BYTES,
  HANDIN_TEXT_MAX_CHARS,
  SUBMISSION_FEEDBACK_MAX_CHARS,
} from '@classmoji/utils';
import { uuidString } from '@classmoji/utils/zod-formats';
import { z } from 'zod';
import { linksFor } from '../links.ts';
import { ToolError } from '../mcp/errors.ts';
import type { ToolContext, ToolDefinition } from '../mcp/registry.ts';
import {
  noteServiceAudit,
  ok,
  OWNER_TEACHER,
  refuseViewAs,
  requireClassroomCtx,
  scopedNotFound,
  serviceActor,
  TEACHING_TEAM,
  writeAudit,
} from './shared.ts';

const EVERY_ROLE = ['OWNER', 'TEACHER', 'ASSISTANT', 'STUDENT'] as const;

const classroomArg = z.string().describe("Classroom reference as 'org/slug'");
const assignmentArg = () =>
  uuidString().describe('A file upload assignment (type SUBMISSION in list_modules)');
const handInArg = () => uuidString().describe('The submission id (handin_id in handins_list)');

const MB = 1024 * 1024;
const iso = (value: Date | null | undefined): string | null => value?.toISOString() ?? null;

const isTeachingTeam = (ctx: ToolContext): boolean =>
  (TEACHING_TEAM as readonly string[]).includes(requireClassroomCtx(ctx).role);

type HandInRefusal = Extract<
  Awaited<ReturnType<typeof ClassmojiService.assignmentSubmission.submitOwn>>,
  { ok: false }
>['reason'];

/** A student's refusal, worded as the submission page words it. */
function handInRefusal(reason: HandInRefusal): ToolError {
  switch (reason) {
    case 'not_student':
      return new ToolError(
        'invalid_params',
        'Accept your class invitation before you submit.',
        'INVITE_PENDING'
      );
    case 'no_team':
      return new ToolError(
        'invalid_params',
        'This is a team assignment and you are not on one of its teams yet.',
        'NO_TEAM'
      );
    case 'graded':
      // Says nothing of a grade: it may not be released yet.
      return new ToolError(
        'invalid_params',
        'This submission can no longer be changed.',
        'SUBMISSION_CLOSED'
      );
    case 'empty':
      return new ToolError('invalid_params', 'Add a file or some notes before you submit.');
    case 'too_long':
      return new ToolError(
        'invalid_params',
        `Notes are at most ${HANDIN_TEXT_MAX_CHARS} characters.`
      );
    case 'too_many_files':
      return new ToolError(
        'invalid_params',
        `A submission holds at most ${HANDIN_MAX_FILES} files.`
      );
    case 'file_too_large':
      return new ToolError(
        'invalid_params',
        `A file is at most ${HANDIN_FILE_MAX_BYTES / MB} MB (and not empty).`
      );
    case 'submission_too_large':
      return new ToolError(
        'invalid_params',
        `A submission's files are at most ${HANDIN_SUBMISSION_MAX_BYTES / MB} MB in all.`
      );
    case 'classroom_full':
      return new ToolError(
        'invalid_params',
        "This classroom's file storage is full. Ask your instructor.",
        'CLASSROOM_FULL'
      );
    case 'too_many_uploads':
      return new ToolError(
        'rate_limited',
        'Too many uploads are under way in this class. Submit them, or try again in an hour.'
      );
    case 'upload_missing':
      return new ToolError(
        'invalid_params',
        'An upload named here was not found with all its bytes: start it again with ' +
          'handin_upload_start, PUT the file, then submit.',
        'UPLOAD_MISSING'
      );
    case 'storage_not_configured':
      return new ToolError(
        'invalid_params',
        'File uploads are not available on this deployment: submit notes only.',
        'FILES_UNAVAILABLE'
      );
    default:
      return scopedNotFound('Assignment');
  }
}

const fileRow = (file: {
  id: string;
  filename: string;
  contentType: string;
  sizeBytes: number;
  createdAt: Date;
}) => ({
  id: file.id,
  filename: file.filename,
  content_type: file.contentType,
  size: file.sizeBytes,
  uploaded_at: iso(file.createdAt),
});

// ─── my_handin ───────────────────────────────────────────────────────────────

interface AssignmentArgs {
  classroom: string;
  assignment_id: string;
}

export const myHandInTool: ToolDefinition<AssignmentArgs> = {
  name: 'my_handin',
  title: 'My file upload submission',
  description:
    'Your own submission on a file upload assignment (your team’s on a team assignment): the ' +
    'instructions, due date, your team, the notes and files submitted, how late it counts, and, ' +
    'once the grades are released, the grade and feedback. Students only; an assignment not ' +
    'open to students yet answers not found. File contents are not returned: open the files ' +
    'on the submission page (url). Submit with handin_submit.',
  scope: 'read',
  roles: ['STUDENT'],
  inputSchema: { classroom: classroomArg, assignment_id: assignmentArg() },
  handler: async (args, ctx) => {
    const { classroomId } = requireClassroomCtx(ctx);
    const userId = ctx.viewer.userId;
    const own = await ClassmojiService.assignmentSubmission.findOwn({
      classroomId,
      assignmentId: args.assignment_id,
      studentId: userId,
    });
    if (!own) throw scopedNotFound('Assignment');
    // A person's own data writes no row; an admin reading as them does.
    if (ctx.viewer.impersonatedBy) {
      await writeAudit(ctx, {
        resource_type: 'ASSIGNMENT_SUBMISSION',
        resource_id: own.submission?.id ?? null,
        action: 'VIEW',
        data: {
          tool: 'my_handin',
          assignment_id: own.assignment.id,
          ...(own.team ? { team_id: own.team.id } : {}),
          files: own.submission?.files.length ?? 0,
        },
      });
    }
    const accepted = await ClassmojiService.assignmentSubmission.isAcceptedStudent(
      classroomId,
      userId
    );
    const { submission } = own;
    return ok({
      assignment: {
        id: own.assignment.id,
        title: own.assignment.title,
        url: linksFor(ctx).assignment({ id: own.assignment.id, type: 'SUBMISSION' }),
        instructions: own.assignment.description,
        student_deadline: iso(own.assignment.studentDeadline),
        grades_released: own.assignment.gradesReleased,
      },
      extension_hours: own.extensionHours,
      team: own.team ? { id: own.team.id, name: own.team.name, members: own.team.members } : null,
      no_team: own.noTeam,
      can_submit:
        accepted && !ctx.viewer.impersonatedBy && !own.noTeam && submission?.frozen !== true,
      files_available: ClassmojiService.assignmentSubmission.handInFilesAvailable(),
      submission: submission
        ? {
            id: submission.id,
            submitted_by: submission.submittedBy,
            notes: submission.body,
            submitted_at: iso(submission.submittedAt),
            first_submitted_at: iso(submission.firstSubmittedAt),
            submit_count: submission.submitCount,
            late_hours: submission.lateHours,
            is_late_override: submission.isLateOverride,
            // True once it can no longer change; says nothing of a grade.
            closed: submission.frozen,
            grade: submission.gradeEmoji,
            feedback: submission.feedback
              ? {
                  text: submission.feedback.text,
                  author_name: submission.feedback.authorName,
                  updated_at: iso(submission.feedback.updatedAt),
                }
              : null,
            files: submission.files.map(fileRow),
          }
        : null,
    });
  },
};

// ─── handin_upload_start ─────────────────────────────────────────────────────

interface UploadStartArgs extends AssignmentArgs {
  filename: string;
  content_type?: string;
  size: number;
}

const VIEW_AS_SUBMIT = 'Submitting is not available while a platform admin views as you.';

export const handInUploadStartTool: ToolDefinition<UploadStartArgs> = {
  name: 'handin_upload_start',
  // Reserves a slot and signs an address; nothing is submitted until
  // handin_submit names the upload, and an unused one is swept.
  annotations: { destructive: false, idempotent: false, openWorld: true },
  rateLimit: { capacity: 10, refillPerSecond: 0.1 },
  title: 'Start uploading a file to submit',
  description:
    'Starts uploading one local file for YOUR submission on a file upload assignment, without ' +
    'sending its bytes through the conversation (students only). Give the exact size in ' +
    "bytes. Returns upload_id and upload_url: run `curl -T <file> '<upload_url>'` (a single " +
    'PUT of exactly `size` bytes; the URL expires in minutes), then call handin_submit with ' +
    `the upload_id in upload_ids. At most ${HANDIN_MAX_FILES} files a submission, ` +
    `${HANDIN_FILE_MAX_BYTES / MB} MB each, ${HANDIN_SUBMISSION_MAX_BYTES / MB} MB in all. ` +
    'Nothing is submitted by this call, and an upload never submitted is discarded.',
  scope: 'write',
  roles: ['STUDENT'],
  inputSchema: {
    classroom: classroomArg,
    assignment_id: assignmentArg(),
    filename: z.string().min(1).max(255).describe('File name with its extension'),
    content_type: z.string().max(200).optional().describe('MIME type, if known'),
    size: z.number().int().positive().describe('Exact file size in bytes'),
  },
  handler: async (args, ctx) => {
    const { classroomId } = requireClassroomCtx(ctx);
    refuseViewAs(ctx, VIEW_AS_SUBMIT);
    const started = await ClassmojiService.assignmentSubmission.startUpload({
      classroomId,
      assignmentId: args.assignment_id,
      // The caller, from the token.
      studentId: ctx.viewer.userId,
      filename: args.filename,
      contentType: args.content_type ?? '',
      sizeBytes: args.size,
    });
    if (!started.ok) throw handInRefusal(started.reason);
    return ok({
      upload_id: started.uploadId,
      upload_url: started.uploadUrl,
      expires_at: iso(started.expiresAt),
      size: args.size,
      curl: `curl -T <file> '${started.uploadUrl}'`,
      next: 'After the PUT succeeds, call handin_submit with this upload_id in upload_ids.',
    });
  },
};

// ─── handin_submit ───────────────────────────────────────────────────────────

interface SubmitArgs extends AssignmentArgs {
  notes?: string;
  keep_file_ids?: string[];
  upload_ids?: string[];
}

/** The students with a submission being saved by this process (as on the web). */
const submitting = new Set<string>();

export const handInSubmitTool: ToolDefinition<SubmitArgs> = {
  name: 'handin_submit',
  // Replaces the previous submission: its notes, and every file not named in
  // keep_file_ids, are gone for good, and the team's on a team assignment.
  annotations: { destructive: true, idempotent: false, openWorld: false },
  title: 'Submit a file upload assignment',
  description:
    'Submits YOUR work on a file upload assignment, or submits again until it is graded ' +
    '(students only; on a team assignment it is your team’s one submission). It REPLACES the ' +
    'previous submission: notes becomes the notes, the files kept are those in keep_file_ids ' +
    '(ids from my_handin; leave it out and the earlier files are removed), and upload_ids adds ' +
    'the files uploaded with handin_upload_start. Needs notes or at least one file. Late work ' +
    'is accepted and marked late. Returns the submission id and how many hours late it counts.',
  scope: 'write',
  roles: ['STUDENT'],
  inputSchema: {
    classroom: classroomArg,
    assignment_id: assignmentArg(),
    notes: z
      .string()
      .max(HANDIN_TEXT_MAX_CHARS * 2)
      .optional()
      .describe(`Text notes (at most ${HANDIN_TEXT_MAX_CHARS} characters)`),
    keep_file_ids: z
      .array(uuidString())
      .max(HANDIN_MAX_FILES)
      .optional()
      .describe('Files of the current submission to keep (file ids in my_handin)'),
    upload_ids: z
      .array(uuidString())
      .max(HANDIN_MAX_FILES)
      .optional()
      .describe('Uploads to add (upload_id from handin_upload_start, after the PUT)'),
  },
  handler: async (args, ctx) => {
    const { classroomId } = requireClassroomCtx(ctx);
    refuseViewAs(ctx, VIEW_AS_SUBMIT);
    const userId = ctx.viewer.userId;
    // One at a time per student on this server: each copies its files in the
    // bucket, and the first creates the submission's row.
    if (submitting.has(userId)) {
      throw new ToolError(
        'rate_limited',
        'Your last submission is still being saved. Try again in a moment.'
      );
    }
    submitting.add(userId);
    try {
      const result = await ClassmojiService.assignmentSubmission.submitOwn({
        classroomId,
        assignmentId: args.assignment_id,
        studentId: userId,
        body: args.notes ?? '',
        keepFileIds: args.keep_file_ids ?? [],
        uploadIds: args.upload_ids ?? [],
        actor: serviceActor(ctx, 'handin_submit'),
      });
      noteServiceAudit(ctx, result.audit);
      if (!result.ok) throw handInRefusal(result.reason);
      return ok({
        success: true,
        handin_id: result.submissionId,
        assignment_id: args.assignment_id,
        url: linksFor(ctx).assignment({ id: args.assignment_id, type: 'SUBMISSION' }),
        first_submission: result.created,
        late_hours: result.lateHours,
      });
    } finally {
      submitting.delete(userId);
    }
  },
};

// ─── handins_list ────────────────────────────────────────────────────────────

export const handInsListTool: ToolDefinition<AssignmentArgs> = {
  name: 'handins_list',
  title: 'List the submissions of a file upload assignment',
  description:
    'Every current student of the classroom with their submission on one file upload ' +
    'assignment, as the grading page lists them: one row per student, or per team on a team ' +
    'assignment (then the students no team has, no_team). Each row: who, their due date ' +
    '(with the hours they bought), how many comments their thread holds, and the submission ' +
    '(handin_id, when, how late, file count, grade, whether feedback is written), or null when ' +
    'nothing is submitted. is_test_student marks an owner’s own test student (or a team of ' +
    'only those): listed, and left out of submitted and expected, the counts to quote for ' +
    '“N of M submitted”. Your own row’s grade is withheld until the grades are released. ' +
    'Teaching team. Read one with handin_get.',
  scope: 'read',
  roles: TEACHING_TEAM,
  auditRead: {
    resourceType: 'ASSIGNMENT_SUBMISSION',
    ids: input => ({ data: { assignment_id: String(input.assignment_id) } }),
  },
  inputSchema: { classroom: classroomArg, assignment_id: assignmentArg() },
  handler: async (args, ctx) => {
    const { classroomId } = requireClassroomCtx(ctx);
    const listed = await ClassmojiService.assignmentSubmission.listForStaff({
      classroomId,
      assignmentId: args.assignment_id,
      viewerId: ctx.viewer.userId,
    });
    if (!listed) throw scopedNotFound('Assignment');
    const { assignment } = listed;
    const counted = listed.rows.filter(row => !row.isTestStudent);
    return ok({
      assignment: {
        id: assignment.id,
        title: assignment.title,
        url: linksFor(ctx).assignment({ id: assignment.id, type: 'SUBMISSION' }),
        student_deadline: iso(assignment.student_deadline),
        grades_released: assignment.grades_released,
        is_published: assignment.is_published,
        is_team: assignment.team_tag_id !== null,
      },
      submitted: counted.filter(row => row.submission).length,
      // Students no team has cannot submit, so they are not expected to.
      expected: counted.filter(row => !row.noTeam).length,
      rows: listed.rows.map(row => ({
        // A team's row names the team here; `team` has its members.
        ...(row.team
          ? {
              team: {
                id: row.team.id,
                name: row.team.name,
                members: row.team.members.map(m => ({ id: m.id, name: m.name })),
              },
            }
          : { student: { id: row.student.id, name: row.student.name } }),
        no_team: row.noTeam,
        is_test_student: row.isTestStudent,
        is_own: row.isOwn,
        due_at: iso(row.dueAt),
        comments: row.comments,
        submission: row.submission
          ? {
              handin_id: row.submission.id,
              submitted_at: iso(row.submission.submittedAt),
              submit_count: row.submission.submitCount,
              late_hours: row.submission.lateHours,
              is_late_override: row.submission.isLateOverride,
              file_count: row.submission.fileCount,
              notes_length: row.submission.bodyLength,
              grade: row.submission.gradeEmoji,
              feedback_set: row.submission.hasFeedback,
              withheld: row.submission.withheld,
            }
          : null,
      })),
    });
  },
};

// ─── handin_get ──────────────────────────────────────────────────────────────

interface HandInArgs {
  classroom: string;
  handin_id: string;
}

export const handInGetTool: ToolDefinition<HandInArgs> = {
  name: 'handin_get',
  title: 'Read one file upload submission',
  description:
    'One submission of a file upload assignment, as the grading panel shows it: whose it is ' +
    '(the team, its members and who submitted last on a team assignment), the notes, the ' +
    'files, newest first (name, type, size and when uploaded; their contents open on the ' +
    'grading page, not here), when ' +
    'and how late, and the grade and feedback with who wrote them. Your own submission’s ' +
    'grade and feedback are withheld until the grades are released. Teaching team. Use a ' +
    'handin_id from handins_list.',
  scope: 'read',
  roles: TEACHING_TEAM,
  auditRead: {
    resourceType: 'ASSIGNMENT_SUBMISSION',
    ids: input => ({ resourceId: String(input.handin_id) }),
  },
  inputSchema: { classroom: classroomArg, handin_id: handInArg() },
  handler: async (args, ctx) => {
    const { classroomId } = requireClassroomCtx(ctx);
    const detail = await ClassmojiService.assignmentSubmission.findForStaff({
      classroomId,
      submissionId: args.handin_id,
      viewerId: ctx.viewer.userId,
    });
    if (!detail) throw scopedNotFound('Submission');
    return ok({
      handin_id: detail.id,
      assignment_id: detail.assignmentId,
      url: linksFor(ctx).assignment({ id: detail.assignmentId, type: 'SUBMISSION' }),
      ...(detail.team
        ? {
            team: {
              id: detail.team.id,
              name: detail.team.name,
              members: detail.team.members.map(m => ({ id: m.id, name: m.name })),
              submitted_by: detail.team.submittedBy,
            },
          }
        : { student: { id: detail.student.id, name: detail.student.name } }),
      is_own: detail.isOwn,
      withheld: detail.withheld,
      notes: detail.body,
      submitted_at: iso(detail.submittedAt),
      first_submitted_at: iso(detail.firstSubmittedAt),
      submit_count: detail.submitCount,
      late_hours: detail.lateHours,
      is_late_override: detail.isLateOverride,
      grade: detail.gradeEmoji,
      graded_by: detail.gradedBy,
      graded_at: iso(detail.gradedAt),
      feedback: detail.feedback,
      feedback_by: detail.feedbackBy,
      feedback_at: iso(detail.feedbackAt),
      files: detail.files.map(fileRow),
    });
  },
};

// ─── staff writes ────────────────────────────────────────────────────────────

const VIEW_AS_GRADE = 'Grading is not available while a platform admin views as you.';

type StaffRefusal = Extract<
  Awaited<ReturnType<typeof ClassmojiService.assignmentSubmission.setGrade>>,
  { ok: false }
>['reason'];

function staffRefusal(reason: StaffRefusal): ToolError {
  switch (reason) {
    case 'self':
      return new ToolError(
        'forbidden',
        'You cannot grade your own submission',
        undefined,
        undefined,
        { refusal: 'self' }
      );
    case 'not_on_scale':
      return new ToolError(
        'invalid_params',
        "That grade is not on this classroom's scale (see get_classroom_info)."
      );
    case 'too_long':
      return new ToolError(
        'invalid_params',
        `Feedback is at most ${SUBMISSION_FEEDBACK_MAX_CHARS} characters`
      );
    default:
      return scopedNotFound('Submission');
  }
}

interface GradeArgs extends HandInArgs {
  grade: string | null;
}

export const handInGradeTool: ToolDefinition<GradeArgs> = {
  name: 'handin_grade',
  // Overwrites the grade a student will read (and freezes their submission);
  // sending the same grade again changes nothing.
  annotations: { destructive: true, idempotent: true, openWorld: false },
  title: 'Grade a file upload submission',
  description:
    'Sets the one grade of a file upload submission (a team’s grade goes to every member), ' +
    'or removes it with grade null. The grade is an emoji shortcode of the classroom’s scale. ' +
    'It replaces any earlier grade, and once graded the student can no longer change the ' +
    'submission. The student sees it once the grades are released (handin_grades_release). ' +
    'Teaching team; refused on your own or your own team’s submission.',
  scope: 'write',
  roles: TEACHING_TEAM,
  inputSchema: {
    classroom: classroomArg,
    handin_id: handInArg(),
    grade: z
      .string()
      .min(1)
      .max(100)
      .nullable()
      .describe("An emoji shortcode on the classroom's scale; null removes the grade"),
  },
  handler: async (args, ctx) => {
    const { classroomId } = requireClassroomCtx(ctx);
    refuseViewAs(ctx, VIEW_AS_GRADE);
    const result = await ClassmojiService.assignmentSubmission.setGrade({
      classroomId,
      submissionId: args.handin_id,
      graderId: ctx.viewer.userId,
      emoji: args.grade,
      actor: serviceActor(ctx, 'handin_grade'),
    });
    noteServiceAudit(ctx, result.audit);
    if (!result.ok) throw staffRefusal(result.reason);
    return ok({
      success: true,
      handin_id: args.handin_id,
      grade: args.grade,
      changed: result.changed,
    });
  },
};

interface FeedbackArgs extends HandInArgs {
  feedback: string;
}

export const handInFeedbackUpdateTool: ToolDefinition<FeedbackArgs> = {
  name: 'handin_feedback_update',
  // Overwrites the previous text (gone for good) that a student will read.
  annotations: { destructive: true, idempotent: true, openWorld: false },
  title: "Set a file upload submission's feedback",
  description:
    'Writes, replaces or clears the feedback text of one file upload submission (one text ' +
    'per submission; a team’s is read by every member). The student sees it once the grades ' +
    'are released, with the name of who last wrote it. An empty string clears it; at most ' +
    `${SUBMISSION_FEEDBACK_MAX_CHARS} characters, trimmed. Teaching team; refused on your own ` +
    'or your own team’s submission. Returns whether this call changed it, never the text.',
  scope: 'write',
  roles: TEACHING_TEAM,
  inputSchema: {
    classroom: classroomArg,
    handin_id: handInArg(),
    feedback: z
      .string()
      .max(SUBMISSION_FEEDBACK_MAX_CHARS * 2)
      .describe(
        `The feedback text (at most ${SUBMISSION_FEEDBACK_MAX_CHARS} characters once trimmed); "" clears it`
      ),
  },
  handler: async (args, ctx) => {
    const { classroomId } = requireClassroomCtx(ctx);
    refuseViewAs(ctx, VIEW_AS_GRADE);
    const result = await ClassmojiService.assignmentSubmission.setFeedback({
      classroomId,
      submissionId: args.handin_id,
      authorId: ctx.viewer.userId,
      text: args.feedback,
      actor: serviceActor(ctx, 'handin_feedback_update'),
    });
    noteServiceAudit(ctx, result.audit);
    if (!result.ok) throw staffRefusal(result.reason);
    return ok({ success: true, handin_id: args.handin_id, changed: result.changed });
  },
};

interface LateOverrideArgs extends HandInArgs {
  is_late_override: boolean;
}

export const handInLateOverrideTool: ToolDefinition<LateOverrideArgs> = {
  name: 'handin_late_override',
  // One boolean that can be flipped back; repeating it changes nothing.
  annotations: { destructive: false, idempotent: true, openWorld: false },
  title: 'Waive or restore a file upload submission’s late penalty',
  description:
    'Waives (is_late_override=true) or restores (false) the late penalty of one file upload ' +
    'submission; a team’s applies to every member. Teaching team; refused on your own or ' +
    'your own team’s submission.',
  scope: 'write',
  roles: TEACHING_TEAM,
  inputSchema: {
    classroom: classroomArg,
    handin_id: handInArg(),
    is_late_override: z.boolean().describe('true waives the late penalty, false restores it'),
  },
  handler: async (args, ctx) => {
    const { classroomId } = requireClassroomCtx(ctx);
    refuseViewAs(ctx, VIEW_AS_GRADE);
    const result = await ClassmojiService.assignmentSubmission.setLateOverride({
      classroomId,
      submissionId: args.handin_id,
      callerId: ctx.viewer.userId,
      value: args.is_late_override,
      actor: serviceActor(ctx, 'handin_late_override'),
    });
    noteServiceAudit(ctx, result.audit);
    if (!result.ok) throw staffRefusal(result.reason);
    return ok({
      success: true,
      handin_id: args.handin_id,
      is_late_override: args.is_late_override,
      changed: result.changed,
    });
  },
};

interface ReleaseArgs extends AssignmentArgs {
  grades_released: boolean;
  email_students?: boolean;
}

export const handInGradesReleaseTool: ToolDefinition<ReleaseArgs> = {
  name: 'handin_grades_release',
  // Shows every graded student their grade and feedback and notifies them:
  // hiding them again does not take back what was read or sent.
  annotations: { destructive: true, idempotent: true, openWorld: true },
  title: 'Release or hide a file upload assignment’s grades',
  description:
    'Releases (grades_released=true) or hides (false) the grades and feedback of one file ' +
    'upload assignment for its students. A release notifies the graded students (bell, and ' +
    'email unless email_students is false); what a student has already read or been sent ' +
    'cannot be taken back. Owner and teacher only.',
  scope: 'write',
  roles: OWNER_TEACHER,
  inputSchema: {
    classroom: classroomArg,
    assignment_id: assignmentArg(),
    grades_released: z.boolean().describe('true releases the grades, false hides them'),
    email_students: z
      .boolean()
      .optional()
      .describe('false: a release sends the bell notice only, no email (default true)'),
  },
  handler: async (args, ctx) => {
    const { classroomId } = requireClassroomCtx(ctx);
    refuseViewAs(ctx, VIEW_AS_GRADE);
    // A file upload assignment of this classroom, or the uniform not_found.
    const assignment = await ClassmojiService.assignment.findByIdInClassroom(
      args.assignment_id,
      classroomId
    );
    if (!assignment || assignment.type !== 'SUBMISSION') throw scopedNotFound('Assignment');
    const released = await ClassmojiService.assignment.setGradesReleased({
      assignmentId: assignment.id,
      classroomId,
      released: args.grades_released,
      emailStudents: args.email_students !== false,
      actor: serviceActor(ctx, 'handin_grades_release'),
    });
    noteServiceAudit(ctx, released.audit);
    return ok({
      success: true,
      assignment_id: assignment.id,
      grades_released: args.grades_released,
      changed: released.changed,
    });
  },
};

// ─── comments ────────────────────────────────────────────────────────────────

interface ThreadArgs extends AssignmentArgs {
  owner_id?: string;
}

const ownerArg = () =>
  uuidString()
    .optional()
    .describe(
      'Teaching team only: whose thread, a student id (id in get_roster) or, on a team ' +
        'assignment, a team id or one of its members. A student always gets their own ' +
        '(their team’s) thread, whatever is named here'
    );

/** Whose thread: the one staff named, the caller's own for a student. */
const threadOwner = (ctx: ToolContext, named: string | undefined): string =>
  isTeachingTeam(ctx) && named ? named : ctx.viewer.userId;

const VIEW_AS_COMMENT = 'Commenting is not available while a platform admin views as you.';

type CommentRefusal = Extract<
  Awaited<ReturnType<typeof ClassmojiService.assignmentSubmissionComment.deleteComment>>,
  { ok: false }
>['reason'];

function commentRefusal(reason: CommentRefusal | string): ToolError {
  switch (reason) {
    case 'pending':
      return new ToolError(
        'invalid_params',
        'Accept your class invitation to comment.',
        'INVITE_PENDING'
      );
    case 'empty':
      return new ToolError('invalid_params', 'Write a comment first.');
    case 'too_long':
      return new ToolError(
        'invalid_params',
        `A comment is at most ${HANDIN_COMMENT_MAX_CHARS} characters.`
      );
    case 'thread_full':
      return new ToolError(
        'invalid_params',
        `This thread has reached its limit of ${HANDIN_COMMENTS_MAX_PER_THREAD} comments.`,
        'THREAD_FULL'
      );
    case 'not_allowed':
      return new ToolError(
        'forbidden',
        'You can only delete your own comments',
        undefined,
        undefined,
        { refusal: 'not_owner' }
      );
    default:
      return scopedNotFound('Comment thread');
  }
}

export const handInCommentsListTool: ToolDefinition<ThreadArgs> = {
  name: 'handin_comments_list',
  title: 'Read a file upload submission’s comment thread',
  description:
    'The private comment thread between one student (or one team, on a team assignment) and ' +
    'the teaching team on a file upload assignment, oldest first. A student reads their own ' +
    'thread; the teaching team names whose with owner_id. It exists before anything is ' +
    'submitted. Each comment: id, text, author, whether it is from staff, when, and whether ' +
    'you may delete it. A thread that is not yours to read answers not found.',
  scope: 'read',
  roles: EVERY_ROLE,
  inputSchema: { classroom: classroomArg, assignment_id: assignmentArg(), owner_id: ownerArg() },
  handler: async (args, ctx) => {
    const { classroomId, role } = requireClassroomCtx(ctx);
    const thread = await ClassmojiService.assignmentSubmissionComment.listThread({
      classroomId,
      assignmentId: args.assignment_id,
      ownerId: threadOwner(ctx, args.owner_id),
      viewerId: ctx.viewer.userId,
      viewerRole: role,
    });
    if (!thread) throw scopedNotFound('Comment thread');
    // A staff read, or an admin reading as this student: one VIEW row.
    if (!thread.isOwn || ctx.viewer.impersonatedBy) {
      await writeAudit(ctx, {
        resource_type: 'ASSIGNMENT_SUBMISSION',
        action: 'VIEW',
        data: {
          tool: 'handin_comments_list',
          assignment_id: thread.assignmentId,
          ...(thread.teamId
            ? { team_id: thread.teamId }
            : thread.studentId
              ? { student_id: thread.studentId }
              : {}),
          count: thread.comments.length,
        },
      });
    }
    const writable = !ctx.viewer.impersonatedBy;
    return ok({
      assignment_id: thread.assignmentId,
      student_id: thread.studentId,
      team_id: thread.teamId,
      is_own: thread.isOwn,
      can_write: thread.canWrite && writable,
      comments: thread.comments.map(comment => ({
        id: comment.id,
        text: comment.body,
        author: { id: comment.author.id, name: comment.author.name },
        from_staff: comment.fromStaff,
        created_at: iso(comment.createdAt),
        can_delete: comment.canDelete && writable,
      })),
    });
  },
};

interface CommentAddArgs extends ThreadArgs {
  text: string;
}

export const handInCommentAddTool: ToolDefinition<CommentAddArgs> = {
  name: 'handin_comment_add',
  // Adds a comment the other side reads at once; its author can delete it.
  // From staff it also emails the student, which a delete does not take back.
  annotations: { destructive: false, idempotent: false, openWorld: true },
  title: 'Comment on a file upload submission',
  description:
    'Adds a comment to the private thread between one student (or team) and the teaching ' +
    'team on a file upload assignment. A student writes on their own thread; the teaching ' +
    'team names whose with owner_id. The other side reads it at once (grade release does not ' +
    `hold comments back, so never put a grade in one). Plain text, at most ${HANDIN_COMMENT_MAX_CHARS} ` +
    'characters. A comment from the teaching team notifies the student (or the team’s ' +
    'members): a bell notice, and an email unless they turned it off.',
  scope: 'write',
  roles: EVERY_ROLE,
  inputSchema: {
    classroom: classroomArg,
    assignment_id: assignmentArg(),
    owner_id: ownerArg(),
    text: z
      .string()
      .min(1)
      .max(HANDIN_COMMENT_MAX_CHARS * 2)
      .describe(`The comment (at most ${HANDIN_COMMENT_MAX_CHARS} characters once trimmed)`),
  },
  handler: async (args, ctx) => {
    const { classroomId, role } = requireClassroomCtx(ctx);
    refuseViewAs(ctx, VIEW_AS_COMMENT);
    const result = await ClassmojiService.assignmentSubmissionComment.addComment({
      classroomId,
      assignmentId: args.assignment_id,
      ownerId: threadOwner(ctx, args.owner_id),
      authorId: ctx.viewer.userId,
      viewerRole: role,
      body: args.text,
      actor: serviceActor(ctx, 'handin_comment_add'),
    });
    noteServiceAudit(ctx, result.audit);
    if (!result.ok) throw commentRefusal(result.reason);
    return ok({
      success: true,
      assignment_id: args.assignment_id,
      comment: {
        id: result.comment.id,
        from_staff: result.comment.fromStaff,
        created_at: iso(result.comment.createdAt),
      },
    });
  },
};

interface CommentDeleteArgs extends AssignmentArgs {
  comment_id: string;
}

export const handInCommentDeleteTool: ToolDefinition<CommentDeleteArgs> = {
  name: 'handin_comment_delete',
  annotations: { destructive: true, idempotent: false, openWorld: false },
  title: 'Delete a comment on a file upload submission',
  description:
    'Permanently deletes one comment of a file upload assignment’s thread (comment id from ' +
    'handin_comments_list). You delete your own comments; an owner or teacher may delete ' +
    'anyone’s. A comment of another assignment or classroom answers not found.',
  scope: 'write',
  roles: EVERY_ROLE,
  inputSchema: {
    classroom: classroomArg,
    assignment_id: assignmentArg(),
    comment_id: uuidString().describe('The comment (id in handin_comments_list)'),
  },
  handler: async (args, ctx) => {
    const { classroomId, role } = requireClassroomCtx(ctx);
    refuseViewAs(ctx, VIEW_AS_COMMENT);
    const result = await ClassmojiService.assignmentSubmissionComment.deleteComment({
      classroomId,
      assignmentId: args.assignment_id,
      commentId: args.comment_id,
      callerId: ctx.viewer.userId,
      viewerRole: role,
      actor: serviceActor(ctx, 'handin_comment_delete'),
    });
    noteServiceAudit(ctx, result.audit);
    if (!result.ok) throw commentRefusal(result.reason);
    return ok({ success: true, comment_id: args.comment_id });
  },
};
