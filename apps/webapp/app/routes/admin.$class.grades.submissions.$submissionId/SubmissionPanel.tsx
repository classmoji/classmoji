import { useEffect, useRef } from 'react';
import { Button, ConfigProvider, Drawer, theme } from 'antd';
import { IconX } from '@tabler/icons-react';
import { useLocation, useNavigate, useParams } from 'react-router';

import { useDarkMode } from '~/hooks';
import SubmissionDetail from '~/components/features/grading/SubmissionDetail';
import {
  walkPosition,
  type SubmissionPanelOutletContext,
} from '../admin.$class.grades/gradingWalk';
import type { SubmissionPanelData } from './panel.server';

export type SubmissionPanelProps = {
  data: SubmissionPanelData & { canMutate: boolean; viewingAs?: boolean };
  context: SubmissionPanelOutletContext;
};

/** Keys typed into a field are the field's, not the walk's. */
const isTyping = (target: EventTarget | null) => {
  const el = target as HTMLElement | null;
  if (!el) return false;
  // A radio or checkbox (antd's Segmented) takes no letters.
  const textInput =
    el.tagName === 'INPUT' &&
    !['radio', 'checkbox', 'button', 'submit'].includes((el as HTMLInputElement).type);
  return (
    el.isContentEditable ||
    textInput ||
    ['TEXTAREA', 'SELECT'].includes(el.tagName) ||
    Boolean(el.closest?.('[contenteditable="true"]'))
  );
};

/**
 * One submission beside the gradebook: who and what, the submission on its
 * git host, autograding, an open regrade request, and the grade picker.
 * Previous / "Next to grade" (J / K) walk the gradebook's queue; Esc closes.
 */
const SubmissionPanel = ({ data, context }: SubmissionPanelProps) => {
  const { submission, who, assignment } = data;
  const navigate = useNavigate();
  const { pathname } = useLocation();
  const { class: classSlug } = useParams();
  const { isDarkMode } = useDarkMode();
  const base = `/${pathname.split('/')[1]}/${classSlug}`;

  const position = walkPosition(context.walk, submission.id);
  const close = () => navigate(context.gradesHref, { preventScrollReset: true });
  // The walk replaces the entry, so Back closes the panel rather than
  // stepping back through every submission graded.
  const go = (submissionId: string | undefined) => {
    if (submissionId)
      navigate(context.panelHref(submissionId), { replace: true, preventScrollReset: true });
  };

  // Read through a ref, so the listener is bound once.
  const keys = useRef({ next: () => {}, previous: () => {}, close: () => {} });
  keys.current = {
    next: () => go(position.next?.submissionId),
    previous: () => go(position.previous?.submissionId),
    close,
  };
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey || isTyping(e.target)) return;
      if (e.key === 'j' || e.key === 'J') keys.current.next();
      else if (e.key === 'k' || e.key === 'K') keys.current.previous();
      else if (e.key === 'Escape') keys.current.close();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const title = who.kind === 'team' ? who.name : (who.name ?? who.login ?? 'Student');
  const subtitle =
    who.kind === 'team'
      ? who.members
          .map(m => m.name ?? m.login ?? '')
          .filter(Boolean)
          .join(', ')
      : who.login
        ? `@${who.login}`
        : null;

  return (
    <ConfigProvider
      theme={{ algorithm: isDarkMode ? theme.darkAlgorithm : theme.defaultAlgorithm }}
    >
      <Drawer
        open
        onClose={close}
        // The gradebook stays usable beside the panel: clicking another cell
        // switches the panel.
        mask={false}
        // Esc is handled with J / K below, so it works wherever focus is.
        keyboard={false}
        size="min(420px, 100vw)"
        closeIcon={<IconX className="text-ink-1" size={18} />}
        data-testid="submission-panel"
        title={
          <div className="flex items-start justify-between gap-3 min-w-0">
            <div className="flex items-center gap-2.5 min-w-0">
              {who.kind === 'student' && who.avatar_url && (
                <img
                  src={who.avatar_url}
                  alt=""
                  className="h-8 w-8 shrink-0 rounded-full ring-1 ring-line"
                />
              )}
              <div className="flex flex-col min-w-0">
                <span className="truncate text-sm font-semibold text-ink-0">{title}</span>
                {subtitle && (
                  <span className="truncate text-xs font-normal text-ink-3">{subtitle}</span>
                )}
              </div>
            </div>
            <span
              className="shrink-0 pt-0.5 text-xs font-medium text-ink-3 tabular-nums"
              data-testid="submission-panel-position"
            >
              {position.index !== null
                ? `${position.index} of ${position.total} · ${position.left} left`
                : `${position.left} left`}
            </span>
          </div>
        }
        footer={
          <div className="flex items-center justify-between gap-3">
            <Button
              onClick={keys.current.previous}
              disabled={!position.previous}
              data-testid="submission-panel-previous"
            >
              Previous
            </Button>
            <span className="text-xs text-ink-3">J / K</span>
            <Button
              type="primary"
              onClick={keys.current.next}
              disabled={!position.next}
              data-testid="submission-panel-next"
            >
              Next to grade
            </Button>
          </div>
        }
      >
        <div className="flex flex-col gap-5" key={submission.id}>
          <SubmissionDetail
            data={data}
            canMutate={data.canMutate}
            viewingAs={data.viewingAs}
            emojiMappings={context.emojiMappings}
            instructionsHref={
              assignment.instructions ? `${base}/pages/${assignment.instructions.id}` : null
            }
            activityHref={`${base}/submissions/${submission.id}`}
          />
        </div>
      </Drawer>
    </ConfigProvider>
  );
};

export default SubmissionPanel;
