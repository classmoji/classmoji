/**
 * Marks the class creator's own "Student view" row (their test student) where
 * it is listed beside real students: the gradebook and an assignment's
 * grading roster. Same pill shape as the landing page's RoleChip.
 */
export function TestStudentTag() {
  return (
    <span
      title="Your own Student view. Not counted in stats, the roster or emails."
      className="inline-flex shrink-0 items-center leading-none text-[11px] font-semibold tracking-[0.04em] px-1.5 py-0.5 rounded-full uppercase border text-amber-ink bg-amber-bg border-amber-bord"
    >
      Test student
    </span>
  );
}
