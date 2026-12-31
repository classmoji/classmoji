import { useEffect, useRef, useState } from 'react';
import type { MojishellModule } from '@classmoji/ui-components/mojishell';
import { CodeExerciseDialog } from './CodeExerciseDialog.tsx';
import { loadOnce, type CodeExerciseRunner } from './runner.ts';
import type { SaveCodeExercise } from './save.ts';

interface CodeExerciseEditorProps {
  /** The stored exercise, as JSON. */
  exercise: string;
  runner: CodeExerciseRunner;
  /** Anything but null keeps the dialog open. */
  onSave: SaveCodeExercise;
  onClose: () => void;
  /** The editor could not be loaded; nothing is open. */
  onFailed: () => void;
}

/** The author's dialog on its own, for a host that has its own way to open it. */
export function CodeExerciseEditor({ onFailed, ...dialog }: CodeExerciseEditorProps) {
  const [mojishell, setMojishell] = useState<MojishellModule | null>(null);
  const failed = useRef(onFailed);
  failed.current = onFailed;

  useEffect(() => {
    let current = true;
    loadOnce().then(
      loaded => current && setMojishell(loaded),
      error => {
        console.error('Could not load the code editor:', error);
        if (current) failed.current();
      }
    );
    return () => {
      current = false;
    };
  }, []);

  return mojishell && <CodeExerciseDialog {...dialog} mojishell={mojishell} />;
}
