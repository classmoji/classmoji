import dayjs from 'dayjs';
import { Link } from 'react-router';
import { IconExternalLink } from '@tabler/icons-react';
import { Pill, type PillHue } from '@classmoji/ui-components';

import { useGitWeb } from '~/hooks';
import RegradeBox from './RegradeBox';
import SubmissionGradeSection, { Section } from './SubmissionGradeSection';
import {
  IssueFeedbackLink,
  SubmissionFeedbackEditor,
  useSaveSubmissionFeedback,
} from '~/components/features/assignments/SubmissionFeedback';
import type { SubmissionPanelData } from '~/routes/admin.$class.grades.submissions.$submissionId/panel.server';

export type Dateish = Date | string | null | undefined;

export const when = (value: Dateish) => (value ? dayjs(value).format('MMM D, h:mm A') : null);
export const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

export { Section };

/**
 * Link colours: antd's global anchor colour (the accent green) outranks a
 * plain utility, and is low contrast on the dark panel, so the ink tokens are
 * forced. They switch with the theme.
 */
export const LINK = 'text-ink-1! hover:text-ink-0! hover:underline underline-offset-2';
export const QUIET_LINK = 'text-ink-2! hover:text-ink-0! hover:underline underline-offset-2';

export const ExternalLink = ({ href, children }: { href: string; children: React.ReactNode }) => (
  <a href={href} target="_blank" rel="noreferrer" className={`${LINK} truncate`}>
    {children}
  </a>
);

/**
 * `SubmissionPanelData`, with every date field widened to `Dateish`: fed
 * straight through when rendered from the gradebook's own loader (real
 * `Date`s, via React Router's single-fetch turbo-stream), and as ISO strings
 * when fetched directly as JSON from `/api/submission-panel` (plain `fetch`,
 * no turbo-stream) by the per-assignment page's and grading queue's drawers.
 */
export interface SubmissionDetailData {
  submission: Omit<SubmissionPanelData['submission'], 'closed_at' | 'grades'> & {
    closed_at: Dateish;
    grades: (Omit<SubmissionPanelData['submission']['grades'][number], 'created_at'> & {
      created_at: Date | string;
    })[];
  };
  who: SubmissionPanelData['who'];
  assignment: Omit<SubmissionPanelData['assignment'], 'student_deadline'> & {
    student_deadline: Dateish;
  };
  analytics:
    | (Omit<NonNullable<SubmissionPanelData['analytics']>, 'last_commit_at'> & {
        last_commit_at: Dateish;
      })
    | null;
  submitted_commit: SubmissionPanelData['submitted_commit'];
  autograding: SubmissionPanelData['autograding'];
  /** The latest regrade request, open or already resolved; read-only here either way. */
  regrade:
    | (Omit<NonNullable<SubmissionPanelData['regrade']>, 'created_at' | 'resolved_at'> & {
        created_at: Date | string;
        resolved_at: Date | string | null;
      })
    | null;
  feedback: SubmissionPanelData['feedback'];
}

export interface SubmissionDetailProps {
  data: SubmissionDetailData;
  /** Grading is gated the same way the gradebook gates it: not ANDed with View as. */
  canMutate: boolean;
  /** Feedback is written under its author's name, so its editor is read-only while viewing as someone, unlike grading. */
  viewingAs?: boolean;
  /** For the grade picker: the classroom's emoji-to-score mapping. */
  emojiMappings: Record<string, unknown>;
  /** Omitted where the viewer has no instructions page to show, or no such link at all. */
  instructionsHref?: string | null;
  /** Omitted on a surface with no submission-panel screen to send the viewer to (the grading queue's /assistant surface). */
  activityHref?: string | null;
}

/**
 * Everything the gradebook's submission panel shows for one submission —
 * assignment and status facts, the submission on its git host and its
 * feedback, autograding, the latest regrade request (open or resolved), and
 * the grade picker — shared so the per-assignment grading page and the
 * grading queue's "Regrade" / "Regraded" drawers show the same
 * information, not a thinner copy of it; they add the resolve controls
 * themselves (their own drawer's footer), since here a regrade is always
 * read-only. Feedback sits right under Submission, above the regrade box: it
 * is the grader's note on the work itself, not a reply to the regrade
 * request.
 */
const SubmissionDetail = ({
  data,
  canMutate,
  viewingAs = false,
  emojiMappings,
  instructionsHref,
  activityHref,
}: SubmissionDetailProps) => {
  const { submission, who, assignment, analytics, autograding, regrade, submitted_commit } = data;
  const web = useGitWeb();
  // Above the per-submission content, so a feedback save started on blur
  // still reports back once the drawer (or, in the gradebook, J/K) has moved
  // on to something else.
  const feedbackSaver = useSaveSubmissionFeedback();

  const graded = submission.grades.length > 0;
  const submitted = submission.status === 'CLOSED';
  const late = submission.is_late && !submission.is_late_override;
  const isPush = assignment.submission_mode === 'REPO';

  // Regrade requested shares Indigo with the quiz system's own
  // RegradeRequestedPill, and "Not submitted" is Honey everywhere it shows —
  // see RepositoryAssignmentStatus.tsx and CourseworkTags.tsx.
  const status: { hue: PillHue; text: string } =
    regrade?.status === 'IN_REVIEW'
      ? { hue: 'indigo', text: 'Regrade requested' }
      : graded
        ? { hue: 'mint', text: 'Graded' }
        : submitted
          ? { hue: late ? 'amber' : 'indigo', text: late ? 'Late · to grade' : 'To grade' }
          : { hue: 'honey', text: 'Not submitted' };

  // Late hours count to "now" until there is a submission, so they show only
  // once there is one.
  const lateLine = [
    submitted && late && submission.num_late_hours > 0
      ? `Late by ${plural(submission.num_late_hours, 'hour')}`
      : null,
    submission.is_late_override ? 'Late penalty waived' : null,
    submission.extension_hours > 0
      ? `${plural(submission.extension_hours, 'hour')} extension`
      : null,
  ].filter(Boolean);

  const repoUrl = web.repo(submission.repo_name);
  const issueNumber = submission.provider_issue_number;
  const commit = submitted_commit;

  const passed = autograding?.passed_tests ?? 0;
  const total = autograding?.total_tests ?? 0;
  const allPassed = total > 0 && passed === total;

  return (
    <div className="flex flex-col gap-5">
      <Section>
        <div className="flex flex-col gap-1">
          <span className="text-base font-semibold text-ink-0">{assignment.title}</span>
          <span className="text-xs text-ink-3">
            {assignment.module_title ? `${assignment.module_title} · ` : ''}
            {assignment.weight}%{assignment.is_extra_credit ? ' extra credit' : ''}
            {assignment.student_deadline ? ` · due ${when(assignment.student_deadline)}` : ''}
          </span>
        </div>
        <div className="flex flex-wrap items-center gap-2 text-xs text-ink-2">
          <Pill hue={status.hue} data-testid="submission-detail-status">
            {status.text}
          </Pill>
          {submitted && submission.closed_at && <span>Submitted {when(submission.closed_at)}</span>}
        </div>
        {lateLine.length > 0 && (
          <span className={`text-xs ${late ? 'text-amber-ink' : 'text-ink-3'}`}>
            {lateLine.join(' · ')}
          </span>
        )}
      </Section>

      <Section label="Submission">
        <div className="flex flex-col gap-1.5 rounded-lg ring-1 ring-line p-3 text-sm">
          <span className="inline-flex min-w-0 items-center gap-1">
            {!isPush && issueNumber != null ? (
              <ExternalLink href={web.issue(submission.repo_name, issueNumber)}>
                <span className="inline-flex items-center gap-1">
                  {submission.repo_name} · Issue #{issueNumber}
                  <IconExternalLink size={12} className="shrink-0 text-ink-4" />
                </span>
              </ExternalLink>
            ) : (
              <ExternalLink href={repoUrl}>{submission.repo_name}</ExternalLink>
            )}
            {(isPush || issueNumber == null) && (
              <IconExternalLink size={12} className="shrink-0 text-ink-4" />
            )}
          </span>
          {isPush && commit && (
            <span className="flex items-baseline gap-2 min-w-0 text-xs">
              <a
                href={web.commit(submission.repo_name, commit.sha)}
                target="_blank"
                rel="noreferrer"
                className={`font-mono shrink-0 ${LINK}`}
                data-testid="submission-detail-commit"
              >
                {commit.sha.slice(0, 7)}
              </a>
              {commit.message && (
                <span className="truncate text-ink-2">{commit.message.split('\n')[0]}</span>
              )}
            </span>
          )}
          {analytics && (
            <span className="text-xs text-ink-3">
              {plural(analytics.total_commits, 'commit')} · +{analytics.total_additions} −
              {analytics.total_deletions}
              {analytics.last_commit_at ? ` · last ${when(analytics.last_commit_at)}` : ''}
            </span>
          )}
          {who.kind === 'team' && analytics && analytics.contributors.length > 0 && (
            <span className="text-xs text-ink-3">
              {(() => {
                // Authors known by name or login; the rest (an address in
                // place of a login) summed as "others".
                const nameOf = (c: (typeof analytics.contributors)[number]) =>
                  who.members.find(m => m.id === c.user_id)?.name ?? c.login;
                const named = analytics.contributors.flatMap(c =>
                  nameOf(c) ? [`${nameOf(c)} ${c.commits}`] : []
                );
                const others = analytics.contributors
                  .filter(c => !nameOf(c))
                  .reduce((n, c) => n + c.commits, 0);
                return [...named, ...(others > 0 ? [`others ${others}`] : [])].join(' · ');
              })()}
            </span>
          )}
        </div>
        {(instructionsHref || activityHref) && (
          <div className="flex items-center gap-4 text-xs font-medium">
            {instructionsHref && (
              <Link to={instructionsHref} className={QUIET_LINK}>
                Instructions
              </Link>
            )}
            {activityHref && (
              <Link to={activityHref} className={QUIET_LINK}>
                All activity
              </Link>
            )}
          </div>
        )}
      </Section>

      {assignment.feedback_place === 'IN_APP' && data.feedback && (
        <Section label="Feedback">
          <SubmissionFeedbackEditor
            submissionId={submission.id}
            feedback={data.feedback}
            editable={canMutate && !viewingAs}
            saver={feedbackSaver}
          />
        </Section>
      )}
      {assignment.feedback_place === 'ISSUE' && issueNumber != null && (
        <Section label="Feedback">
          <div className="rounded-lg ring-1 ring-line p-3 text-sm">
            <IssueFeedbackLink
              href={web.issue(submission.repo_name, issueNumber)}
              label={`${web.terms.Issue} #${issueNumber} comments`}
            />
          </div>
        </Section>
      )}

      {autograding && (
        <Section label="Autograding">
          <div className="flex items-center gap-3" data-testid="submission-detail-autograding">
            <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-bar-track">
              <div
                className={`h-full rounded-full ${allPassed ? 'bg-mint-ink' : 'bg-rose-ink'}`}
                style={{ width: total > 0 ? `${(passed / total) * 100}%` : '0%' }}
              />
            </div>
            <span className="text-xs font-semibold tabular-nums text-ink-1">
              {total > 0 ? `${passed}/${total}` : autograding.conclusion}
            </span>
            {/* The commit the run tested. */}
            <span
              className="font-mono text-xs text-ink-3"
              data-testid="submission-detail-autograding-sha"
            >
              {autograding.commit_sha.slice(0, 7)}
            </span>
            {autograding.run_id && (
              <a
                href={web.actionsRun(submission.repo_name, autograding.run_id)}
                target="_blank"
                rel="noreferrer"
                className={`text-xs ${QUIET_LINK}`}
              >
                View run
              </a>
            )}
          </div>
        </Section>
      )}

      {/* Read-only here, open or resolved: a regrade is decided from the
          per-assignment page, the grading queue, or the Regrade/Resubmit
          Requests tab, not from the gradebook panel too. */}
      {regrade && <RegradeBox key={regrade.id} request={regrade} />}

      <SubmissionGradeSection
        submission={submission}
        assignmentId={assignment.id}
        canMutate={canMutate}
        emojiMappings={emojiMappings}
        previousGrade={regrade?.previous_grade}
        regradeOpen={regrade?.status === 'IN_REVIEW'}
      />
    </div>
  );
};

export default SubmissionDetail;
