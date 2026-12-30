import { createReactBlockSpec, type ReactCustomBlockRenderProps } from '@blocknote/react';
import { codeExerciseConfig } from '@classmoji/page-schema';
import { CodeExerciseCode } from '@classmoji/ui-components/code-exercise';
import { fieldBlockView } from './readOnlyGates.ts';

type CodeExerciseRenderProps = ReactCustomBlockRenderProps<typeof codeExerciseConfig>;

/** Code a student edits and runs (`props.exercise`, an exercise as JSON). */
export const CodeExercise = createReactBlockSpec(codeExerciseConfig, {
  toExternalHTML: function CodeExerciseExternalHTML({ block }: CodeExerciseRenderProps) {
    return <CodeExerciseCode exercise={block.props.exercise} />;
  },
  render: function CodeExerciseRenderer({ editor, block }: CodeExerciseRenderProps) {
    const { exercise } = block.props;
    const view = fieldBlockView(editor.isEditable, Boolean(exercise));
    if (view === 'nothing') return null;
    return (
      <div className="code-exercise-block" contentEditable={false}>
        {view === 'content' ? (
          <CodeExerciseCode exercise={exercise} />
        ) : (
          <div className="code-exercise-empty">Code exercise</div>
        )}
      </div>
    );
  },
});
