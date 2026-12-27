import type { FeedbackPlace } from '@classmoji/utils';
import { IconExternalLink } from '@tabler/icons-react';

import { useGitWeb } from '~/hooks';
import { IssueFeedbackLink } from '~/components/features/assignments/SubmissionFeedback';
import type { StaffFeedbackView } from '~/utils/submissionFeedback';
import { ExternalLink } from './SubmissionDetail';
import { Section } from './SubmissionGradeSection';

export interface RegradeSubmissionSummaryProps {
  repoName: string;
  /** Null where this submission has no issue (push mode, none opened). */
  issueNumber: number | null;
  feedbackPlace: FeedbackPlace;
  /** Null where the assignment's feedback doesn't go In Classmoji, or there is none yet. */
  feedback: StaffFeedbackView | null;
}

/**
 * The "Regrade" drawers' own, lighter Submission section: the same
 * card and link `SubmissionPanel`/`SubmissionDetail` used for Repo/Issue
 * before this branch, repo-first — one line, "repo-name · Issue #N" where
 * there's an issue (the issue is a detail of the repo, not the other way
 * round), the plain repo link otherwise, inside the shared bordered card,
 * with a small gray open-link icon trailing the text (the same icon/size the
 * Issue-feedback link elsewhere in this file family uses) — plus its own
 * Feedback section below, same eyebrow label as Submission. The
 * fuller facts (status, commit, analytics, instructions) stay on the
 * gradebook's own panel, since here the grader already knows which row they
 * clicked from, and this component isn't told the assignment's submission
 * mode, so it can't also show commit info the way that panel does for a push
 * submission. On the issue, Feedback links to it with the same
 * `IssueFeedbackLink` button and "Issue #N comments" label
 * `SubmissionDetail`'s own Feedback section uses. In Classmoji, Feedback has
 * no link to go to either (there is no separate page for it, and this drawer
 * does not duplicate its editor): the stored text (or "No feedback yet")
 * shows in its place.
 */
const RegradeSubmissionSummary = ({
  repoName,
  issueNumber,
  feedbackPlace,
  feedback,
}: RegradeSubmissionSummaryProps) => {
  const web = useGitWeb();

  return (
    <>
      <Section label="Submission">
        <div className="flex flex-col gap-1.5 rounded-lg ring-1 ring-line p-3 text-sm">
          <span className="inline-flex min-w-0 items-center gap-1">
            {issueNumber != null ? (
              <ExternalLink href={web.issue(repoName, issueNumber)}>
                <span className="inline-flex items-center gap-1">
                  {repoName} · Issue #{issueNumber}
                  <IconExternalLink size={12} className="shrink-0 text-ink-4" />
                </span>
              </ExternalLink>
            ) : (
              <ExternalLink href={web.repo(repoName)}>{repoName}</ExternalLink>
            )}
            {issueNumber == null && <IconExternalLink size={12} className="shrink-0 text-ink-4" />}
          </span>
        </div>
      </Section>
      <Section label="Feedback">
        {feedbackPlace === 'ISSUE' && issueNumber != null && (
          <div className="rounded-lg ring-1 ring-line p-3 text-sm">
            <IssueFeedbackLink
              href={web.issue(repoName, issueNumber)}
              label={`${web.terms.Issue} #${issueNumber} comments`}
            />
          </div>
        )}
        {feedbackPlace === 'IN_APP' && (
          <span className="text-sm text-ink-1 whitespace-pre-wrap">
            {feedback?.text || 'No feedback yet'}
          </span>
        )}
      </Section>
    </>
  );
};

export default RegradeSubmissionSummary;
