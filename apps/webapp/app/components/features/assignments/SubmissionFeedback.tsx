/**
 * Submission feedback in the webapp: where a repository assignment's feedback
 * goes (`Assignment.feedback_place`), and the teaching team's one shared text
 * per submission when it goes In Classmoji. Not the platform feedback board.
 *
 *   - `FeedbackPlacePicker`: the assignment form's "Where feedback goes" cards.
 *   - `SubmissionFeedbackEditor`: the gradebook submission panel's editor.
 *   - `SubmissionFeedbackButton`: the per-assignment grading page's button
 *     and editor modal.
 *   - `IssueFeedbackLink`: the issue link, when feedback goes on the issue.
 *   - `IssueFeedbackIcon`: the same, icon only, for a roster with its own
 *     Issue column (the assignment page's), so the number isn't repeated.
 *   - `StudentFeedbackLine`: the student's line under a released assignment.
 *
 * Saves post to `api.gitRepoAssignment.$class` `saveFeedback`; the page's
 * loaders run again after it, so a saved text comes back through them. The
 * text is plain: it is never rendered as HTML or markdown.
 */
import { useEffect, useRef, useState } from 'react';
import { Button, Input, Modal, Tooltip } from 'antd';
import {
  IconArrowUpRight,
  IconCircleDot,
  IconExternalLink,
  IconMessage,
  IconMessageFilled,
} from '@tabler/icons-react';
import { useFetcher, useParams } from 'react-router';
import dayjs from 'dayjs';
import { useCallout } from '@classmoji/ui-components';
import {
  FEEDBACK_PLACES_OFFERED,
  SUBMISSION_FEEDBACK_MAX_CHARS,
  type FeedbackPlace,
  type StudentFeedbackView,
} from '@classmoji/utils';

import { useGitWeb } from '~/hooks/useGitWeb';
import type { StaffFeedbackView } from '~/utils/submissionFeedback';

/**
 * Link colours: antd's global anchor colour outranks a plain utility, so the
 * ink tokens are forced. They switch with the theme.
 */
const LINK = 'text-ink-1! hover:text-ink-0! hover:underline underline-offset-2';

const CAPTION = 'Students see this once grades are released.';
const PLACEHOLDER = 'What went well, and what to change next time.';

/** "Ada Lovelace · Dec 1"; the author is left out when unknown. */
const byline = (authorName: string | null, updatedAt: string | null, format = 'MMM D') =>
  [authorName, updatedAt ? dayjs(updatedAt).format(format) : null].filter(Boolean).join(' · ');

// ---------------------------------------------------------------------------
// Assignment form: where feedback goes
// ---------------------------------------------------------------------------

const bar = 'h-1 rounded-full bg-stone-300 dark:bg-neutral-600';
const dot = 'h-2.5 w-2.5 shrink-0 rounded-full bg-stone-300 dark:bg-neutral-600';
const paper =
  'rounded border border-stone-300 dark:border-neutral-600 bg-white dark:bg-neutral-900';

const Thumb = ({ children }: { children: React.ReactNode }) => (
  <div
    aria-hidden
    className="flex h-24 flex-col gap-1.5 overflow-hidden rounded-lg border border-line bg-stone-100 dark:bg-neutral-800 p-2.5"
  >
    {children}
  </div>
);

const InAppThumb = () => (
  <Thumb>
    <div className="flex items-center gap-1.5">
      <span className={dot} />
      <span className="h-2.5 w-2.5 shrink-0 rounded-full bg-(--accent)" />
      <span className={dot} />
      <span className={dot} />
    </div>
    <div className={`flex flex-1 flex-col gap-1.5 p-2 ${paper}`}>
      <span className={`${bar} w-11/12`} />
      <span className={`${bar} w-3/4`} />
      <span className={`${bar} w-3/5`} />
      <span className={`${bar} w-1/3`} />
    </div>
  </Thumb>
);

const DiffLine = ({ kind, width }: { kind?: 'add' | 'del'; width: string }) => (
  <div
    className={`flex h-2.5 items-center rounded-sm border-l-[3px] pl-1.5 ${
      kind === 'add'
        ? 'border-green-500 bg-green-500/15'
        : kind === 'del'
          ? 'border-red-500 bg-red-500/15'
          : 'border-transparent'
    }`}
  >
    <span className={`${bar} ${width}`} />
  </div>
);

const PullRequestThumb = () => (
  <Thumb>
    <DiffLine width="w-3/5" />
    <DiffLine kind="del" width="w-2/5" />
    <DiffLine kind="add" width="w-3/4" />
    <div className={`ml-4 flex items-center gap-1.5 px-1.5 py-1 ${paper}`}>
      <span className={dot} />
      <span className={`${bar} flex-1`} />
    </div>
    <DiffLine kind="add" width="w-2/5" />
    <DiffLine width="w-1/4" />
  </Thumb>
);

const IssueThumb = () => (
  <Thumb>
    <div className="flex items-center gap-1.5">
      <span className="h-2.5 w-2.5 shrink-0 rounded-full border-2 border-green-500" />
      <span className={`${bar} w-3/5`} />
    </div>
    {['w-11/12', 'w-3/4'].map(width => (
      <div key={width} className="flex items-start gap-1.5">
        <span className={dot} />
        <div className={`flex flex-1 flex-col gap-1 p-1.5 ${paper}`}>
          <span className={`${bar} ${width}`} />
          <span className={`${bar} w-2/5`} />
        </div>
      </div>
    ))}
  </Thumb>
);

/** Static class names per card count (Tailwind never sees an interpolated one). */
const GRID_COLUMNS: Record<number, string> = {
  1: 'sm:grid-cols-1',
  2: 'sm:grid-cols-2',
  3: 'sm:grid-cols-3',
};

/**
 * One card per offered place (`FEEDBACK_PLACES_OFFERED`). The Issue card is
 * offered only when submitting closes an issue; the form moves the selection
 * off it when the mode changes to a push.
 */
export const FeedbackPlacePicker = ({
  value,
  onChange,
  issueAvailable,
}: {
  /** Null: none selected (an assignment whose place the screen was not given). */
  value: FeedbackPlace | null;
  onChange: (value: FeedbackPlace) => void;
  issueAvailable: boolean;
}) => {
  const { terms } = useGitWeb();
  const refs = useRef<Array<HTMLButtonElement | null>>([]);
  const cards: Record<
    FeedbackPlace,
    { title: string; text: string; thumb: React.ReactNode; unavailable?: string }
  > = {
    IN_APP: {
      title: 'In Classmoji',
      text: 'Written beside the grade. Students read it on their Assignments page.',
      thumb: <InAppThumb />,
    },
    PULL_REQUEST: {
      title: terms.PR,
      text: `Line-by-line comments on a feedback ${terms.pr} in each student ${terms.repo}.`,
      thumb: <PullRequestThumb />,
    },
    ISSUE: {
      title: terms.Issue,
      text: `Comments on the assignment's ${terms.issue} in each student ${terms.repo}.`,
      thumb: <IssueThumb />,
      unavailable: issueAvailable
        ? undefined
        : `For assignments submitted by closing ${terms.anIssue}`,
    },
  };

  const places = FEEDBACK_PLACES_OFFERED;
  const isUnavailable = (place: FeedbackPlace) => Boolean(cards[place].unavailable);
  // Roving tabindex: one card in the tab order (the selected one, else the
  // first), the arrow keys move between them as a radio group expects.
  const selectedIndex = places.findIndex(place => place === value);
  const tabStop = selectedIndex >= 0 ? selectedIndex : 0;
  const pick = (place: FeedbackPlace) => {
    if (!isUnavailable(place)) onChange(place);
  };
  const onKeyDown = (event: React.KeyboardEvent, index: number) => {
    const step =
      event.key === 'ArrowRight' || event.key === 'ArrowDown'
        ? 1
        : event.key === 'ArrowLeft' || event.key === 'ArrowUp'
          ? -1
          : 0;
    if (!step) return;
    event.preventDefault();
    const next = (index + step + places.length) % places.length;
    // An unavailable card still takes focus, so its reason is read out; it
    // is never selected.
    refs.current[next]?.focus();
    pick(places[next]);
  };

  return (
    <div
      role="radiogroup"
      aria-label="Where feedback goes"
      className={`mb-6 grid grid-cols-1 gap-3 ${GRID_COLUMNS[places.length] ?? 'sm:grid-cols-3'}`}
    >
      {places.map((place, index) => {
        const option = cards[place];
        const selected = place === value;
        const disabled = isUnavailable(place);
        const reasonId = `feedback-place-${place}-reason`;
        return (
          <button
            key={place}
            ref={el => {
              refs.current[index] = el;
            }}
            type="button"
            role="radio"
            aria-checked={selected}
            aria-disabled={disabled || undefined}
            aria-describedby={disabled ? reasonId : undefined}
            tabIndex={index === tabStop ? 0 : -1}
            data-place={place}
            onClick={() => pick(place)}
            onKeyDown={event => onKeyDown(event, index)}
            className={`flex flex-col gap-2.5 rounded-xl border p-3 text-left transition-colors ${
              selected
                ? 'border-(--accent) ring-1 ring-(--accent) bg-panel'
                : 'border-line bg-panel hover:border-line-strong'
            } ${disabled ? 'cursor-not-allowed opacity-55' : 'cursor-pointer'}`}
          >
            {option.thumb}
            <span className="flex items-center gap-2 text-sm font-semibold text-ink-0">
              <span
                className={`flex h-3.5 w-3.5 shrink-0 items-center justify-center rounded-full border ${
                  selected ? 'border-(--accent)' : 'border-line-strong'
                }`}
              >
                {selected && <span className="h-1.5 w-1.5 rounded-full bg-(--accent)" />}
              </span>
              {option.title}
            </span>
            <span className="text-xs leading-relaxed text-ink-3">{option.text}</span>
            {option.unavailable && (
              <span
                id={reasonId}
                className="self-start rounded-md bg-stone-100 dark:bg-neutral-800 px-2 py-0.5 text-[11px] text-ink-1"
              >
                {option.unavailable}
              </span>
            )}
          </button>
        );
      })}
    </div>
  );
};

// ---------------------------------------------------------------------------
// Staff: saving
// ---------------------------------------------------------------------------

/** What `saveFeedback` answers. */
export interface SaveFeedbackResult {
  action?: string;
  success?: string;
  error?: string;
  changed?: boolean;
  cleared?: boolean;
  feedback?: { text: string; authorName: string | null; updatedAt: string } | null;
}

/**
 * Save submissions' feedback through one fetcher, so the result can close a
 * modal or show an error beside the editor (and as a notice). The page's
 * loaders run again after a save, which brings the stored text back.
 *
 * One save at a time: a second call while one is in flight (a Save click
 * whose mousedown already blurred, and so saved, the editor) does nothing.
 * The gradebook panel owns its saver above the per-submission editor, so a
 * save started on blur reports back after J/K has moved to the next
 * submission; React Router lets an unmounted fetcher's submission finish
 * either way (it is queued for deletion, not aborted).
 */
export const useSaveSubmissionFeedback = (onSaved?: (result: SaveFeedbackResult) => void) => {
  const fetcher = useFetcher<SaveFeedbackResult>();
  const { class: classSlug } = useParams();
  const callout = useCallout();
  const [failure, setFailure] = useState<{ id: string; message: string } | null>(null);
  // The submission being saved, set before the fetcher's state moves.
  const inFlight = useRef<string | null>(null);
  const onSavedRef = useRef(onSaved);
  onSavedRef.current = onSaved;
  const busy = fetcher.state !== 'idle';

  useEffect(() => {
    if (fetcher.state !== 'idle' || inFlight.current === null) return;
    const id = inFlight.current;
    inFlight.current = null;
    const result = fetcher.data;
    if (result?.success) {
      callout.show({ variant: 'success', title: result.success, autoDismissMs: 2000 });
      onSavedRef.current?.(result);
    } else {
      const message = result?.error ?? 'Could not save the feedback. Try again.';
      setFailure({ id, message });
      callout.show({ variant: 'error', title: message });
    }
    // `callout` is stable per CalloutProvider.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fetcher.state, fetcher.data]);

  /** Start a save; false when one is already in flight. */
  const save = (gitRepoAssignmentId: string, feedback: string): boolean => {
    if (inFlight.current !== null || busy) return false;
    inFlight.current = gitRepoAssignmentId;
    setFailure(null);
    fetcher.submit(
      { gitRepoAssignmentId, feedback },
      {
        method: 'post',
        action: `/api/gitRepoAssignment/${classSlug}?action=saveFeedback`,
        encType: 'application/json',
      }
    );
    return true;
  };

  return {
    save,
    busy,
    /** The last save's error, for the submission it was about. */
    errorFor: (gitRepoAssignmentId: string) =>
      failure?.id === gitRepoAssignmentId ? failure.message : null,
    clearError: () => setFailure(null),
  };
};

export type SubmissionFeedbackSaver = ReturnType<typeof useSaveSubmissionFeedback>;

const FeedbackText = ({ text }: { text: string }) => (
  <p className="m-0 whitespace-pre-wrap break-words text-sm leading-relaxed text-ink-1">{text}</p>
);

// ---------------------------------------------------------------------------
// Staff: the gradebook's submission panel
// ---------------------------------------------------------------------------

/**
 * The submission panel's Feedback section when feedback goes In Classmoji:
 * the editor, or the text read-only where the viewer cannot change things
 * (a read-only classroom, or viewing as someone). On the viewer's own
 * submission there is no editor: the text read-only once released, nothing
 * of it before.
 *
 * A changed text is saved when the field loses focus (a click on a grade,
 * another cell or "Next to grade") and when the editor goes away with the
 * field still focused, so moving on never loses it; Save stays.
 * A cleared field is saved only with Save. `saver` belongs to the panel, so a
 * save started here reports back after the panel has moved on.
 */
export const SubmissionFeedbackEditor = ({
  submissionId,
  feedback,
  editable,
  saver,
}: {
  submissionId: string;
  feedback: StaffFeedbackView;
  editable: boolean;
  saver: SubmissionFeedbackSaver;
}) => {
  const saved = feedback.text ?? '';
  const [draft, setDraft] = useState(saved);
  const { save, busy } = saver;
  const error = saver.errorFor(submissionId);
  // The stored text, once the loaders bring a save back.
  useEffect(() => setDraft(saved), [saved]);

  const changed = draft.trim() !== saved;
  const canEdit = editable && !feedback.isOwnSubmission;
  // A field that is removed while it has focus gets no blur (browser Back, a
  // keyboard move to another page), so a changed text is also saved when the
  // editor goes away. A save already started on blur makes this one a no-op.
  const unsaved = useRef<{ id: string; text: string } | null>(null);
  unsaved.current =
    canEdit && changed && draft.trim() !== '' ? { id: submissionId, text: draft } : null;
  const saveRef = useRef(save);
  saveRef.current = save;
  useEffect(
    () => () => {
      if (unsaved.current) saveRef.current(unsaved.current.id, unsaved.current.text);
    },
    []
  );

  const meta = feedback.text
    ? byline(feedback.authorName, feedback.updatedAt, 'MMM D, h:mm A')
    : '';
  const readOnlyText = feedback.text ? (
    <div className="flex flex-col gap-1.5" data-testid="submission-feedback-text">
      <FeedbackText text={feedback.text} />
      {meta && <span className="text-xs text-ink-3">{meta}</span>}
    </div>
  ) : null;

  if (feedback.isOwnSubmission) {
    return (
      <div className="flex flex-col gap-2">
        {readOnlyText}
        <span className="text-xs text-ink-3" data-testid="submission-feedback-own">
          You can&rsquo;t write feedback on your own submission.
        </span>
      </div>
    );
  }

  if (!editable) {
    return readOnlyText ?? <span className="text-xs text-ink-3">No feedback yet</span>;
  }

  return (
    <div className="flex flex-col gap-2" data-testid="submission-feedback-editor">
      <Input.TextArea
        aria-label="Feedback for the student"
        value={draft}
        onChange={e => setDraft(e.target.value)}
        onBlur={() => {
          if (changed && draft.trim() !== '') save(submissionId, draft);
        }}
        placeholder={PLACEHOLDER}
        maxLength={SUBMISSION_FEEDBACK_MAX_CHARS}
        autoSize={{ minRows: 4, maxRows: 12 }}
        disabled={busy}
      />
      {error && (
        <span
          className="text-xs text-rose-600 dark:text-rose-400"
          data-testid="submission-feedback-error"
        >
          {error}
        </span>
      )}
      <div className="flex items-center justify-between gap-3">
        <span className="text-xs text-ink-3">
          {CAPTION}
          {meta && <span className="block">{meta}</span>}
        </span>
        <Button
          type="primary"
          size="small"
          loading={busy}
          disabled={!changed}
          onClick={() => save(submissionId, draft)}
        >
          Save
        </Button>
      </div>
    </div>
  );
};

/**
 * The link to a submission's issue, where its feedback is written when the
 * assignment's feedback goes on the issue.
 */
export const IssueFeedbackLink = ({
  href,
  label,
  ariaLabel,
}: {
  href: string;
  /** What the link reads ("Issue #3 comments", or "#3" in a table cell). */
  label: string;
  /** A fuller name for screen readers, where `label` is short. */
  ariaLabel?: string;
}) => (
  <span className="inline-flex min-w-0 items-center gap-1.5" data-testid="issue-feedback-link">
    <IconCircleDot size={15} className="shrink-0 text-green-600 dark:text-green-400" />
    <a
      href={href}
      target="_blank"
      rel="noreferrer"
      aria-label={ariaLabel}
      className={`${LINK} whitespace-nowrap`}
    >
      {label}
    </a>
    <IconExternalLink size={12} className="shrink-0 text-ink-4" />
  </span>
);

/**
 * Same destination as `IssueFeedbackLink`, icon only: for a roster that
 * already has its own "Issue" column naming the submission's issue (#N,
 * linked), so a second #N beside the grade would only repeat it. The same
 * message-bubble glyph `SubmissionFeedbackButton` uses for its "goes In
 * Classmoji" case, in the same size box, opening the issue in a new tab
 * instead of the in-app editor. The hover tooltip reads the same as the
 * student's own issue-feedback bubble (`StudentFeedbackLine`); `ariaLabel`
 * stays the fuller, submission-specific text for screen readers.
 */
export const IssueFeedbackIcon = ({
  href,
  ariaLabel,
}: {
  href: string;
  /** There's no visible label here, so this carries the full context. */
  ariaLabel: string;
}) => {
  const { terms } = useGitWeb();
  return (
    <span className="inline-flex shrink-0 items-center" data-testid="issue-feedback-icon">
      <Tooltip title={`Give feedback on the ${terms.issue}`}>
        <a
          href={href}
          target="_blank"
          rel="noreferrer"
          aria-label={ariaLabel}
          className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-ink-4! transition-colors hover:bg-stone-100! hover:text-ink-1! dark:hover:bg-neutral-800!"
        >
          <IconMessage size={17} />
        </a>
      </Tooltip>
      <IconArrowUpRight size={12} className="shrink-0 -ml-1 text-ink-4" />
    </span>
  );
};

// ---------------------------------------------------------------------------
// Staff: the per-assignment grading page
// ---------------------------------------------------------------------------

/**
 * A submission's feedback on the grading page: a message icon beside the
 * grade, filled when a text exists, opening the editor. Read-only (a view of
 * the text, nothing when there is none) where the viewer cannot change
 * things, and on the viewer's own submission once its grades are released
 * (nothing before). While the draft differs from the stored text, only
 * Cancel (or the close button) discards it: the mask and Esc do not.
 */
export const SubmissionFeedbackButton = ({
  submissionId,
  name,
  feedback,
  editable,
}: {
  submissionId: string;
  /** The student's or team's name, for the label and the modal's title. */
  name: string;
  feedback: StaffFeedbackView;
  editable: boolean;
}) => {
  const saved = feedback.text ?? '';
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState(saved);
  const { save, busy, errorFor, clearError } = useSaveSubmissionFeedback(() => setOpen(false));
  const error = errorFor(submissionId);
  // The viewer's own submission is never theirs to write.
  const canEdit = editable && !feedback.isOwnSubmission;

  if (!canEdit && !feedback.text) return null;

  const has = Boolean(feedback.text);
  const Icon = has ? IconMessageFilled : IconMessage;
  const openEditor = () => {
    setDraft(saved);
    clearError();
    setOpen(true);
  };
  const close = () => {
    if (!busy) setOpen(false);
  };
  const dirty = canEdit && draft.trim() !== saved;
  const meta = has ? byline(feedback.authorName, feedback.updatedAt) : '';

  return (
    <>
      <Tooltip title={has ? 'View feedback' : 'Give feedback'}>
        <button
          type="button"
          onClick={openEditor}
          aria-label={has ? `Feedback for ${name}` : `Add feedback for ${name}`}
          data-testid="submission-feedback-button"
          data-has-feedback={has ? 'true' : 'false'}
          className={`inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-md transition-colors hover:bg-stone-100 dark:hover:bg-neutral-800 ${
            has ? 'text-(--accent)' : 'text-ink-4 hover:text-ink-1'
          }`}
        >
          <Icon size={17} />
        </button>
      </Tooltip>
      <Modal
        title={`Feedback for ${name}`}
        open={open}
        onCancel={close}
        destroyOnHidden
        mask={{ closable: !dirty && !busy }}
        keyboard={!dirty && !busy}
        footer={
          canEdit ? (
            <div className="flex items-center gap-3">
              <span className="flex-1 text-left text-xs text-ink-3">{CAPTION}</span>
              <Button onClick={close} disabled={busy}>
                Cancel
              </Button>
              <Button
                type="primary"
                loading={busy}
                disabled={!dirty}
                onClick={() => save(submissionId, draft)}
              >
                Save
              </Button>
            </div>
          ) : (
            <Button onClick={close}>Close</Button>
          )
        }
      >
        {meta && <p className="m-0 pt-1 text-xs text-ink-3">{meta}</p>}
        {canEdit ? (
          <>
            <Input.TextArea
              className="mt-3"
              aria-label={`Feedback for ${name}`}
              rows={7}
              value={draft}
              onChange={e => setDraft(e.target.value)}
              placeholder={PLACEHOLDER}
              maxLength={SUBMISSION_FEEDBACK_MAX_CHARS}
              disabled={busy}
            />
            {error && (
              <p
                className="m-0 mt-2 text-xs text-rose-600 dark:text-rose-400"
                data-testid="submission-feedback-error"
              >
                {error}
              </p>
            )}
          </>
        ) : (
          <>
            <div className="max-h-[60vh] overflow-y-auto py-3">
              <FeedbackText text={saved} />
            </div>
            {feedback.isOwnSubmission && (
              <p className="m-0 text-xs text-ink-3" data-testid="submission-feedback-own">
                You can&rsquo;t write feedback on your own submission.
              </p>
            )}
          </>
        )}
      </Modal>
    </>
  );
};

// ---------------------------------------------------------------------------
// Student: the Assignments page row
// ---------------------------------------------------------------------------

/**
 * Under a released assignment's repository: the in-app feedback, opened in a
 * reader, or the link to the issue it was written on.
 */
// The `!` forces: a plain utility loses to antd's own anchor colour when this
// lands on an `<a>` (the issue-feedback link below), so without it the link's
// hover looked different from the button's (see `LINK`'s own comment above).
const compactIconClass =
  'inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-green-600! dark:text-green-400! transition-colors hover:bg-stone-100! dark:hover:bg-neutral-800!';

export const StudentFeedbackLine = ({
  feedback,
  title,
  compact = false,
}: {
  feedback: StudentFeedbackView;
  /** The assignment's title, for the reader's heading. */
  title: string;
  /**
   * Icon only, its byline and "Read feedback"/issue copy moved into a hover
   * tooltip (the full text still shows once the popup opens) — for a spot
   * tight on room beside the grade (the Assignments table's Grade column, the
   * instructions page's header line).
   */
  compact?: boolean;
}) => {
  const { terms } = useGitWeb();
  const [open, setOpen] = useState(false);

  if (feedback.place === 'ISSUE') {
    const label = `Feedback on the ${terms.issue}`;
    if (compact) {
      // "Read feedback on the issue": parallel to the in-app tooltip's "Read
      // feedback" below, since both are the same affordance (an icon whose
      // tooltip names the action a click takes) — the plain `label` below is
      // a statement on the row itself, which needs no "Read" verb.
      const tooltipLabel = `Read feedback on the ${terms.issue}`;
      return (
        <span className="inline-flex shrink-0 items-center">
          <Tooltip title={tooltipLabel}>
            <a
              href={feedback.url}
              target="_blank"
              rel="noreferrer"
              aria-label={tooltipLabel}
              className={compactIconClass}
              data-testid="student-feedback-issue-icon"
            >
              <IconMessage size={15} />
            </a>
          </Tooltip>
          <IconArrowUpRight size={12} className="shrink-0 -ml-1 text-ink-4" />
        </span>
      );
    }
    return (
      <span className="mt-1 inline-flex min-w-0 items-center gap-1.5 text-xs">
        <IconCircleDot size={15} className="shrink-0 text-green-600 dark:text-green-400" />
        <a
          href={feedback.url}
          target="_blank"
          rel="noreferrer"
          className={`${LINK} whitespace-nowrap`}
          data-testid="student-feedback-issue"
        >
          {label}
        </a>
        <IconExternalLink size={12} className="shrink-0 text-ink-4" />
      </span>
    );
  }

  const meta = byline(feedback.authorName, feedback.updatedAt);
  const trigger = compact ? (
    <Tooltip title="Read feedback">
      <button
        type="button"
        onClick={() => setOpen(true)}
        aria-label="Read feedback"
        className={`cursor-pointer ${compactIconClass}`}
        data-testid="student-feedback-open-icon"
      >
        <IconMessage size={15} />
      </button>
    </Tooltip>
  ) : (
    <span className="mt-1 inline-flex min-w-0 items-center gap-1.5 text-xs">
      <IconMessage size={15} className="shrink-0 text-green-600 dark:text-green-400" />
      <button
        type="button"
        onClick={() => setOpen(true)}
        className={`cursor-pointer ${LINK}`}
        data-testid="student-feedback-open"
      >
        Read feedback
      </button>
      {meta && <span className="shrink-0 text-ink-3">{meta}</span>}
    </span>
  );
  return (
    <>
      {trigger}
      <Modal
        title={`Feedback on ${title}`}
        open={open}
        onCancel={() => setOpen(false)}
        footer={<Button onClick={() => setOpen(false)}>Close</Button>}
      >
        {meta && <p className="m-0 pt-1 text-xs text-ink-3">{meta}</p>}
        <div className="max-h-[60vh] overflow-y-auto py-3" data-testid="student-feedback-text">
          <FeedbackText text={feedback.text} />
        </div>
      </Modal>
    </>
  );
};
