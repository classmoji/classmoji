/**
 * What an import into a new class on the Free plan copies, said before it
 * runs: everything selected comes across, and the parts that need Pro are
 * named. Shown to a creator who is not on Pro (the new class's only owner, so
 * its plan is theirs); the finished import carries the same note
 * (`FREE_PLAN_COPY_NOTE`) when it copied any of them.
 */
const FreePlanCopyNotice = ({ quizzesOffered }: { quizzesOffered: boolean }) => (
  <div className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-800 dark:border-amber-900/60 dark:bg-amber-950/30 dark:text-amber-300">
    Your new class starts on the Free plan. Everything you select is copied, but{' '}
    {quizzesOffered
      ? 'quizzes, forms, Ask Moji and media files'
      : 'forms, Ask Moji and media files'}{' '}
    may not work without Pro, and once a class has more pages or slide decks than the Free
    plan&apos;s limits, it can only add more on Pro.
  </div>
);

export default FreePlanCopyNotice;
