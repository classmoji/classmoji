import { Input } from 'antd';
import dayjs from 'dayjs';
import type { RegradeSummary } from '@classmoji/services';

const RESOLVED_LABEL: Record<Exclude<RegradeSummary['status'], 'IN_REVIEW'>, string> = {
  APPROVED: 'Approved',
  DENIED: 'Denied',
};

export interface RegradeBoxProps {
  request: Omit<RegradeSummary, 'created_at' | 'resolved_at'> & {
    created_at: Date | string;
    resolved_at: Date | string | null;
  };
  /**
   * The reply draft and its setter, lifted to the owning drawer so its
   * footer's Approve/Deny can read the same value this textarea edits.
   * Omitted on the gradebook's own read-only panel, which never resolves a
   * regrade from here — and once resolved, the request has nothing left to
   * reply to, so the textarea never shows regardless.
   */
  reply?: string;
  onReplyChange?: (value: string) => void;
  /** While a resolution (or another change to this submission) is in flight. */
  disabled?: boolean;
}

/**
 * A repo-assignment regrade request, latest first: the student's comment,
 * and, while it's still open (IN_REVIEW) and `onReplyChange` is given, a
 * reply field — the resolve buttons themselves are the owning drawer's own
 * footer, not here, so they can close the drawer on completion. The note
 * beneath it says plainly that the reply reaches the student either way
 * (`RegradeRequestsTable` shows a resolved request's `grader_comment` to the
 * student regardless of status): there's no separate "just save the reply"
 * action, so a grader shouldn't read typing one as harmless on its own. Once
 * resolved, shows the outcome instead (who resolved it, when, and their
 * reply) rather than disappearing: the "View regrade" button that opens this
 * drawer stays named and clickable after a decision, not just while one is
 * pending.
 *
 * No grade here either way: a request never carries a proposed grade, only a
 * comment, so a "was X now Y" pair here reads as the student's ask, which it
 * never is. Who graded it, when, and the new grade once one is picked live in
 * the Grade section right below instead.
 *
 * `created_at`/`resolved_at` are widened to `Date | string`: a real `Date`
 * from the gradebook's own loader (React Router's single-fetch
 * turbo-stream), an ISO string from the other two surfaces' plain `fetch` of
 * `/api/submission-panel`.
 */
const RegradeBox = ({ request, reply, onReplyChange, disabled }: RegradeBoxProps) => {
  const resolved = request.status !== 'IN_REVIEW';

  return (
    <div className="flex flex-col gap-2">
      <section
        className="flex flex-col gap-2 rounded-lg p-3 ring-1 ring-indigo-bord bg-indigo-bg"
        data-testid="submission-panel-regrade"
      >
        <span className="text-xs font-semibold text-indigo-ink">
          Regrade requested {dayjs(request.created_at).format('MMM D')}
        </span>
        {request.student_comment && (
          <p className="m-0 whitespace-pre-wrap text-sm text-ink-1">{request.student_comment}</p>
        )}
        {resolved && (
          <p className="m-0 text-xs text-ink-3" data-testid="submission-panel-regrade-outcome">
            {RESOLVED_LABEL[request.status as 'APPROVED' | 'DENIED']}
            {request.resolved_by?.name ? ` by ${request.resolved_by.name}` : ''}
            {request.resolved_at ? ` · ${dayjs(request.resolved_at).format('MMM D')}` : ''}
          </p>
        )}
        {resolved && request.grader_comment && (
          <p className="m-0 whitespace-pre-wrap text-sm text-ink-2">{request.grader_comment}</p>
        )}
        {!resolved && onReplyChange && (
          <Input.TextArea
            value={reply}
            onChange={e => onReplyChange(e.target.value)}
            placeholder="Reply to the student"
            autoSize={{ minRows: 4, maxRows: 8 }}
            disabled={disabled}
            data-testid="submission-panel-regrade-reply"
          />
        )}
      </section>
      {!resolved && onReplyChange && (
        <p className="m-0 text-xs text-ink-3" data-testid="submission-panel-regrade-reply-note">
          The student will see your reply whether you Approve or Deny this request.
        </p>
      )}
    </div>
  );
};

export default RegradeBox;
