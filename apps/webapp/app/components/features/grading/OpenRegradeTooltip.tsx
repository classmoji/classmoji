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
const OpenRegradeTooltip = ({ testId, className = 'inline-block', children }: OpenRegradeTooltipProps) => (
  <Tooltip
    title={OPEN_REGRADE_GRADING_REFUSED_MESSAGE}
    color="#ff4d4f" // --danger (literal: antd's own color parser can't read a var() string)
    trigger={['hover', 'click']}
  >
    <span data-testid={testId} className={className}>
      {children}
    </span>
  </Tooltip>
);

export default OpenRegradeTooltip;
