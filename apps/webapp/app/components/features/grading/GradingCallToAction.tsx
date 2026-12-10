interface GradingCallToActionProps {
  children: React.ReactNode;
}

/**
 * The orange, lowercase "this needs you" text for a grading cell before
 * anything has happened yet — EmojiGrader's default trigger ("to grade")
 * and the Grader column's unassigned trigger ("unassigned"). Orange, not the
 * neutral ink the rest of a row's text actions use, because this is a call
 * to action rather than a label — the same `text-orange-700`/`-300` the
 * grading tables' own Late chip uses, not the (visibly different) amber
 * token, so the two read as one color family in the same row. Lowercase to
 * match the pill convention used throughout grading, not Title Case.
 */
const GradingCallToAction = ({ children }: GradingCallToActionProps) => (
  <button
    type="button"
    className="text-sm font-medium text-orange-700 dark:text-orange-300 hover:underline underline-offset-2 cursor-pointer"
  >
    {children}
  </button>
);

export default GradingCallToAction;
