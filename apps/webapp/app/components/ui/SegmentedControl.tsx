/**
 * A pill-shaped segmented control: a row of buttons in a rounded track, one
 * picked out as active. This is the canonical implementation of the look
 * the assignments tabs, the assignment page's submission filter, and the
 * create-classroom provider switch each previously hand-rolled.
 *
 * Two looks share the same markup shape, picked with `variant`:
 *  - 'tabs' (default): a `role="tablist"`/`"tab"` filter over page content —
 *    small (h-7 px-2.5 text-xs), the active segment picked out with
 *    `ring-1 ring-line` and an ink-token count badge.
 *  - 'toggle': a plain switch between mutually exclusive choices, not a
 *    tablist over content (each button only `aria-pressed`, no `role` on
 *    the track) — larger (px-3 py-1.5 text-sm), the active segment picked
 *    out with `shadow-sm` and gray-token text, no count badge. This is the
 *    create-classroom Github/Gitlab switch's own look, kept rather than
 *    silently normalized onto the 'tabs' look.
 */

export interface SegmentedControlItem<K extends string = string> {
  key: K;
  label: React.ReactNode;
  /** A trailing count badge (tabular-nums). Only rendered for the 'tabs' variant. */
  count?: number;
  /** A test hook on this segment's own button (e.g. an E2E spec's own `getByTestId`). */
  dataTestId?: string;
}

export interface SegmentedControlProps<K extends string = string> {
  items: SegmentedControlItem<K>[];
  activeKey: K;
  onChange: (key: K) => void;
  variant?: 'tabs' | 'toggle';
  /** The tablist's accessible name. Required (and only used) for the 'tabs' variant. */
  ariaLabel?: string;
  /** Extra classes appended to the wrapper (spacing, width). */
  className?: string;
  /** An onboarding-tour hook on the wrapper (e.g. the assignments tabs'). */
  dataTour?: string;
}

const WRAPPER_BASE: Record<'tabs' | 'toggle', string> = {
  tabs: 'flex gap-1 p-1 rounded-lg bg-page-over',
  toggle: 'inline-flex gap-1 p-1 rounded-lg bg-page-over',
};

const SEGMENT_BASE: Record<'tabs' | 'toggle', string> = {
  tabs: 'h-7 px-2.5 rounded-md text-xs font-medium transition-colors inline-flex items-center gap-1.5',
  toggle:
    'flex items-center gap-1.5 rounded-md px-3 py-1.5 text-sm font-medium transition-colors cursor-pointer',
};

const SEGMENT_ACTIVE: Record<'tabs' | 'toggle', string> = {
  tabs: 'bg-white dark:bg-neutral-900 text-ink-1 ring-1 ring-line',
  toggle: 'bg-white dark:bg-neutral-800 text-ink-0 shadow-sm',
};

const SEGMENT_INACTIVE: Record<'tabs' | 'toggle', string> = {
  tabs: 'text-ink-2 hover:text-ink-1',
  toggle: 'text-ink-3 hover:text-ink-1',
};

const SegmentedControl = <K extends string = string>({
  items,
  activeKey,
  onChange,
  variant = 'tabs',
  ariaLabel,
  className,
  dataTour,
}: SegmentedControlProps<K>) => {
  const isTabs = variant === 'tabs';
  return (
    <div
      data-tour={dataTour}
      role={isTabs ? 'tablist' : undefined}
      aria-label={isTabs ? ariaLabel : undefined}
      className={`${WRAPPER_BASE[variant]}${className ? ` ${className}` : ''}`}
    >
      {items.map(item => {
        const isActive = item.key === activeKey;
        return (
          <button
            key={item.key}
            type="button"
            role={isTabs ? 'tab' : undefined}
            aria-selected={isTabs ? isActive : undefined}
            aria-pressed={isTabs ? undefined : isActive}
            data-testid={item.dataTestId}
            onClick={() => onChange(item.key)}
            className={`${SEGMENT_BASE[variant]} ${isActive ? SEGMENT_ACTIVE[variant] : SEGMENT_INACTIVE[variant]}`}
          >
            {item.label}
            {isTabs && item.count !== undefined && (
              <span className={`tabular-nums ${isActive ? 'text-ink-3' : 'text-ink-4'}`}>
                {item.count}
              </span>
            )}
          </button>
        );
      })}
    </div>
  );
};

export default SegmentedControl;
