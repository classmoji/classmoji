import { createReactBlockSpec, type ReactCustomBlockRenderProps } from '@blocknote/react';
import { codeExerciseConfig } from '@classmoji/page-schema';
import {
  canRun,
  CodeExercise as CodeExerciseView,
  CodeExerciseCode,
  CodeExerciseForAuthor,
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
    const insert = (next: string) => {
      const current = editor.getBlock(block.id);
      if (current) editor.updateBlock(current, { props: { exercise: next } });
    };
    const edit = codeExercises?.edit;
    return (
      <div className="code-exercise-block" contentEditable={false}>
        {view === 'content' && edit ? (
          <CodeExerciseForAuthor
            exercise={exercise}
            onEdit={editor.isEditable && canRun(runner) ? () => edit(block.id, exercise) : null}
          />
        ) : view === 'content' ? (
          <CodeExerciseView
            exercise={exercise}
            runner={runner}
            saveId={`page:${codeExercises?.pageId ?? ''}:${block.id}`}
          />
        ) : canRun(runner) ? (
          <CodeExercisePicker onPick={insert} />
        ) : (
          <div className="code-exercise-empty">Code exercise</div>
        )}
      </div>
    );
  },
});
