import { CodeExerciseCode } from './CodeExerciseCode.tsx';
import { keepEvents } from './keepEvents.ts';

interface CodeExerciseForAuthorProps {
  /** The exercise, as stored JSON. */
  exercise: string;
  /** Opens the author's dialog; null where it cannot be opened. */
  onEdit: (() => void) | null;
}

/**
 * An exercise in the document being written: its title and code, and a way to
 * the dialog. Nothing runs here: code typed into a sandbox in the document
 * would look saved and reach nobody.
 */
export function CodeExerciseForAuthor({ exercise, onEdit }: CodeExerciseForAuthorProps) {
  return (
    <div className="code-exercise code-exercise-authored" {...keepEvents}>
      <CodeExerciseCode exercise={exercise} />
      {onEdit && (
        <button
          type="button"
          className="code-exercise-button"
          onClick={event => {
            // Safari leaves the focus elsewhere; it comes back here afterwards.
            event.currentTarget.focus();
            onEdit();
          }}
        >
          Edit
        </button>
      )}
    </div>
  );
}
