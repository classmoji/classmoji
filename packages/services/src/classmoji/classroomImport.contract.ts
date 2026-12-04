/**
 * classroomImport.contract.ts — what the `classroom-import` Trigger task
 * (packages/tasks `workflows/classroomImport.ts`) and the service that starts
 * it (`classroomImport.service.ts`: a new classroom's import, and a retry of a
 * failed one) must agree on: the task's id and its payload.
 *
 * In its own file because the two halves cannot import each other: the task
 * lives in `@classmoji/tasks`, which depends on this package, so the service
 * starts the run by id. Pure: no imports.
 */

export const CLASSROOM_IMPORT_TASK_ID = 'classroom-import';

/**
 * What a `classroom-import` run is started with: the job, and who started this
 * attempt (the create's or the retry's audit actor), whose row records how it
 * ended. Absent on a payload queued before it was added.
 *
 * A run started by id is not type-checked against its task, so both halves
 * name this type: the service where it builds the payload, the task where it
 * reads it. The task treats `auditActor` as untrusted input (`parseAuditActor`).
 */
export interface ClassroomImportPayload {
  importJobId: string;
  auditActor?: unknown;
}
