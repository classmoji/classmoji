/**
 * Who a shared service records a change for when the service writes the audit
 * row itself (grading: grades, graders, late overrides, grade release,
 * submission delete): the gate's user and role, `tool` naming the route and
 * intent (`web:grades.add`), and the platform admin viewing as the user, if
 * any, from the request's server-side session (`requestImpersonator`, as
 * `addClassroomAuditLog` reads it). The route then writes no row of its own.
 *
 * One function for every app: it lives in `@classmoji/auth/audit-actor`,
 * where the media handlers the pages and slides apps also mount build theirs.
 */
export { auditActor } from '@classmoji/auth/audit-actor';
