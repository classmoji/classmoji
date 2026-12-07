/**
 * What the Grading tab's stat cards read for an owner or teacher, named on the
 * page's VIEW audit row (`web:grading.view`, comma-separated in `stats`): per-assignment grading progress
 * and health, each TA's workload, the class's grades and the late share.
 * Assistants get the queue only, and their row names none of these.
 */
export const GRADING_STATS = [
  'grading_progress',
  'assignment_health',
  'ta_ops',
  'class_grades',
  'late_submissions',
] as const;
