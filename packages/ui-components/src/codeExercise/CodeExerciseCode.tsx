import { CODE_EXERCISE_FALLBACK_TITLE, readCodeExercise } from '@classmoji/utils/code-exercise';

/**
 * An exercise as its title and code, read-only: what is shown wherever it
 * cannot run (the class has the feature off, a class site, a printed page, a
 * slide thumbnail). Draws the same on a server and in a browser.
 */
export function CodeExerciseCode({ exercise }: { exercise: string }) {
  const view = readCodeExercise(exercise);
  return (
    <div className="code-exercise-code">
      <div className="code-exercise-title">{view?.title ?? CODE_EXERCISE_FALLBACK_TITLE}</div>
      {!view && <div className="code-exercise-note">This exercise can’t be shown.</div>}
      {view?.instructions && <div className="code-exercise-instructions">{view.instructions}</div>}
      {view?.files.map(file => (
        <div key={file.path} className="code-exercise-file">
          <div className="code-exercise-path">{file.path}</div>
          <pre>
            <code>{file.content}</code>
          </pre>
        </div>
      ))}
    </div>
  );
}
