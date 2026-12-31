import { useEffect, useState } from 'react';
import {
  CodeExerciseEditor,
  type CodeExerciseRunner,
} from '@classmoji/ui-components/code-exercise';

import { useToast } from '~/hooks';
import { exerciseOf } from '~/utils/codeExerciseBlocks.ts';
import { exercisePlace, saveExercise, type EditLiveSlide } from '~/utils/codeExerciseSave.ts';

interface CodeExerciseBlockDialogProps {
  block: HTMLElement;
  runner: CodeExerciseRunner;
  /** The deck is still being edited. */
  editing: boolean;
  /** How a live deck is written to; null outside live editing. */
  editLiveSlide: EditLiveSlide | null;
  onChange?: () => void;
  onClose: () => void;
}

/**
 * The code exercise dialog for one block on a slide. While it is open the
 * block carries `editing-code`, so a live deck holds other people's changes to
 * its slide until it saves or closes (DeckBridge.busyIn).
 */
export default function CodeExerciseBlockDialog({
  block,
  runner,
  editing,
  editLiveSlide,
  onChange,
  onClose,
}: CodeExerciseBlockDialogProps) {
  const toast = useToast();
  // As it was when the dialog opened, whatever becomes of the block.
  const [place] = useState(() => exercisePlace(block));
  const [stored] = useState(() => exerciseOf(block) ?? '');

  useEffect(() => {
    block.classList.add('editing-code');
    return () => block.classList.remove('editing-code');
  }, [block]);

  return (
    <CodeExerciseEditor
      exercise={stored}
      runner={runner}
      onSave={async (json, over) => {
        if (!editing) return { problem: 'This deck is not open for editing any more.' };
        const saved = await saveExercise(place, json, over, editLiveSlide);
        if (saved === null) onChange?.();
        return saved;
      }}
      onClose={onClose}
      onFailed={() => {
        toast.error('The code editor could not be loaded.');
        onClose();
      }}
    />
  );
}
