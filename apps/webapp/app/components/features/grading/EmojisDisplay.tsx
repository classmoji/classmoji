import { useState } from 'react';
import { Popover, Tooltip } from 'antd';
import { useRole } from '~/hooks';
import { OPEN_REGRADE_GRADING_REFUSED_MESSAGE } from '@classmoji/utils';

import Emoji from '../../ui/display/Emoji';
import EmojiGradeOptions, { type GraderRepositoryAssignment } from './EmojiGradeOptions';

interface Grade {
  id?: string;
  emoji: string;
  grader?: { name: string | null } | null;
}

interface EmojisDisplayProps {
  grades: Grade[] | undefined;
  /** Set false where a Grader column already names the grader, to avoid a redundant tooltip. */
  showGraderTooltip?: boolean;
  /** With emojiMappings, each badge becomes its own re-grade popover trigger
   * (one per badge, so the arrow lands on the badge clicked, not the row). */
  repositoryAssignment?: GraderRepositoryAssignment;
  /** The classroom's emoji → numeric-grade scale; also sorts badges highest-first. */
  emojiMappings?: Record<string, unknown>;
  /**
   * True while this submission's latest regrade request is still open
   * (`IN_REVIEW`): every badge's click-to-open re-grade popover is replaced
   * with a red, danger-styled tooltip explaining the grade can change only
   * through that regrade's own staged Approve/Deny — no popover opens.
   */
  regradeOpen?: boolean;
}

const EmojisDisplay = ({
  grades,
  showGraderTooltip = true,
  repositoryAssignment,
  emojiMappings,
  regradeOpen = false,
}: EmojisDisplayProps) => {
  const { role } = useRole();
  // Keyed by id, not position — sorting below can move a grade out from under an open popover.
  const [openKey, setOpenKey] = useState<string | null>(null);
  const canRegrade = Boolean(repositoryAssignment && emojiMappings);

  if (!grades || grades.length === 0) {
    return <div className="text-ink-3 text-sm italic">No grades yet</div>;
  }

  // Without a scale to sort by, keep the server's own order.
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
        if (regradeOpen) {
          return (
            <Tooltip
              key={key}
              title={OPEN_REGRADE_GRADING_REFUSED_MESSAGE}
              color="red"
              trigger={['hover', 'click']}
            >
              <span className="inline-block" data-testid="emoji-grade-open-regrade-tooltip">
                {badge}
              </span>
            </Tooltip>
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
