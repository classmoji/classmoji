import type { CodeExerciseSaved } from '@classmoji/ui-components/code-exercise';

/** The parts of the page's editor a save uses. */
export interface CodeExerciseEditorAccess {
  getBlock: (id: string) => { type: string; props: unknown } | undefined;
  updateBlock: (id: string, update: { props: { exercise: string } }) => unknown;
}

/**
 * Stores an exercise in its block, from a dialog that outlives the block and
 * the editor: meanwhile another author may have removed the block or saved it,
 * and the page may have stopped being open for editing (`editor` null). Every
 * refusal is said in the dialog, which keeps what was written.
 */
export function saveCodeExercise(
  editor: CodeExerciseEditorAccess | null,
  blockId: string,
  exercise: string,
  over: string
): CodeExerciseSaved {
  if (!editor) return { problem: 'This page is not open for editing.' };
  const block = editor.getBlock(blockId);
  if (block?.type !== 'codeExercise') {
    return { problem: 'This exercise is no longer on the page.' };
  }
  const stored = (block.props as { exercise: string }).exercise;
  if (stored !== over) return { changed: stored };
  editor.updateBlock(blockId, { props: { exercise } });
  return null;
}
