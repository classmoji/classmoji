/**
 * Where the one-student report lives for staff: by user id, under the role
 * prefix the viewer is on (`base` is `/<admin|teacher>/<class>`). By id, not
 * by git login: a learner an LMS launch enrolled has none, and a login can
 * change hands. The path is in Sentry's SENSITIVE_PATHS (`student user id`).
 */
export const studentReportPath = (base: string, userId: string): string =>
  `${base}/students/id/${encodeURIComponent(userId)}`;
