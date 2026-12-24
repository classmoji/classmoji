import EmojisDisplay from './EmojisDisplay';
import type { GraderRepositoryAssignment } from './EmojiGradeOptions';

interface Grade {
  id?: string;
  emoji: string;
  grader_id?: string | null;
  grader?: { id?: string; name: string | null } | null;
}

interface GradeBadgesProps {
  grades: Grade[] | undefined;
  emojiMappings: Record<string, unknown>;
  /** See EmojisDisplay — off where a Grader column already names who graded it. */
  showGraderTooltip?: boolean;
  /** See EmojisDisplay — given, each badge becomes its own re-grade trigger. */
  repositoryAssignment?: GraderRepositoryAssignment;
  /** See EmojisDisplay — true while this submission's latest regrade request is still open. */
  regradeOpen?: boolean;
}

/**
 * The grades on a submission, as badges, beside the grader control. Every
 * grade shows, the signed-in grader's own included: both scales now grade
 * through the hover picker, so there is no score field repeating it.
 */
const GradeBadges = ({
  grades,
  emojiMappings,
  showGraderTooltip,
  repositoryAssignment,
  regradeOpen,
}: GradeBadgesProps) => (
  <EmojisDisplay
    grades={grades ?? []}
    showGraderTooltip={showGraderTooltip}
    repositoryAssignment={repositoryAssignment}
    emojiMappings={emojiMappings}
    regradeOpen={regradeOpen}
  />
);

export default GradeBadges;
