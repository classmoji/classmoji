import { Popconfirm } from 'antd';
import { IconEye, IconPencil, IconTrash, IconRobot } from '@tabler/icons-react';

interface TableActionButtonsProps {
  onView?: () => void;
  onEdit?: () => void;
  onDelete?: () => void;
  onAutograde?: () => void;
  children?: React.ReactNode;
  deleteConfirmTitle?: string;
  deleteConfirmDescription?: string;
  /** The action word ("Delete" or "Remove"), per the person/entity rule: a
   * person being removed from something, or an entity detached without
   * being destroyed, is "Remove"; a destroyed entity is "Delete". */
  deleteLabel?: string;
  hideViewText?: boolean;
  hideDeleteText?: boolean;
  skipDeleteConfirm?: boolean;
}

const TableActionButtons = ({
  onView,
  onEdit,
  onDelete,
  onAutograde,
  children,
  deleteConfirmTitle = 'Delete',
  deleteConfirmDescription = 'Are you sure you want to delete this?',
  deleteLabel = 'Delete',
  hideViewText = false,
  hideDeleteText = false,
  skipDeleteConfirm = false,
}: TableActionButtonsProps) => {
  const size = 17;

  return (
    <div className="flex gap-4 items-center whitespace-nowrap">
      {onView && (
        // eslint-disable-next-line jsx-a11y/interactive-supports-focus -- pre-existing, kept as found when lint moved to oxlint
        <div
          onClick={onView}
          role="button"
          aria-label="View"
          data-testid="table-action-view"
          className="flex items-center gap-1 text-gray-600 hover:text-gray-800 dark:text-gray-300 dark:hover:text-gray-100 cursor-pointer"
        >
          <IconEye size={size} />
          {!hideViewText && <span>View</span>}
        </div>
      )}

      {onEdit && (
        // eslint-disable-next-line jsx-a11y/interactive-supports-focus -- pre-existing, kept as found when lint moved to oxlint
        <div
          onClick={onEdit}
          role="button"
          aria-label="Edit"
          data-testid="table-action-edit"
          className="flex items-center gap-1 text-gray-600 hover:text-gray-800 dark:text-gray-300 dark:hover:text-gray-100 cursor-pointer"
        >
          <IconPencil size={size} />
          <span>Edit</span>
        </div>
      )}

      {onAutograde && (
        // eslint-disable-next-line jsx-a11y/interactive-supports-focus -- pre-existing, kept as found when lint moved to oxlint
        <div
          onClick={onAutograde}
          role="button"
          aria-label="Autograde"
          data-testid="table-action-autograde"
          className="flex items-center gap-1 text-gray-600 hover:text-gray-800 dark:text-gray-300 dark:hover:text-gray-100 cursor-pointer"
        >
          <IconRobot size={size} />
          <span>Autograde</span>
        </div>
      )}

      {children}

      {onDelete &&
        (skipDeleteConfirm ? (
          // eslint-disable-next-line jsx-a11y/interactive-supports-focus -- pre-existing, kept as found when lint moved to oxlint
          <div
            onClick={onDelete}
            role="button"
            aria-label={deleteLabel}
            data-testid="table-action-delete"
            className="flex items-center gap-1 text-red-600 hover:text-red-700 dark:text-red-400 dark:hover:text-red-300 cursor-pointer delete-react-intro"
          >
            <IconTrash size={size} />
            {!hideDeleteText && <span>{deleteLabel}</span>}
          </div>
        ) : (
          <Popconfirm
            title={deleteConfirmTitle}
            description={deleteConfirmDescription}
            onConfirm={e => {
              e!.stopPropagation();
              onDelete();
            }}
            onCancel={() => {}}
            // Narrower than antd's own fit-to-content width (which stretches
            // to fit the description on one line, 500px+ for a sentence like
            // this one): wrap instead. Buttons are our own small variant
            // (.btn/.btn-sm/.btn-danger), not antd's `size="small"` — which
            // is visually cramped (0 vertical padding, 24px tall).
            styles={{ root: { maxWidth: 300 } }}
            // `danger` keeps antd's own classes on its dangerous (red)
            // variant instead of its primary (green, this app's accent) one
            // — otherwise antd's own :hover background (not ours) wins.
            okButtonProps={{ danger: true, className: 'btn btn-sm btn-danger' }}
            cancelButtonProps={{ className: 'btn btn-sm' }}
            okText={deleteLabel}
            cancelText="Cancel"
          >
            <div
              role="button"
              aria-label={deleteLabel}
              data-testid="table-action-delete"
              className="flex items-center gap-1 text-red-600 hover:text-red-700 dark:text-red-400 dark:hover:text-red-300 cursor-pointer delete-react-intro"
            >
              <IconTrash size={size} />
              {!hideDeleteText && <span>{deleteLabel}</span>}
            </div>
          </Popconfirm>
        ))}
    </div>
  );
};

export default TableActionButtons;
