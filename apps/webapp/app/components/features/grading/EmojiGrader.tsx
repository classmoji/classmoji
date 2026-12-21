import { useState } from 'react';
import { Popover, Tooltip } from 'antd';
import { IconGhost } from '@tabler/icons-react';
import { OPEN_REGRADE_GRADING_REFUSED_MESSAGE } from '@classmoji/utils';

import EmojiGradeOptions, { type GraderRepositoryAssignment } from './EmojiGradeOptions';

interface EmojiGraderProps {
  repositoryAssignment: GraderRepositoryAssignment;
  emojiMappings: Record<string, unknown>;
  /** Custom trigger for the popover; omit for the default ungraded icon. */
  children?: React.ReactNode;
  /**
   * True while this submission's latest regrade request is still open
   * (`IN_REVIEW`): the popover is replaced with a red, danger-styled tooltip
   * explaining the grade can change only through that regrade's own staged
   * Approve/Deny — matching `EmojisDisplay`'s and
   * `SubmissionGradeSection`'s own gate for an already-graded submission.
   */
  disabled?: boolean;
}

/** Click-triggered, not hover, so it doesn't fight a custom trigger's own
 * hover tooltip. Callers with more than one badge should use
 * `EmojisDisplay`'s own per-badge popovers instead. */
const EmojiGrader = ({
  repositoryAssignment,
  emojiMappings,
  children,
  disabled = false,
}: EmojiGraderProps) => {
  const [show, setShow] = useState(false);
  // Controlled so it can be forced shut once the popover opens — otherwise
  // the mouse is still over the trigger (it was just clicked) and the "Grade"
  // tooltip lingers alongside the open popover.
  const [tooltipOpen, setTooltipOpen] = useState(false);

  const icon = children ?? (
    <button
      type="button"
      aria-label="Grade"
      disabled={disabled}
      className="flex items-center cursor-pointer text-ink-ghost hover:text-ink-ghost-hover disabled:cursor-not-allowed disabled:opacity-50 disabled:hover:text-ink-ghost"
    >
      <IconGhost size={24} stroke={1.75} />
    </button>
  );

  if (disabled) {
    return (
      <Tooltip
        title={OPEN_REGRADE_GRADING_REFUSED_MESSAGE}
        color="#ff4d4f" // --danger (literal: antd's own color parser can't read a var() string)
        trigger={['hover', 'click']}
      >
        <span
          data-testid="emoji-grade-open-regrade-tooltip"
          className={children ? 'inline-block cursor-not-allowed opacity-50' : 'inline-block'}
        >
          {icon}
        </span>
      </Tooltip>
    );
  }

  const trigger = children ? (
    <span data-testid="emoji-grade-trigger" className="cursor-pointer inline-block">
      {children}
    </span>
  ) : (
    <span data-testid="emoji-grade-trigger" className="inline-block">
      <Tooltip title="Grade" open={show ? false : tooltipOpen} onOpenChange={setTooltipOpen}>
        {icon}
      </Tooltip>
    </span>
  );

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
      {trigger}
    </Popover>
  );
};

export default EmojiGrader;
