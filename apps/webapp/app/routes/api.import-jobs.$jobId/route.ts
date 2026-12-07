import getPrisma from '@classmoji/database';
import { ClassmojiService } from '@classmoji/services';
import { assertClassroomAccess } from '~/utils/routeAuth.server';
import { auditActor } from '~/utils/auditActor.server';
import type { Route } from './+types/route';

/**
 * The wire shape of a job (`ClassmojiService.classroomImport`: the only
 * fields a poll exposes) and its status values.
 */
export type { ImportJobStatusValue, ImportJobView } from '@classmoji/services';

/** The surface a retry's rows name. */
const RETRY_TOOL = 'web:import_job.retry';

/**
 * GET /api/import-jobs/:jobId
 *
 * Read-only poll target for a background classroom import. A stalled job
 * reads as FAILED, so the banner offers Retry instead of polling forever
 * (`classroomImport.viewOfJob`).
 *
 * The job is loaded BEFORE any auth work because the classroom it belongs to is
 * what authorizes the read — a job id alone says nothing about who may see it.
 * An unknown id 404s without touching the auth path.
 */
export const loader = async ({ params, request }: Route.LoaderArgs) => {
  const jobId = params.jobId!;

  const job = await getPrisma().importJob.findUnique({ where: { id: jobId } });

  if (!job) {
    throw new Response('Not found', { status: 404 });
  }

  // The row's own `classroom_id` is the authorization key. Going through
  // `job.classroom.slug` had the auth layer resolve a classroom by slug a second
  // time, and nothing then proved that classroom is the one owning this job.
  await assertClassroomAccess({
    request,
    classroomId: job.classroom_id,
    allowedRoles: ['OWNER'],
    resourceType: 'IMPORT_JOB',
    attemptedAction: 'view_import_job',
  });

  return Response.json(ClassmojiService.classroomImport.viewOfJob(job));
};

/**
 * POST /api/import-jobs/:jobId — retry a FAILED import
 * (`classroomImport.retry`: it resumes the phases that failed, and refuses a
 * job that is not failed or stalled, or one already retried).
 *
 * Same admin gate as the read — a retry re-runs a copy out of the source
 * classroom, so it is at least as privileged as viewing the progress. The
 * service is handed the row the gate authorized on, so its rows go in that
 * job's own classroom.
 */
export const action = async ({ params, request }: Route.ActionArgs) => {
  const jobId = params.jobId!;

  if (request.method !== 'POST') {
    throw new Response('Method not allowed', { status: 405 });
  }

  const job = await getPrisma().importJob.findUnique({ where: { id: jobId } });

  if (!job) {
    throw new Response('Not found', { status: 404 });
  }

  // Authorize on the row's `classroom_id` — see the loader.
  const gate = await assertClassroomAccess({
    request,
    classroomId: job.classroom_id,
    allowedRoles: ['OWNER'],
    resourceType: 'IMPORT_JOB',
    attemptedAction: 'retry_import_job',
  });

  // The run records how this attempt ended for the person retrying it, and
  // the service writes the retry's own row for them.
  const { status, body } = await ClassmojiService.classroomImport.retry(
    job,
    await auditActor(request, gate, RETRY_TOOL)
  );
  return Response.json(body, { status });
};
