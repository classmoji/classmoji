import { createReactBlockSpec, type ReactCustomBlockRenderProps } from '@blocknote/react';
import { codeExerciseConfig } from '@classmoji/page-schema';
import {
  canRun,
  CodeExercise as CodeExerciseView,
  CodeExerciseCode,
  CodeExercisePicker,
} from '@classmoji/ui-components/code-exercise';
import { useReaderSurface } from '~/components/reader/readerSurface.ts';
import { fieldBlockView } from './readOnlyGates.ts';

type CodeExerciseRenderProps = ReactCustomBlockRenderProps<typeof codeExerciseConfig>;

/** Code a student edits and runs (`props.exercise`, an exercise as JSON). */
export const CodeExercise = createReactBlockSpec(codeExerciseConfig, {
  toExternalHTML: function CodeExerciseExternalHTML({ block }: CodeExerciseRenderProps) {
    return <CodeExerciseCode exercise={block.props.exercise} />;
  },
  render: function CodeExerciseRenderer({ editor, block }: CodeExerciseRenderProps) {
    const { codeExercises } = useReaderSurface();
    const { exercise } = block.props;
    const view = fieldBlockView(editor.isEditable, Boolean(exercise));
    if (view === 'nothing') return null;

    const runner = codeExercises?.runner ?? null;
    // The block may be gone by the time a dialog saves (another author removed
    // it): then there is nothing to write to.
    const save = (next: string) => {
      const current = editor.getBlock(block.id);
      if (current) editor.updateBlock(current, { props: { exercise: next } });
    };
    return (
      <div className="code-exercise-block" contentEditable={false}>
        {view === 'content' ? (
          <CodeExerciseView
            exercise={exercise}
            runner={runner}
            saveId={`page:${codeExercises?.pageId ?? ''}:${block.id}`}
            onSave={editor.isEditable ? save : undefined}
          />
        ) : canRun(runner) ? (
          <CodeExercisePicker onPick={save} />
        ) : (
          <div className="code-exercise-empty">Code exercise</div>
        )}
      </div>
    );
  },
});
