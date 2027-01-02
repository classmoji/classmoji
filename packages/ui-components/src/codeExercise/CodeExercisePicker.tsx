import { useState } from 'react';
import type { MojishellStarter } from '@classmoji/ui-components/mojishell';
import { loadOnce } from './runner.ts';

/** What a new exercise can start as, in Mojishell's own order. */
export const CODE_EXERCISE_STARTERS: ReadonlyArray<{ kind: MojishellStarter; label: string }> = [
  { kind: 'web', label: 'Web page' },
  { kind: 'web-ts', label: 'Web page (TypeScript)' },
  { kind: 'react', label: 'React' },
  { kind: 'react-ts', label: 'React (TypeScript)' },
  { kind: 'javascript', label: 'JavaScript' },
  { kind: 'python', label: 'Python' },
  { kind: 'sql', label: 'SQL' },
];

/** The starters to choose from; `onPick` gets the new exercise as JSON. */
export function CodeExercisePicker({ onPick }: { onPick: (exercise: string) => void }) {
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);

  const pick = async (kind: MojishellStarter) => {
    setBusy(true);
    setFailed(false);
    try {
      const mojishell = await loadOnce();
      const { createExercise } = await mojishell.loadAuthoring();
      const result = createExercise(kind);
      if (!result.ok) throw new Error(result.problems[0]?.message);
      onPick(JSON.stringify(result.exercise));
    } catch (error) {
      console.error('Could not make a code exercise:', error);
      setFailed(true);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="code-exercise-picker">
      <div className="code-exercise-picker-label">Start a code exercise with</div>
      <div className="code-exercise-starters">
        {CODE_EXERCISE_STARTERS.map(({ kind, label }) => (
          <button
            key={kind}
            type="button"
            className="code-exercise-button"
            data-starter={kind}
            disabled={busy}
            onClick={() => void pick(kind)}
          >
            {label}
          </button>
        ))}
      </div>
      {failed && (
        <div role="alert" className="code-exercise-problem">
          The exercise could not be made. Try again.
        </div>
      )}
    </div>
  );
}
