/**
 * classroomImport.contract.ts — what the `classroom-import` Trigger task
 * (packages/tasks `workflows/classroomImport.ts`) and the service that starts
 * it (`classroomImport.service.ts`: a new classroom's import, and a retry of a
 * failed one) must agree on: the task's id.
 *
 * In its own file because the two halves cannot import each other: the task
 * lives in `@classmoji/tasks`, which depends on this package, so the service
 * starts the run by id. Pure: no imports.
 */

export const CLASSROOM_IMPORT_TASK_ID = 'classroom-import';
