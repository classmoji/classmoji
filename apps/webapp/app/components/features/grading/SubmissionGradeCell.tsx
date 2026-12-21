import { applyLatePenalty, calculateNumericGrade, gradeToEmoji } from '@classmoji/utils';
import { CenteredCell } from '~/components/ui/display/CenteredCell';
import EmojiGrader from './EmojiGrader';
import GradeBadges from './GradeBadges';
import RegradeAdjustedGrade from './RegradeAdjustedGrade';
import RegradeRequestedButton from './RegradeRequestedButton';
import { CountedEmoji } from '~/components/features/quiz/QuizGradeEmoji';
import type { GraderRepositoryAssignment } from './EmojiGradeOptions';

interface SubmissionGradeCellGrade {
  emoji: string;
}

/** Only the fields this cell itself reads off a regrade request
 * (`RegradeSummary`'s own shape, widened or narrowed as a caller's own row
 * shapes it — the regrade/resubmit tab's row IS the request, so it builds
 * this straight off its own fields rather than a separately-fetched
 * `RegradeSummary`). */
interface SubmissionGradeCellRegrade {
  status: string;
  previous_grade: string[];
}

/** The submission fields this cell itself reads; a caller's own, wider row
 * shape satisfies this structurally. */
export interface SubmissionGradeCellSubmission {
  id: string;
  grades?: SubmissionGradeCellGrade[];
  num_late_hours?: number;
  is_late_override?: boolean;
  /** The submission's latest regrade request, open or already resolved, if any. */
  regrade?: SubmissionGradeCellRegrade | null;
}

export interface SubmissionGradeCellProps {
  submission: SubmissionGradeCellSubmission;
  /** What EmojiGrader/GradeBadges grade — usually the submission itself,
   * widened with `studentId`/`teamId`/`repository` as each caller's own loader
   * shapes it. Omit for a read-only caller (a viewer who can't resolve or
   * regrade): no click-to-grade affordance renders, mirroring
   * EmojisDisplay's own repositoryAssignment-presence check — an ungraded
   * submission shows plain badges ("No grades yet") instead of the grader
   * icon. */
  repositoryAssignment?: GraderRepositoryAssignment;
  /** The student or team's display name, for the regrade drawer's title. */
  name: string;
  /** Shown under the name when a table spans several assignments (the
   * grading queue); omitted where the page already names the assignment. */
  assignmentTitle?: string;
  emojiMappings: Record<string, unknown>;
  /** Points docked per hour late, for the counted-grade gap shown beside a late grade. */
  latePenaltyPointsPerHour: number;
  /**
   * The regrade drawer's own "Resolve regrade" / "Regrade resolved" caption
   * (`CenteredCell`'s `extra`). On by default. Off on the regrade/resubmit
   * tab's own repo rows: there, the row already IS that regrade request —
   * its Status column and its Actions column's own one-click Resolve cover
   * the same ground, so the caption would only repeat it and open a second,
   * fuller way to do the same thing.
   */
  showRegradeCaption?: boolean;
}

/**
 * One submission's Grade cell: the grade badges (or the ungraded grader
 * icon), a late penalty's counted emoji, an approved regrade's
 * before-arrow-after treatment, and — in the cell's caption
 * (`CenteredCell`'s `extra`) — the regrade drawer's own "Resolve regrade" /
 * "Regrade resolved" link, when this submission has a regrade request at
 * all. The one Grade cell every surface that lists repo submissions shows:
 * the per-assignment grading page (`SubmissionsTable`), the grading queue
 * (`RepositoryAssignmentsTable`) and the regrade/resubmit tab's repo rows
 * (`RegradeRequestsTable`, read-only rows included — they omit
 * `repositoryAssignment`) all render through this, so the three can't drift
 * out of appearance or logic with each other.
 */
const SubmissionGradeCell = ({
  submission,
  repositoryAssignment,
  name,
  assignmentTitle,
  emojiMappings,
  latePenaltyPointsPerHour,
  showRegradeCaption = true,
}: SubmissionGradeCellProps) => {
  const grades = submission.grades ?? [];
  const isGraded = grades.length > 0;
  const regradeOpen = submission.regrade?.status === 'IN_REVIEW';
  const hasLateHours = (submission.num_late_hours ?? 0) > 0;
  const isExcused = Boolean(submission.is_late_override);
  // Must match the condition the Late column's own shield button reads.
  const finalGrade =
    hasLateHours && !isExcused && isGraded
      ? applyLatePenalty(
          calculateNumericGrade(
            grades.map(g => g.emoji),
            emojiMappings as Record<string, number>
          ),
          {
            id: submission.id,
            num_late_hours: submission.num_late_hours,
            is_late_override: submission.is_late_override,
            assignment: { weight: 0 },
          },
          { late_penalty_points_per_hour: latePenaltyPointsPerHour }
        )
      : null;
  const countedEmoji =
    finalGrade !== null ? gradeToEmoji(finalGrade, emojiMappings as Record<string, number>) : null;

  const newGrade = (
    <>
      <GradeBadges
        grades={grades}
        emojiMappings={emojiMappings}
        showGraderTooltip={false}
        repositoryAssignment={repositoryAssignment}
        regradeOpen={regradeOpen}
      />
      {countedEmoji && <CountedEmoji emoji={countedEmoji} size={18} arrowSize={12} />}
    </>
  );

  const main = (
    <div className="flex items-center gap-1.5">
      {!isGraded ? (
        repositoryAssignment ? (
          <EmojiGrader
            repositoryAssignment={repositoryAssignment}
            emojiMappings={emojiMappings}
            disabled={regradeOpen}
          />
        ) : (
          <GradeBadges grades={grades} emojiMappings={emojiMappings} />
        )
      ) : submission.regrade?.status === 'APPROVED' ? (
        <RegradeAdjustedGrade
          previousGrade={submission.regrade.previous_grade}
          currentEmojis={grades.map(g => g.emoji)}
        >
          {newGrade}
        </RegradeAdjustedGrade>
      ) : (
        newGrade
      )}
    </div>
  );

  const extra = showRegradeCaption && submission.regrade && (
    <RegradeRequestedButton
      submissionId={submission.id}
      open={regradeOpen}
      name={name}
      assignmentTitle={assignmentTitle}
      emojiMappings={emojiMappings}
    />
  );

  return <CenteredCell main={main} extra={extra} />;
};

export default SubmissionGradeCell;
