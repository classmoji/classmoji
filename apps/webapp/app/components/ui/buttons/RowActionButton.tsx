import { Popconfirm } from 'antd';
import type { ComponentType } from 'react';

interface RowActionButtonProps {
  icon: ComponentType<{ size?: number }>;
  label: string;
  onClick?: () => void;
  popconfirmProps?: Record<string, unknown>;
  /** 'positive' is for an action that completes/approves something (e.g.
   * "Resolve") — the same green used by RegradeRequestsTable's own resolve
   * links. Delete's red stays hardcoded on TableActionButtons; don't add
   * more colors than these two. */
  color?: 'default' | 'positive';
  /** For a call site that needs to find this exact action in a test. */
  testId?: string;
}

const COLOR_CLASSES: Record<NonNullable<RowActionButtonProps['color']>, string> = {
  default: 'text-gray-600 hover:text-gray-800 dark:text-gray-300 dark:hover:text-gray-100',
  positive: 'text-green-600 hover:text-green-700 dark:text-green-500 dark:hover:text-green-400',
};

/** A custom row action to sit alongside TableActionButtons' View/Edit/Delete
 * (pass as its children), styled the same way: icon left of label, dark
 * gray turning to ink on hover by default. Delete is the only action with
 * its own hardcoded (red) color on TableActionButtons; this one also
 * offers `color="positive"` for an action that completes/approves
 * something. */
const RowActionButton = ({
  icon: Icon,
  label,
  onClick,
  popconfirmProps,
  color = 'default',
  testId,
}: RowActionButtonProps) => {
  const size = 17;

  const button = (
    <div
      onClick={onClick}
      onKeyDown={e => {
        if (onClick && (e.key === 'Enter' || e.key === ' ')) {
          // Space would otherwise scroll the page.
          e.preventDefault();
          onClick();
        }
      }}
      role="button"
      tabIndex={0}
      aria-label={label}
      data-testid={testId}
      className={`flex items-center gap-1 cursor-pointer ${COLOR_CLASSES[color]}`}
    >
      <Icon size={size} />
      <span>{label}</span>
    </div>
  );

  if (popconfirmProps) {
    return (
      <Popconfirm {...popconfirmProps} title={popconfirmProps.title as string}>
        {button}
      </Popconfirm>
    );
  }

  return button;
};

export default RowActionButton;
