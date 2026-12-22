import { Dropdown, type DropdownProps } from 'antd';
import { useKeyboardOpenFocus } from '@classmoji/ui-components/menu-key';

/**
 * antd's Dropdown for an actions menu: opened from the keyboard, focus moves
 * into the menu so the arrow keys move through its items at once; opened with
 * the mouse, focus stays on the trigger and no item is drawn active. Each open
 * starts fresh: no item is remembered from the last one. Closed from inside the
 * menu (Escape, or an item chosen), focus returns to the trigger.
 */
export default function MenuDropdown({
  onOpenChange,
  ...props
}: Omit<DropdownProps, 'autoFocus' | 'destroyOnHidden' | 'destroyPopupOnHide'>) {
  const focus = useKeyboardOpenFocus();
  return (
    <Dropdown
      {...props}
      autoFocus={focus.autoFocus}
      destroyOnHidden={focus.destroyOnHidden}
      onOpenChange={(open, info) => {
        focus.onOpenChange(open);
        onOpenChange?.(open, info);
      }}
    />
  );
}
