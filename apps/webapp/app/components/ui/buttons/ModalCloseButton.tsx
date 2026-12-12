interface ModalCloseButtonProps {
  onClick: () => void;
  label?: string;
  disabled?: boolean;
}

/** The "Gmail-style" X in a custom modal's header (not an antd Modal, which
 * has its own built-in close icon). */
const ModalCloseButton = ({
  onClick,
  label = 'Close',
  disabled = false,
}: ModalCloseButtonProps) => (
  <button
    type="button"
    onClick={onClick}
    aria-label={label}
    disabled={disabled}
    className="p-1 rounded hover:bg-line text-ink-3 transition-colors disabled:opacity-40 disabled:cursor-not-allowed"
  >
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none">
      <path d="M4 4l8 8M12 4l-8 8" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
    </svg>
  </button>
);

export default ModalCloseButton;
