/**
 * What came of a save: null when it is stored, else why not, in a sentence, or
 * the exercise that is there now when it is not the one the edit was made from.
 */
export type CodeExerciseSaved = null | { problem: string } | { changed: string };

/**
 * Stores `exercise` where `over` is stored now, and only there: a host that
 * finds another version answers with it, and the author decides.
 */
export type SaveCodeExercise = (
  exercise: string,
  over: string
) => CodeExerciseSaved | Promise<CodeExerciseSaved>;
