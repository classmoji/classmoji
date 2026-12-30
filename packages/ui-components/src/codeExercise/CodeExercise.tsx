import { useEffect, useMemo, useState } from 'react';
import type { MojishellModule } from '@classmoji/ui-components/mojishell';
import { readCodeExercise } from '@classmoji/utils/code-exercise';
import { CodeExerciseCode } from './CodeExerciseCode.tsx';
import { CodeExerciseDialog } from './CodeExerciseDialog.tsx';
import { keepDeckEvents, keepEvents } from './keepEvents.ts';
import { canRun, loadOnce, registryFor, type CodeExerciseRunner } from './runner.ts';
import type { SaveCodeExercise } from './save.ts';

export interface CodeExerciseProps {
  /** The exercise, as stored JSON. */
  exercise: string;
  /** Null where exercises do not run: the title and code are shown. */
  runner: CodeExerciseRunner | null;
  /**
   * What a reader's own code is kept under: the page or deck and the block in
   * it, so a copy of the exercise elsewhere does not share their work.
   */
  saveId: string;
  surface?: 'page' | 'slides';
  /**
   * In a deck: its slide, the slide on screen, and whether the overview shows
   * them all. Only slides at or beside the current one keep a sandbox loaded.
   */
  deck?: { slide: number; current: number; overview: boolean };
  /** Given to an author, who gets an Edit button. */
  onSave?: SaveCodeExercise;
}

/** The exercise as a reader's sandbox gets it: kept under this block's own id. */
function forReader(json: string, saveId: string): Record<string, unknown> | null {
  if (!readCodeExercise(json)) return null;
  return { ...(JSON.parse(json) as Record<string, unknown>), id: saveId };
}

/**
 * A code exercise: a sandbox to edit and run where that is possible, else its
 * title and code. The code is what a server renders and what stands until the
 * sandbox has loaded, or when it cannot be.
 */
export function CodeExercise({
  exercise,
  runner,
  saveId,
  surface = 'page',
  deck,
  onSave,
}: CodeExerciseProps) {
  const [mojishell, setMojishell] = useState<MojishellModule | null>(null);
  const [failed, setFailed] = useState(false);
  const [editing, setEditing] = useState(false);
  const runs = runner !== null;

  useEffect(() => {
    if (!runs || !canRun(runner) || mojishell || failed) return;
    let current = true;
    loadOnce().then(
      loaded => current && setMojishell(loaded),
      error => {
        console.error('Could not load the code editor:', error);
        if (current) setFailed(true);
      }
    );
    return () => {
      current = false;
    };
  }, [runs, runner, mojishell, failed]);

  const view = useMemo(() => readCodeExercise(exercise), [exercise]);
  const document = useMemo(() => forReader(exercise, saveId), [exercise, saveId]);
  const running = runner && mojishell && document;
  const { Sandbox } = mojishell ?? {};

  return (
    <div
      className="code-exercise"
      data-surface={surface}
      {...(surface === 'slides' ? keepDeckEvents : keepEvents)}
    >
      {mojishell && runner && (
        <div className="code-exercise-head">
          <div>
            {view && <div className="code-exercise-title">{view.title}</div>}
            {view?.instructions && (
              <div className="code-exercise-instructions">{view.instructions}</div>
            )}
          </div>
          {onSave && (
            <button type="button" className="code-exercise-button" onClick={() => setEditing(true)}>
              Edit
            </button>
          )}
        </div>
      )}
      {running && Sandbox ? (
        <>
          <Sandbox
            className="code-exercise-sandbox"
            registry={registryFor(mojishell, runner)}
            exercise={document}
            options={{ user: runner.user }}
            theme="classmoji"
            surface={surface}
            live={deck && mojishell.deckLevel(deck.slide, deck)}
          />
          {/* Paper cannot run anything: a printed page has the code. */}
          <div className="code-exercise-print">
            <CodeExerciseCode exercise={exercise} />
          </div>
        </>
      ) : (
        <CodeExerciseCode exercise={exercise} />
      )}
      {failed && (
        <div role="alert" className="code-exercise-failed">
          <span>The code editor could not be loaded.</span>
          <button type="button" className="code-exercise-button" onClick={() => setFailed(false)}>
            Try again
          </button>
        </div>
      )}
      {editing && onSave && runner && mojishell && (
        <CodeExerciseDialog
          exercise={exercise}
          runner={runner}
          mojishell={mojishell}
          onSave={onSave}
          onClose={() => setEditing(false)}
        />
      )}
    </div>
  );
}
