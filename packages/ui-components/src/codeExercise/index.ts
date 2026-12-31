/**
 * `@classmoji/ui-components/code-exercise`: code a student edits and runs, as
 * pages and slides draw it. The styles are `styles/code-exercise.css`, which
 * each app imports from its own stylesheet.
 */
export { ClearSavedCode, useSavedCodeOf } from './ClearSavedCode.tsx';
export { CodeExercise, type CodeExerciseProps } from './CodeExercise.tsx';
export { CodeExerciseCode } from './CodeExerciseCode.tsx';
export { CodeExerciseEditor } from './CodeExerciseEditor.tsx';
export { CodeExerciseForAuthor } from './CodeExerciseForAuthor.tsx';
export { CodeExercisePicker } from './CodeExercisePicker.tsx';
export type { CodeExerciseSaved, SaveCodeExercise } from './save.ts';
export { canRun, type CodeExerciseRunner } from './runner.ts';
