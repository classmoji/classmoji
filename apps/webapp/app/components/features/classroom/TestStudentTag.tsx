/**
 * Marks the class creator's own "Student view" row (their test student) where
 * it is listed beside real students: the gradebook and an assignment's
 * grading roster. Same pill shape as the landing page's RoleChip.
 */
export function TestStudentTag() {
  return (
    <span
      title="Your own Student view. Not counted in stats, the roster or emails."
      className="inline-flex shrink-0 items-center leading-none text-[11px] font-semibold tracking-[0.04em] px-1.5 py-0.5 rounded-full uppercase border text-[#8a5a12] bg-[#fbf1dc] border-[#ead8b1] dark:text-amber-300 dark:bg-amber-950/30 dark:border-amber-800/40"
    >
      Test student
    </span>
  );
}
