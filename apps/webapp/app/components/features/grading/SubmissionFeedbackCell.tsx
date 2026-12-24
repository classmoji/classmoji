import {
  IssueFeedbackIcon,
  SubmissionFeedbackButton,
} from '~/components/features/assignments/SubmissionFeedback';
import type { StaffFeedbackView } from '~/utils/submissionFeedback';

export interface SubmissionFeedbackCellProps {
  submissionId: string;
  /** The student or team's display name, for the editor's label and title. */
  name: string;
  feedbackPlace: string | null | undefined;
  /** This assignment's in-app feedback on the submission; null wherever
   * feedback doesn't go In Classmoji. */
  staffFeedback: StaffFeedbackView | null | undefined;
  providerIssueNumber: number | null | undefined;
  /** The issue's URL, for the ISSUE place's icon link — built by the caller,
   * since the repo name and the git host differ per surface. */
  issueHref: string;
  /** `terms.issue` (Github "issue"/Gitlab's own term), for the icon's aria
   * label — built by the caller, since the git host differs per surface. */
  issueTerm: string;
  /** Whether the viewer may write feedback here (the classroom takes
   * changes, and they are not viewing as someone). */
  editable: boolean;
}

/**
 * A submission's Feedback cell: In Classmoji, the shared editor button
 * (filled once a text exists); on the issue, an icon linking to it (the
 * number itself already shows beside the grade, in the Repo column, so this
 * never repeats it). Nothing for any other place. The one Feedback cell
 * every surface that lists repo submissions shows, alongside
 * `SubmissionGradeCell` — see its own doc comment for why they're shared.
 */
const SubmissionFeedbackCell = ({
  submissionId,
  name,
  feedbackPlace,
  staffFeedback,
  providerIssueNumber,
  issueHref,
  issueTerm,
  editable,
}: SubmissionFeedbackCellProps) => {
  if (feedbackPlace === 'IN_APP' && staffFeedback) {
    return (
      <SubmissionFeedbackButton
        submissionId={submissionId}
        name={name}
        feedback={staffFeedback}
        editable={editable}
      />
    );
  }
  if (feedbackPlace === 'ISSUE' && providerIssueNumber != null) {
    return (
      <IssueFeedbackIcon
        href={issueHref}
        ariaLabel={`Feedback on ${issueTerm} #${providerIssueNumber}`}
      />
    );
  }
  return null;
};

export default SubmissionFeedbackCell;
