import { Popconfirm } from 'antd';
import type { ComponentType } from 'react';

interface RowActionButtonProps {
  icon: ComponentType<{ size?: number }>;
  label: string;
  onClick?: () => void;
  popconfirmProps?: Record<string, unknown>;
}

/** A custom row action to sit alongside TableActionButtons' View/Edit/Delete
 * (pass as its children), styled the same way: icon left of label, dark
 * gray turning to ink on hover. Delete is the only action with its own
 * (red) color — everything else, including this one, stays neutral. */
const RowActionButton = ({ icon: Icon, label, onClick, popconfirmProps }: RowActionButtonProps) => {
  const size = 17;

  const button = (
    // eslint-disable-next-line jsx-a11y/interactive-supports-focus -- matches TableActionButtons' row-action pattern
    <div
      onClick={onClick}
      role="button"
      aria-label={label}
      className="flex items-center gap-1 text-gray-600 hover:text-gray-800 dark:text-gray-300 dark:hover:text-gray-100 cursor-pointer"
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
