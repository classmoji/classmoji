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
  /** Also what EmojisDisplay sorts badges by, highest first — every caller
   * already has this on hand, so it's always forwarded. */
  emojiMappings: Record<string, unknown>;
  /** See EmojisDisplay — off where a Grader column already names who graded it. */
  showGraderTooltip?: boolean;
  /** See EmojisDisplay — given, each badge becomes its own re-grade trigger.
   * Omitted everywhere this is purely a read-only display of past grades. */
  repositoryAssignment?: GraderRepositoryAssignment;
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
}: GradeBadgesProps) => (
  <EmojisDisplay
    grades={grades ?? []}
    showGraderTooltip={showGraderTooltip}
    repositoryAssignment={repositoryAssignment}
    emojiMappings={emojiMappings}
  />
);

export default GradeBadges;
