import { useEffect, useRef } from 'react';
import { useFetcher, useLocation } from 'react-router';
import { IconLoader2 } from '@tabler/icons-react';

import QuizFormDrawerShell from '~/routes/admin.$class.quizzes.form/QuizFormDrawerShell';
import QuizForm from '~/routes/admin.$class.quizzes.form/QuizForm';
import type { loader as quizFormLoader } from '~/routes/admin.$class.quizzes.form/route';

interface QuizFormDrawerProps {
  open: boolean;
  onClose: () => void;
  classSlug: string;
  /**
   * The quiz being edited; null while open means creating a new one (as
   * `RepositoryFormDrawer`'s `repositoryTitle`). Null while closed is the
   * caller's inert default.
   */
  quizId: string | null;
  /** A new quiz's module, preset from the module page it was added from. */
  presetModuleId?: string;
}

/**
 * "New quiz" and "Edit quiz", as a half-drawer over whatever page opened it —
 * the same shape as `AssignmentFormModal` and `RepositoryFormDrawer`. The
 * quiz form needs more than any one page already has loaded (modules,
 * repositories to quiz against, source-material options, example prompts),
 * so the drawer fetches the quiz-form route's own loader data on open rather
 * than carrying it in from the caller — for a new quiz too, since the same
 * picker options and modules list load either way.
 */
const QuizFormDrawer = ({
  open,
  onClose,
  classSlug,
  quizId,
  presetModuleId,
}: QuizFormDrawerProps) => {
  // Stays on the section the viewer is already in: an assistant's quiz form
  // posts and loads under /assistant, never /admin, where its own loader
  // would refuse it.
  const rolePrefix = useLocation().pathname.split('/')[1] || 'admin';
  const fetcher = useFetcher<typeof quizFormLoader>();
  const isNew = quizId === null;
  const formPath = open
    ? `/${rolePrefix}/${classSlug}/quizzes/form?${
        quizId
          ? `quizId=${encodeURIComponent(quizId)}`
          : presetModuleId
            ? `moduleId=${encodeURIComponent(presetModuleId)}`
            : ''
      }`
    : null;

  // Refetch every time the drawer opens (for this or a different quiz), never
  // while it stays open: a parent re-render must not restart the load.
  const loadedForRef = useRef<string | null>(null);
  useEffect(() => {
    if (!open || !formPath) {
      loadedForRef.current = null;
      return;
    }
    if (loadedForRef.current === formPath) return;
    loadedForRef.current = formPath;
    fetcher.load(formPath);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, formPath]);

  // Not gated on `fetcher.state`: a background revalidation of this same
  // fetcher (React Router revalidates every mounted fetcher after any
  // mutation on the page, including QuizForm's own save) must not drop
  // `fetcher.data` to undefined and unmount QuizForm mid-submission. Matched
  // on the loaded data's own identity (its quiz's id, or no quiz at all for a
  // new one), never on `fetcher.state`. In edit mode `isEditing && !quiz` also
  // matches: the loader answers that way when the id no longer resolves to
  // anything (deleted since the click). Relies on `quizId` never flipping
  // between null and an id on one mounted instance, as `RepositoryFormDrawer`
  // does for `repositoryTitle`.
  const loaded = fetcher.data;
  const matchesTarget = Boolean(
    loaded &&
    (isNew ? !loaded.isEditing : loaded.quiz?.id === quizId || (loaded.isEditing && !loaded.quiz))
  );
  const ready = matchesTarget ? loaded : null;

  let body: React.ReactNode;
  if (!ready) {
    body = (
      <div className="flex items-center justify-center py-24">
        <IconLoader2 size={22} className="animate-spin text-ink-3" />
      </div>
    );
  } else if (!isNew && !ready.quiz) {
    body = (
      <p className="text-sm text-ink-3">This quiz is gone — someone may have just deleted it.</p>
    );
  } else {
    body = <QuizForm {...ready} close={onClose} />;
  }

  return (
    <QuizFormDrawerShell
      open={open}
      onClose={onClose}
      title={isNew ? 'Create New Quiz' : 'Edit Quiz'}
    >
      {body}
    </QuizFormDrawerShell>
  );
};

export default QuizFormDrawer;
