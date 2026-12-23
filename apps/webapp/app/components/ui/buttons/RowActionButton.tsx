import { Popconfirm } from 'antd';
import type { ComponentType } from 'react';
import { ROW_ACTION_COLOR_CLASSES, type RowActionColor } from './rowActionColors';

interface RowActionButtonProps {
  icon: ComponentType<{ size?: number }>;
  label: string;
  /** For a screen reader, when the label alone does not say which row it acts on. */
  ariaLabel?: string;
  onClick?: () => void;
  popconfirmProps?: Record<string, unknown>;
  /** 'positive' is for an action that completes/approves something (e.g.
   * "Resolve") — the same green used by RegradeRequestsTable's own resolve
   * links. 'danger' is for a delete/remove-like action that can't go
   * through TableActionButtons' own `onDelete` slot (it needs its own
   * trigger logic, e.g. a custom confirmation dialog) — same look as
   * TableActionButtons' Delete: plain red text, darkening on hover. */
  color?: RowActionColor;
  /** For a call site that needs to find this exact action in a test. */
  testId?: string;
  /** Blocks real activation (click and keyboard), not just pointer
   * hit-testing — see TableActionButtons' own `disabled` for why a
   * `pointer-events-none` wrapper alone isn't enough for a focusable control. */
  disabled?: boolean;
}

/** A custom row action to sit alongside TableActionButtons' View/Edit/Delete
 * (pass as its children), styled the same way: icon left of label, dark
 * gray turning to ink on hover by default. Delete is the only action with
 * its own hardcoded (red) color on TableActionButtons; this one also
 * offers `color="positive"` for an action that completes/approves
 * something. */
const RowActionButton = ({
  icon: Icon,
  label,
  ariaLabel = label,
  onClick,
  popconfirmProps,
  color = 'default',
  testId,
  disabled = false,
}: RowActionButtonProps) => {
  const size = 17;

  const button = (
    <div
      onClick={disabled ? undefined : onClick}
      onKeyDown={e => {
        if (!disabled && (e.key === 'Enter' || e.key === ' ')) {
          // Space would otherwise scroll the page.
          e.preventDefault();
          // A real DOM click, not a direct onClick() call: when this sits
          // inside a Popconfirm (below), antd clones its own onClick onto
          // this element to open the confirm, which a caller passing only
          // popconfirmProps (no onClick of its own) never sees in props —
          // only a real click reaches it.
          e.currentTarget.click();
        }
      }}
      role="button"
      tabIndex={disabled ? -1 : 0}
      aria-label={ariaLabel}
      aria-disabled={disabled}
      data-testid={testId}
      className={`flex items-center gap-1 ${disabled ? 'cursor-default opacity-50' : 'cursor-pointer'} ${ROW_ACTION_COLOR_CLASSES[color]}`}
    >
      <Icon size={size} />
      <span>{label}</span>
    </div>
  );

  if (popconfirmProps && !disabled) {
    // Same width cap and shared small-button classes as TableActionButtons'
    // own delete Popconfirm, merged under whatever the caller passes (a
    // caller's own styles/okButtonProps/cancelButtonProps win on conflict).
    // okButtonProps's className defaults to primary unless this action's own
    // color is danger (or the caller's own okButtonProps already flags it) —
    // tied to `color` so a destructive color="danger" action can't end up
    // with a green confirm button just because its caller forgot to also
    // set okButtonProps.danger.
    const callerOkButtonProps = popconfirmProps.okButtonProps as
      | Record<string, unknown>
      | undefined;
    const callerCancelButtonProps = popconfirmProps.cancelButtonProps as
      | Record<string, unknown>
      | undefined;
    const danger = color === 'danger' || Boolean(callerOkButtonProps?.danger);
    return (
      <Popconfirm
        styles={{ root: { maxWidth: 300 } }}
        {...popconfirmProps}
        title={popconfirmProps.title as string}
        okButtonProps={{
          className: danger ? 'btn btn-sm btn-danger' : 'btn btn-sm btn-primary',
          ...callerOkButtonProps,
        }}
        cancelButtonProps={{ className: 'btn btn-sm', ...callerCancelButtonProps }}
      >
        {button}
      </Popconfirm>
    );
  }

  return button;
};

export default RowActionButton;
