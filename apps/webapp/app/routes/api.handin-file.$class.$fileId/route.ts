import { ClassmojiService } from '@classmoji/services';
import { assertClassroomAccess } from '~/utils/helpers';
import { recordView } from '~/utils/viewAudit.server';
import type { Route } from './+types/route';

const TEACHING_TEAM = new Set(['OWNER', 'TEACHER', 'ASSISTANT']);

/**
 * Download one file of a hand-in (SUBMISSION assignment). Its student gets
 * their own files; the classroom's teaching team gets any student's, and that
 * read writes a VIEW row (another person's work). Anyone else, a file of
 * another classroom, or a student asking for someone else's file gets the
 * same 404 as a missing one.
 *
 * Always served as an attachment, as an opaque type, with no sniffing and a
 * sandbox policy: a handed-in file never runs in this origin.
 */
export const loader = async ({ params, request }: Route.LoaderArgs) => {
  const gate = await assertClassroomAccess({
    request,
    classroomSlug: params.class!,
    allowedRoles: ['OWNER', 'TEACHER', 'ASSISTANT', 'STUDENT'],
    resourceType: 'ASSIGNMENT_SUBMISSION',
    attemptedAction: 'download_handin_file',
  });
  const { userId, classroom, membership } = gate;
  const viewerIsTeachingTeam = TEACHING_TEAM.has(membership?.role ?? '');

  const file = await ClassmojiService.assignmentSubmission.findFileForDownload({
    classroomId: classroom.id,
    fileId: params.fileId!,
    viewerId: userId,
    viewerIsTeachingTeam,
  });
  if (!file) throw new Response('File not found', { status: 404 });

  if (!file.isOwn) {
    await recordView(request, gate, {
      resourceType: 'ASSIGNMENT_SUBMISSION',
      resourceId: file.submissionId,
      tool: 'web:handins.file',
      data: { assignment_id: file.assignmentId, student_id: file.studentId },
    });
  }

  return new Response(file.data, {
    headers: {
      'Content-Type': 'application/octet-stream',
      'Content-Length': String(file.data.byteLength),
      // The name the service made safe (`handInFilename`), in the download
      // header every content download uses.
      'Content-Disposition': ClassmojiService.contentDelivery.contentDispositionFor(file.filename),
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "sandbox; default-src 'none'",
      'Cache-Control': 'private, no-store',
    },
  });
};
