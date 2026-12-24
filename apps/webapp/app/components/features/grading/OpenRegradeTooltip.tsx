import { Tooltip } from 'antd';
import { OPEN_REGRADE_GRADING_REFUSED_MESSAGE } from '@classmoji/utils';

interface OpenRegradeTooltipProps {
  /** The wrapper span's own test id: each caller's surface names its own. */
  testId: string;
  className?: string;
  children: React.ReactNode;
}

/**
 * The red, danger-styled tooltip every grade picker shows in place of its
 * popover while a submission's latest regrade request is open: the grade
 * can change only through that regrade's own staged Approve/Deny. Shared by
 * `EmojiGrader` (the hover picker), `EmojisDisplay` (a submission's own
 * badges) and `SubmissionGradeSection` (the gradebook panel and the regrade
 * drawer), so the message, color and trigger can't drift between them.
 */
const OpenRegradeTooltip = ({
  testId,
  className = 'inline-block',
  children,
}: OpenRegradeTooltipProps) => (
  <Tooltip
    title={OPEN_REGRADE_GRADING_REFUSED_MESSAGE}
    color="#ff4d4f" // --danger (literal: antd's own color parser can't read a var() string)
    // antd's Tooltip picks its own text color for a custom (non-preset)
    // `color` by a luminance formula, not by "danger means light text":
    // #ff4d4f lands just past its 0.5 threshold, so it chooses black.
    // Forced white here (an inline style, so it wins over that formula's
    // CSS variable regardless of its value).
    styles={{ container: { color: '#fff' } }}
    trigger={['hover', 'click']}
  >
    <span data-testid={testId} className={className}>
      {children}
    </span>
  </Tooltip>
);

export default OpenRegradeTooltip;
