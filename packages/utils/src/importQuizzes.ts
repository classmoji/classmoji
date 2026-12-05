/**
 * Which source quizzes a class-to-class import brings, once it copies quizzes
 * at all (quizzes offered in the new classroom, and a repository picked with
 * its quizzes or the modules selected): every quiz EXCEPT those of a
 * repository the importer picked without its quizzes.
 *
 * The one rule the copiers share: the modules phase for the quizzes placed in
 * a module, `copyQuizzesInNoModule` for those in none, and the import wizard's
 * count. A quiz of a repository not picked (or whose copy failed) still comes,
 * with no repository; one of a repository copied with its quizzes comes on
 * that repository's copy.
 */
export const importBringsQuiz = (
  quizRepositoryId: string | null,
  declinedRepositoryIds: ReadonlySet<string>
): boolean => quizRepositoryId === null || !declinedRepositoryIds.has(quizRepositoryId);
