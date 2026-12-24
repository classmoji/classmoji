import type { ModalFuncProps } from 'antd';

/**
 * For a `modal.confirm` that deletes or removes something: its OK button is
 * drawn as danger, and Cancel is the button it focuses, so an Enter that
 * reaches the confirm (one more press, or a key held down) cancels.
 */
export const DESTRUCTIVE_CONFIRM = {
  okButtonProps: { danger: true },
  focusable: { autoFocusButton: 'cancel' },
} satisfies ModalFuncProps;

/** Cancel focused, for a consequential confirm whose OK is not drawn as danger. */
export const CANCEL_FOCUSED = {
  focusable: { autoFocusButton: 'cancel' },
} satisfies ModalFuncProps;
