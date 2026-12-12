import { Pill } from '@classmoji/ui-components';

/**
 * Marks the class creator's own "Student view" row (their test student) where
 * it is listed beside real students: the gradebook and an assignment's
 * grading roster.
 */
export function TestStudentTag() {
  return (
    <Pill
      title="Your own Student view. Not counted in stats, the roster or emails."
      hue="amber"
      className="shrink-0"
    >
      Test student
    </Pill>
  );
}
