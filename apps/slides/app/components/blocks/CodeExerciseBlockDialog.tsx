import { useEffect, useMemo } from 'react';
import {
  CodeExerciseEditor,
  type CodeExerciseRunner,
} from '@classmoji/ui-components/code-exercise';

import { useToast } from '~/hooks';
import { exerciseOf, exerciseScriptText, setExercise } from '~/utils/codeExerciseBlocks.ts';
import { slideHtmlLengthWith, slideHtmlOverCap } from './slideBlocks';

interface CodeExerciseBlockDialogProps {
  block: HTMLElement;
  runner: CodeExerciseRunner;
  onChange?: () => void;
  onClose: () => void;
}

/**
 * The code exercise dialog for one block on a slide. While it is open the
 * block carries `editing-code`, so a live deck holds other people's changes to
 * its slide until it closes (DeckBridge.busyIn).
 */
export default function CodeExerciseBlockDialog({
  block,
  runner,
  onChange,
  onClose,
}: CodeExerciseBlockDialogProps) {
  const toast = useToast();
  const stored = useMemo(() => exerciseOf(block) ?? '', [block]);

  useEffect(() => {
    block.classList.add('editing-code');
    return () => block.classList.remove('editing-code');
  }, [block]);

  const save = (json: string) => {
    const tooLong = slideHtmlOverCap(
      slideHtmlLengthWith(block, exerciseOf(block) ?? '', exerciseScriptText(json))
    );
    if (tooLong) return tooLong;
    setExercise(block, json);
    onChange?.();
  };

  return (
    <CodeExerciseEditor
      exercise={stored}
      runner={runner}
      onSave={save}
      onClose={onClose}
      onFailed={() => {
        toast.error('The code editor could not be loaded.');
        onClose();
      }}
    />
  );
}
