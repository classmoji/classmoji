import { useEffect, useState } from 'react';
import { animate, motion, useReducedMotion } from 'framer-motion';
import { EASE_OUT_QUINT } from '~/utils/motion';

const DEFAULT_DURATION = 1.9;

/** Counts a number up from 0 to `value` on mount; static when reduced motion is on. */
export const AnimatedNumber = ({
  value,
  suffix,
  duration = DEFAULT_DURATION,
}: {
  value: number;
  suffix?: string;
  duration?: number;
}) => {
  const reduced = useReducedMotion();
  const [display, setDisplay] = useState(reduced ? value : 0);

  useEffect(() => {
    if (reduced) {
      setDisplay(value);
      return;
    }
    const controls = animate(0, value, {
      duration,
      ease: EASE_OUT_QUINT,
      onUpdate: latest => setDisplay(Math.round(latest)),
    });
    return () => controls.stop();
  }, [value, reduced, duration]);

  return (
    <>
      {display}
      {suffix}
    </>
  );
};

interface StatItemProps {
  label: string;
  value: number;
  suffix?: string;
  subtitle?: string;
  valueColor?: string;
  accent?: React.ReactNode;
  statKey?: string;
  duration?: number;
  /** Extra content below the value/subtitle (e.g. a "See breakdown" trigger
   * and its popover) — optional, so plain dashboard usages are unaffected. */
  footer?: React.ReactNode;
}

/** The owner dashboard's own quarter-width stat tile. */
export const StatItem = ({
  label,
  value,
  suffix,
  subtitle,
  valueColor,
  accent,
  statKey,
  duration,
  footer,
}: StatItemProps) => (
  <div
    className="min-w-0 flex items-start justify-between gap-3 rounded-2xl bg-panel ring-1 ring-line px-4 sm:px-5 py-4"
    data-stat={statKey}
  >
    <div className="min-w-0">
      <div className="text-xs font-medium text-ink-3">{label}</div>
      <div
        className="mt-1 text-2xl sm:text-3xl font-semibold tracking-tight leading-tight"
        style={valueColor ? { color: valueColor } : undefined}
        data-testid={statKey ? `stat-value-${statKey}` : undefined}
      >
        <AnimatedNumber value={value} suffix={suffix} duration={duration} />
      </div>
      {subtitle && <div className="mt-0.5 text-xs text-ink-3 truncate">{subtitle}</div>}
      {footer}
    </div>
    {accent && <div className="shrink-0 self-center">{accent}</div>}
  </div>
);

/** The owner dashboard's own ring accent, unfilled track included. */
export const RingChart = ({
  pct,
  color,
  duration = DEFAULT_DURATION,
}: {
  pct: number;
  color: string;
  duration?: number;
}) => {
  const reduced = useReducedMotion();
  const size = 44;
  const stroke = 5;
  const r = (size - stroke) / 2;
  const c = 2 * Math.PI * r;
  const dash = (pct / 100) * c;
  return (
    <svg width={size} height={size} viewBox={`0 0 ${size} ${size}`} aria-hidden="true">
      <circle
        cx={size / 2}
        cy={size / 2}
        r={r}
        fill="none"
        stroke="#F1F0EC"
        strokeWidth={stroke}
        className="dark:stroke-gray-800"
      />
      <motion.circle
        cx={size / 2}
        cy={size / 2}
        r={r}
        fill="none"
        stroke={color}
        strokeWidth={stroke}
        strokeLinecap="round"
        strokeDasharray={c}
        initial={reduced ? false : { strokeDashoffset: c }}
        animate={{ strokeDashoffset: c - dash }}
        transition={reduced ? undefined : { duration, ease: EASE_OUT_QUINT }}
        transform={`rotate(-90 ${size / 2} ${size / 2})`}
      />
    </svg>
  );
};
