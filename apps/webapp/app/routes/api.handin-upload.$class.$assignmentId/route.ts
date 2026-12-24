import { ClassmojiService } from '@classmoji/services';
import { studentsWithoutGit } from '@classmoji/utils';
import { recordMutationRefusal, recordRefusal } from '@classmoji/auth/refusal-audit';
import { assertClassroomMutationAllowed, requireStudentAccess } from '~/utils/helpers';
import { handInRefusalMessage, handInRefusalStatus } from '~/utils/handInRefusals';
import { readLimitedJson } from '~/utils/limitedJson.server';
import type { Route } from './+types/route';

/** A file's name, type and size: far less than this. */
const REQUEST_MAX_BYTES = 16 * 1024;

/**
 * Start the upload of one file for the caller's own submission on a file
 * upload assignment: reserves it and answers a signed URL the browser puts the
 * bytes to, straight into the media bucket. Nothing is submitted until the
 * student's page names the upload in its submission.
 *
 * Who: the student gate, as the submission itself (`student.$class.handins.$id`):
 * an accepted STUDENT, a classroom that takes their changes, never while
 * viewing as them. The student is the session user; the assignment is this
 * classroom's or answers as missing. Writes no audit row: the submission that
 * names the upload is the recorded change.
 */
export const action = async ({ params, request }: Route.ActionArgs) => {
  if (request.method !== 'POST') {
    return Response.json({ ok: false, error: 'Method not allowed' }, { status: 405 });
  }
  const gate = await requireStudentAccess(request, params.class!, {
    resourceType: 'STUDENT_ASSIGNMENTS',
    action: 'hand_in_upload',
  });
  const { userId, classroom, membership } = gate;
  const caller = {
    userId,
    classroom,
    role: membership?.role,
    impersonatedBy: gate.impersonatedBy ?? null,
  };
  await recordMutationRefusal(request, caller, 'web:handins.upload');
  assertClassroomMutationAllowed({
    status: classroom.status,
    role: membership!.role,
  });
  if (gate.impersonatedBy) {
    await recordRefusal(request, caller, {
      tool: 'web:handins.upload',
      reason: 'impersonating',
    });
    return Response.json(
      { ok: false, error: 'Submitting is not available while viewing as this student.' },
      { status: 403 }
    );
  }

  const input = await readLimitedJson(request, REQUEST_MAX_BYTES);
  if (input === 'too_large' || !input) {
    return Response.json(
      { ok: false, error: 'Invalid request.' },
      { status: input === 'too_large' ? 413 : 400 }
    );
  }

  const result = await ClassmojiService.assignmentSubmission.startUpload({
    classroomId: classroom.id,
    assignmentId: params.assignmentId!,
    studentId: userId,
    filename: typeof input.filename === 'string' ? input.filename : '',
    contentType: typeof input.contentType === 'string' ? input.contentType : '',
    sizeBytes: typeof input.sizeBytes === 'number' ? input.sizeBytes : Number.NaN,
  });
  if (!result.ok) {
    return Response.json(
      {
        ok: false,
        error: handInRefusalMessage(result.reason, {
          withoutGit: studentsWithoutGit(classroom),
        }),
      },
      { status: handInRefusalStatus(result.reason) }
    );
  }
  return Response.json({
    ok: true,
    uploadId: result.uploadId,
    uploadUrl: result.uploadUrl,
  });
};
