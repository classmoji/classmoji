import { useCallback, useState, type ReactNode, type RefObject } from 'react';
import { toast } from 'react-toastify';
import {
  CodeExerciseEditor,
  type CodeExerciseRunner,
} from '@classmoji/ui-components/code-exercise';
import { saveCodeExercise } from './codeExerciseSave.ts';
import type { PageEditorHandle } from './PageEditor.tsx';

interface Editing {
  pageId: string;
  blockId: string;
  exercise: string;
  runner: CodeExerciseRunner;
}

/**
 * The code exercise dialog of a page's editors. It belongs to the page, not to
 * the block or the editor, so what an author has typed stays when the block is
 * removed or the editor is made again; `Save` then says what became of it.
 */
export function useCodeExerciseDialog(
  editorRef: RefObject<PageEditorHandle | null>,
  pageId: string,
  runner: CodeExerciseRunner | null
): { edit: (blockId: string, exercise: string) => void; dialog: ReactNode } {
  const [editing, setEditing] = useState<Editing | null>(null);
  const edit = useCallback(
    (blockId: string, exercise: string) => {
      if (runner) setEditing({ pageId, blockId, exercise, runner });
    },
    [pageId, runner]
  );
  const close = () => setEditing(null);

  return {
    edit,
    dialog: editing && (
      <CodeExerciseEditor
        // The same dialog wherever the page draws it: beside the editor or the reader.
        key="code-exercise-dialog"
        exercise={editing.exercise}
        runner={editing.runner}
        onSave={(exercise, over) => {
          // Another page may hold a block of the same id: a copy of this one.
          const editor =
            editing.pageId === pageId ? (editorRef.current?.codeExercises() ?? null) : null;
          return saveCodeExercise(editor, editing.blockId, exercise, over);
        }}
        onClose={close}
        onFailed={() => {
          toast.error('The code editor could not be loaded.');
          close();
        }}
      />
    ),
  };
}
