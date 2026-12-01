import { useState } from 'react';
import { Popover, Tooltip } from 'antd';
import { useRole } from '~/hooks';

import Emoji from '../../ui/display/Emoji';
import EmojiGradeOptions, { type GraderRepositoryAssignment } from './EmojiGradeOptions';

interface Grade {
  id?: string;
  emoji: string;
  grader?: { name: string | null } | null;
}

interface EmojisDisplayProps {
  grades: Grade[] | undefined;
  /** The grader-name hover tooltip — off where a Grader column already
   * shows who graded it, so hovering a badge doesn't raise a second,
   * redundant bubble. On by default for every other caller. */
  showGraderTooltip?: boolean;
  /**
   * Given together with emojiMappings, each badge becomes its own re-grade
   * trigger: a small popover of the full scale, anchored to that one badge —
   * antd centers a popover (and its arrow) on whatever element it's actually
   * attached to, so one popover per badge is what makes the arrow land on
   * the badge that was clicked instead of the middle of the whole row.
   * Omitted everywhere this is purely a read-only display of past grades.
   */
  repositoryAssignment?: GraderRepositoryAssignment;
  /** The classroom's emoji → numeric-grade scale: also what badges sort by
   * (highest first), so pass it even where repositoryAssignment is omitted. */
  emojiMappings?: Record<string, unknown>;
}

const EmojisDisplay = ({
  grades,
  showGraderTooltip = true,
  repositoryAssignment,
  emojiMappings,
}: EmojisDisplayProps) => {
  const { role } = useRole();
  // Keyed by the grade's own id (its emoji as a fallback), not its position —
  // sorting below can move a grade from under an already-open popover, and a
  // position-keyed open state would then anchor to whatever grade ended up
  // in that slot instead of following the one actually clicked.
  const [openKey, setOpenKey] = useState<string | null>(null);
  const canRegrade = Boolean(repositoryAssignment && emojiMappings);

  if (!grades || grades.length === 0) {
    return <div className="text-gray-400 text-sm italic">No grades yet</div>;
  }

  // Highest grade first (left), regardless of the order they were clicked
  // or returned in. Only possible once we know each emoji's numeric value;
  // without a scale to sort by, keep the server's own order.
  const sortedGrades = emojiMappings
    ? [...grades].sort(
        (a, b) => Number(emojiMappings[b.emoji] ?? 0) - Number(emojiMappings[a.emoji] ?? 0)
      )
    : grades;

  return (
    <div className="flex gap-1 flex-wrap items-center">
      {sortedGrades.map((grade: Grade, index: number) => {
        const key = grade.id ?? grade.emoji;
        const emoji = (
          <div className="p-0.5 transition-transform duration-200 hover:scale-110">
            <Emoji emoji={grade.emoji} fontSize={18} className="block" />
          </div>
        );
        const badge = (
          <div className="relative group">
            {showGraderTooltip ? (
              <Tooltip title={role !== 'STUDENT' && grade.grader?.name} placement="top">
                {emoji}
              </Tooltip>
            ) : (
              emoji
            )}
            {role !== 'STUDENT' && (
              <div className="absolute -bottom-1 -right-1 w-4 h-4 bg-blue-500 text-white text-xs rounded-full flex items-center justify-center opacity-0 group-hover:opacity-100 transition-opacity">
                {index + 1}
              </div>
            )}
          </div>
        );
        if (!canRegrade) {
          return (
            <div key={key} className="contents">
              {badge}
            </div>
          );
        }
        return (
          <Popover
            key={key}
            trigger="click"
            open={openKey === key}
            onOpenChange={open => setOpenKey(open ? key : null)}
            placement="top"
            styles={{ container: { padding: '10px 12px' } }}
            content={
              <EmojiGradeOptions
                repositoryAssignment={repositoryAssignment!}
                emojiMappings={emojiMappings!}
                testId="emoji-grade-popover"
                className="flex flex-wrap gap-2 max-w-[23rem]"
              />
            }
          >
            <span className="cursor-pointer inline-block">{badge}</span>
          </Popover>
        );
      })}
    </div>
  );
};

export default EmojisDisplay;
