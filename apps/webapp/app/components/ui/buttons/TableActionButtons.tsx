import { Popconfirm } from 'antd';
import { IconEye, IconPencil, IconTrash, IconRobot } from '@tabler/icons-react';
import { ROW_ACTION_COLOR_CLASSES } from './rowActionColors';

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
        <button
          type="button"
          onClick={onView}
          aria-label="View"
          data-testid="table-action-view"
          className={`flex items-center gap-1 cursor-pointer ${ROW_ACTION_COLOR_CLASSES.default}`}
        >
          <IconEye size={size} />
          {!hideViewText && <span>View</span>}
        </button>
      )}

      {onEdit && (
        <button
          type="button"
          onClick={onEdit}
          aria-label="Edit"
          data-testid="table-action-edit"
          className={`flex items-center gap-1 cursor-pointer ${ROW_ACTION_COLOR_CLASSES.default}`}
        >
          <IconPencil size={size} />
          <span>Edit</span>
        </button>
      )}

      {onAutograde && (
        <button
          type="button"
          onClick={onAutograde}
          aria-label="Autograde"
          data-testid="table-action-autograde"
          className={`flex items-center gap-1 cursor-pointer ${ROW_ACTION_COLOR_CLASSES.default}`}
        >
          <IconRobot size={size} />
          <span>Autograde</span>
        </button>
      )}

      {children}

      {onDelete &&
        (skipDeleteConfirm ? (
          <button
            type="button"
            onClick={onDelete}
            aria-label={deleteLabel}
            data-testid="table-action-delete"
            className={`flex items-center gap-1 cursor-pointer delete-react-intro ${ROW_ACTION_COLOR_CLASSES.danger}`}
          >
            <IconTrash size={size} />
            {!hideDeleteText && <span>{deleteLabel}</span>}
          </button>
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
            <button
              type="button"
              aria-label={deleteLabel}
              data-testid="table-action-delete"
              className={`flex items-center gap-1 cursor-pointer delete-react-intro ${ROW_ACTION_COLOR_CLASSES.danger}`}
            >
              <IconTrash size={size} />
              {!hideDeleteText && <span>{deleteLabel}</span>}
            </button>
          </Popconfirm>
        ))}
    </div>
  );
};

export default TableActionButtons;
