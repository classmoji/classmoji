import PropertySection from '../PropertySection';
import { useElementSelection } from '../ElementSelectionContext';

/** CodeExerciseProperties - a code exercise block: opens its editor. */
export default function CodeExerciseProperties({ block }: { block: HTMLElement }) {
  const { editCodeExercise } = useElementSelection();
  if (!editCodeExercise) return null;
  const locked = block.closest('section')?.classList.contains('cm-locked') ?? false;
  return (
    <PropertySection title="Exercise">
      <button
        type="button"
        onClick={() => editCodeExercise(block)}
        disabled={locked}
        data-testid="code-exercise-edit"
        className="w-full px-3 py-2 text-sm font-medium text-gray-700 dark:text-gray-200 bg-gray-100 dark:bg-gray-700 hover:bg-gray-200 dark:hover:bg-gray-600 rounded-lg transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
      >
        Edit exercise
      </button>
    </PropertySection>
  );
}
