import { useCallback, useEffect, useRef, useState } from 'react';
import dayjs from 'dayjs';
import { IconSend2, IconTrash } from '@tabler/icons-react';
import { Avatar, Pill } from '@classmoji/ui-components';
import { HANDIN_COMMENT_MAX_CHARS } from '@classmoji/utils';
import { HANDIN_SESSION_ENDED } from '~/utils/handInRefusals';

/** One comment, as `api.handin-comments.$class.$assignmentId` answers it. */
export interface SubmissionComment {
  id: string;
  body: string;
  createdAt: string;
  author: { id: string; name: string | null; image: string | null };
  /** Written by the teaching team. */
  fromStaff: boolean;
  /** The viewer may delete it (their own, or any for an owner or teacher). */
  canDelete: boolean;
}

interface ThreadAnswer {
  ok?: boolean;
  error?: string;
  thread?: { studentId: string; canWrite: boolean; comments: SubmissionComment[] };
}

export interface SubmissionCommentsProps {
  classSlug: string;
  assignmentId: string;
  /**
   * Whose thread, for the teaching team. A student leaves it out: their
   * thread is their own, whatever is sent.
   */
  studentId?: string;
  /** A team assignment: the thread is the team's (for staff, `studentId` names the team). */
  team?: boolean;
  /** Whether the page lets this viewer write (not read-only, not View as, invite accepted). */
  canWrite: boolean;
  /** The session user, to mark their own comments. */
  viewerId: string;
  className?: string;
}

const stamp = (value: string) => {
  const at = dayjs(value);
  return at.isSame(dayjs(), 'day') ? at.format('h:mm A') : at.format('MMM D, h:mm A');
};

/**
 * The comment thread of a file upload assignment: the private conversation
 * between one student and the class's teaching team about that student's
 * work. Loads from and writes to `/api/handin-comments/:class/:assignmentId`,
 * which decides who may read and write; `canWrite` only hides the controls.
 */
const SubmissionComments = ({
  classSlug,
  assignmentId,
  studentId,
  team = false,
  canWrite,
  viewerId,
  className,
}: SubmissionCommentsProps) => {
  const endpoint = `/api/handin-comments/${encodeURIComponent(classSlug)}/${encodeURIComponent(assignmentId)}`;
  const [comments, setComments] = useState<SubmissionComment[] | null>(null);
  const [threadWritable, setThreadWritable] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const list = useRef<HTMLUListElement>(null);

  useEffect(() => {
    const controller = new AbortController();
    setComments(null);
    setLoadError(null);
    setError(null);
    const query = studentId ? `?student=${encodeURIComponent(studentId)}` : '';
    fetch(`${endpoint}${query}`, { signal: controller.signal })
      .then(async res => {
        if (res.status === 401) throw new Error(HANDIN_SESSION_ENDED);
        const answer = (await res.json().catch(() => null)) as ThreadAnswer | null;
        if (!res.ok || !answer?.ok || !answer.thread) {
          throw new Error(answer?.error ?? 'Could not load the comments.');
        }
        setComments(answer.thread.comments);
        setThreadWritable(answer.thread.canWrite);
      })
      .catch((cause: unknown) => {
        if (controller.signal.aborted) return;
        setLoadError(cause instanceof Error ? cause.message : 'Could not load the comments.');
      });
    return () => controller.abort();
  }, [endpoint, studentId]);

  const post = useCallback(
    async (body: Record<string, unknown>) => {
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      }).catch(() => null);
      if (res?.status === 401) throw new Error(HANDIN_SESSION_ENDED);
      const answer = (await res?.json().catch(() => null)) as {
        ok?: boolean;
        error?: string;
        comment?: SubmissionComment;
      } | null;
      if (!res?.ok || !answer?.ok) {
        throw new Error(answer?.error ?? 'Could not save. Check your connection and try again.');
      }
      return answer;
    },
    [endpoint]
  );

  const add = async () => {
    if (busy || text.trim() === '') return;
    setBusy(true);
    setError(null);
    try {
      const { comment } = await post({ intent: 'add', body: text, studentId });
      if (comment) setComments(current => [...(current ?? []), comment]);
      setText('');
      requestAnimationFrame(() => {
        list.current?.lastElementChild?.scrollIntoView({ block: 'nearest' });
      });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not save.');
    } finally {
      setBusy(false);
    }
  };

  const remove = async (id: string) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await post({ intent: 'delete', commentId: id });
      setComments(current => (current ?? []).filter(c => c.id !== id));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not delete.');
    } finally {
      setBusy(false);
    }
  };

  const writable = canWrite && threadWritable;

  return (
    <section
      aria-label="Comments"
      className={`rounded-2xl bg-panel ring-1 ring-line p-4 flex flex-col gap-4 ${className ?? ''}`}
    >
      <div>
        <h2 className="text-sm font-semibold text-ink-1">
          {studentId && studentId !== viewerId ? 'Comments' : 'Have a question about this assignment?'}
        </h2>
        <p className="text-xs text-ink-3">
          {studentId && studentId !== viewerId
            ? team
              ? 'Asked anytime, separate from the notes submitted with the work. Only this team and the teaching team see these.'
              : 'Asked anytime, separate from the notes submitted with the work. Only this student and the teaching team see these.'
            : team
              ? 'Ask anytime, even before submitting — separate from the notes your team submits with its work. Only your team and your teaching team see these.'
              : 'Ask anytime, even before submitting — separate from the notes you submit with your work. Only you and your teaching team see these.'}
        </p>
      </div>

      {loadError ? (
        <div role="alert" className="text-sm text-rose-ink">
          {loadError}
        </div>
      ) : comments === null ? (
        <div className="py-6 text-center text-sm text-ink-3">Loading…</div>
      ) : comments.length === 0 ? (
        <div className="py-6 text-center text-ink-3">
          <div className="text-sm font-medium">No comments yet</div>
        </div>
      ) : (
        <ul ref={list} className="flex flex-col gap-4 max-h-[28rem] overflow-y-auto">
          {comments.map(c => (
            <li key={c.id} className="group flex items-start gap-2.5">
              <Avatar image={c.author.image} name={c.author.name} seed={c.author.id} size={26} />
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-1.5 text-xs">
                  <span className="min-w-0 truncate text-sm font-semibold text-ink-1">
                    {c.author.id === viewerId ? 'You' : (c.author.name ?? 'Unknown')}
                  </span>
                  {c.fromStaff && <Pill hue="indigo">Staff</Pill>}
                  <time dateTime={c.createdAt} className="shrink-0 text-ink-3">
                    {stamp(c.createdAt)}
                  </time>
                  {canWrite && c.canDelete && (
                    <button
                      type="button"
                      className="ml-auto shrink-0 text-ink-3 opacity-0 hover:text-ink-1 focus:opacity-100 group-hover:opacity-100 disabled:opacity-50"
                      disabled={busy}
                      onClick={() => void remove(c.id)}
                      aria-label="Delete comment"
                    >
                      <IconTrash size={14} />
                    </button>
                  )}
                </div>
                <div className="mt-0.5 whitespace-pre-wrap break-words text-sm text-ink-1">
                  {c.body}
                </div>
              </div>
            </li>
          ))}
        </ul>
      )}

      {error && (
        <div role="alert" className="text-sm text-rose-ink">
          {error}
        </div>
      )}

      {writable && !loadError && comments !== null && (
        <form
          className="flex flex-col gap-2"
          onSubmit={e => {
            e.preventDefault();
            void add();
          }}
        >
          <label htmlFor={`handin-comment-${assignmentId}`} className="sr-only">
            Add a comment
          </label>
          <div className="flex items-end gap-2 rounded-xl ring-1 ring-line px-3 py-2 focus-within:ring-accent">
            <textarea
              id={`handin-comment-${assignmentId}`}
              rows={1}
              value={text}
              maxLength={HANDIN_COMMENT_MAX_CHARS}
              disabled={busy}
              onChange={e => {
                setText(e.target.value);
                // Grows with the text, up to a few lines, then scrolls.
                e.target.style.height = 'auto';
                e.target.style.height = `${Math.min(e.target.scrollHeight, 160)}px`;
              }}
              onKeyDown={e => {
                // Enter sends; Shift+Enter starts a new line.
                if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                  e.preventDefault();
                  if (!busy && text.trim() !== '') {
                    e.currentTarget.style.height = 'auto';
                    void add();
                  }
                }
              }}
              placeholder="Write a comment…"
              className="min-w-0 flex-1 resize-none bg-transparent py-1 text-sm text-ink-1 placeholder:text-ink-4 outline-none! disabled:opacity-60"
            />
            <button
              type="submit"
              className="shrink-0 rounded-lg p-1.5 text-accent hover:bg-nav-hover disabled:text-ink-4 disabled:hover:bg-transparent"
              disabled={busy || text.trim() === ''}
              aria-label="Send comment"
              title="Send (Enter)"
            >
              <IconSend2 size={18} />
            </button>
          </div>
          {text.length > HANDIN_COMMENT_MAX_CHARS - 200 && (
            <span className="text-right text-xs text-ink-3">
              {text.length} / {HANDIN_COMMENT_MAX_CHARS}
            </span>
          )}
        </form>
      )}
    </section>
  );
};

export default SubmissionComments;
