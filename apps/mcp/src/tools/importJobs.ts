/**
 * The class-to-class import of a classroom, after `classroom_create` started
 * it: `import_job_get` reads it, `import_job_retry` resumes a failed one. The
 * web's banner and its `/api/import-jobs/:id` route, for an MCP client.
 *
 * OWNER only, as on the web. A classroom has at most one import job
 * (`ImportJob.classroom_id` is unique), so the job is always the one of the
 * classroom the registry resolved and gated (`ctx.classroom`): no job id is
 * taken, and no other classroom's job can be reached.
 *
 * The job is shown as an agent reads it (`classroomImport.toAgentJobView`):
 * never the source's ids the run keeps (`progress.id_maps`,
 * `start_page_source_id`), the request (`selections`), who asked
 * (`requested_by`) or the source (`source_classroom_id`); warnings as the web
 * shows them, bounded. Reading it writes no row (the owner's own classroom's
 * state); a retry's rows are written by the import service for the caller
 * (`serviceActor`). Hidden from Ask Moji and refused under View as.
 */

import getPrisma from '@classmoji/database';
import { ClassmojiService } from '@classmoji/services';
import { isTriggerConfigured } from '@classmoji/services/trigger-config';
import { z } from 'zod';
import { noteServiceAudit, serviceActor } from '../mcp/audit.ts';
import { ToolError } from '../mcp/errors.ts';
import type { ToolDefinition } from '../mcp/registry.ts';
import { loadAgentJob } from './classroomCreate.ts';
import { OWNER_ONLY, ok, refuseAgentOrViewAs, requireClassroomCtx } from './shared.ts';

interface ImportJobArgs {
  classroom: string;
}

const pollNext = (classroom: string) =>
  `Poll import_job_get with classroom '${classroom}' until its status is COMPLETED or FAILED.`;

export const importJobGetTool: ToolDefinition<ImportJobArgs> = {
  name: 'import_job_get',
  title: 'Classroom import status',
  description:
    'The import of a classroom you own, started by classroom_create: its status (PENDING, ' +
    'RUNNING, COMPLETED or FAILED; one that stopped responding reads FAILED), the phase it is ' +
    'in, each phase with its progress, what it copied, its warnings (at most 50, each ' +
    'shortened; warnings_total when there were more) and its error. job is null when the ' +
    'classroom has no import. Poll every few seconds until COMPLETED or FAILED; a FAILED job ' +
    'has retryable: true and can be resumed with import_job_retry. Owner only.',
  scope: 'read',
  roles: OWNER_ONLY,
  inputSchema: {
    classroom: z.string().describe("Classroom reference as 'org/slug'"),
  },
  handler: async (args, ctx) => {
    refuseAgentOrViewAs(ctx);
    const classroom = requireClassroomCtx(ctx);
    return ok({ classroom: args.classroom, job: await loadAgentJob(classroom.classroomId) });
  },
};

export const importJobRetryTool: ToolDefinition<ImportJobArgs> = {
  name: 'import_job_retry',
  title: 'Retry a classroom import',
  description:
    "Resumes a classroom's FAILED import (one with retryable: true in import_job_get): the " +
    'phases that failed run again, and nothing already copied is copied twice. Refused for an ' +
    'import that is still running or finished. Then poll import_job_get. Owner only.',
  scope: 'write',
  roles: OWNER_ONLY,
  // Restarts a background run that copies into this classroom, reading the
  // source's Github or Gitlab content; resuming never deletes anything.
  annotations: { destructive: false, idempotent: false, openWorld: true },
  rateLimit: { capacity: 3, refillPerSecond: 0.01 },
  inputSchema: {
    classroom: z.string().describe("Classroom reference as 'org/slug'"),
  },
  handler: async (args, ctx) => {
    refuseAgentOrViewAs(ctx);
    const classroom = requireClassroomCtx(ctx);
    // Nothing is claimed when no run could start.
    if (!isTriggerConfigured()) {
      throw new ToolError(
        'internal',
        'Imports cannot be restarted here: the background service is not configured.',
        'IMPORT_SERVICE_UNAVAILABLE'
      );
    }
    // The job of the classroom the registry gated, never one named by the call.
    const job = await getPrisma().importJob.findUnique({
      where: { classroom_id: classroom.classroomId },
      select: {
        id: true,
        classroom_id: true,
        status: true,
        phase: true,
        progress: true,
        warnings: true,
        error: true,
        updated_at: true,
      },
    });
    if (!job) throw new ToolError('not_found', 'This classroom has no import.', 'NO_IMPORT');

    // The service writes the retry's rows for the caller.
    const result = await ClassmojiService.classroomImport.retry(
      job,
      serviceActor(ctx, 'import_job_retry')
    );
    noteServiceAudit(ctx, result.audit);
    // The service's body is the web's view of the job; the answer re-reads
    // the row and shows it as an agent reads it.
    const view = await loadAgentJob(classroom.classroomId);
    if (result.status === 409) {
      throw new ToolError('invalid_params', result.body.error, 'IMPORT_NOT_RETRYABLE', {
        job: view,
      });
    }
    if (result.status === 502) {
      throw new ToolError(
        'internal',
        'The import could not be restarted. Try again shortly.',
        'IMPORT_RESTART_FAILED',
        { job: view }
      );
    }
    return ok({ retried: true, job: view, next: pollNext(args.classroom) });
  },
};
