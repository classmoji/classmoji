import { useState } from 'react';
import { Popover, Tooltip } from 'antd';
import { IconGhost } from '@tabler/icons-react';

import EmojiGradeOptions, { type GraderRepositoryAssignment } from './EmojiGradeOptions';

interface EmojiGraderProps {
  repositoryAssignment: GraderRepositoryAssignment;
  emojiMappings: Record<string, unknown>;
  /** Custom trigger for the popover; omit for the default ungraded icon. */
  children?: React.ReactNode;
}

/** Click-triggered, not hover, so it doesn't fight a custom trigger's own
 * hover tooltip. Callers with more than one badge should use
 * `EmojisDisplay`'s own per-badge popovers instead. */
const EmojiGrader = ({ repositoryAssignment, emojiMappings, children }: EmojiGraderProps) => {
  const [show, setShow] = useState(false);
  // Controlled so it can be forced shut once the popover opens — otherwise
  // the mouse is still over the trigger (it was just clicked) and the "Grade"
  // tooltip lingers alongside the open popover.
  const [tooltipOpen, setTooltipOpen] = useState(false);

  return (
    <Popover
      trigger="click"
      open={show}
      onOpenChange={setShow}
      placement="top"
      styles={{ container: { padding: '10px 12px' } }}
      content={
        <EmojiGradeOptions
          repositoryAssignment={repositoryAssignment}
          emojiMappings={emojiMappings}
          testId="emoji-grade-popover"
          className="flex flex-wrap gap-2 max-w-[23rem]"
        />
      }
    >
      {children ? (
        <span data-testid="emoji-grade-trigger" className="cursor-pointer inline-block">
          {children}
        </span>
      ) : (
        <span data-testid="emoji-grade-trigger" className="inline-block">
          <Tooltip title="Grade" open={show ? false : tooltipOpen} onOpenChange={setTooltipOpen}>
            <button
              type="button"
              aria-label="Grade"
              className="flex items-center cursor-pointer text-gray-300 dark:text-gray-600 hover:text-gray-400 dark:hover:text-gray-500"
            >
              <IconGhost size={24} stroke={1.75} />
            </button>
          </Tooltip>
        </span>
      )}
    </Popover>
  );
};

export default EmojiGrader;
