import { IconAlertTriangle, IconCircleCheck, IconInfoCircle } from '@tabler/icons-react';
import type { ReactNode } from 'react';

export type CalloutTone = 'ok' | 'warn' | 'danger' | 'neutral';

// A shade darker than the usual -50 tint: these callouts sit on the
// analytics panel's own light gray fill, not a white card, so -50 would
// barely read against it. "ok" splits the difference with a partial-opacity
// fill instead of a flat -100, a touch lighter than the others.
const TONE_CLASSES: Record<CalloutTone, string> = {
  ok: 'bg-emerald-100/60 text-emerald-900 dark:bg-emerald-900/25 dark:text-emerald-200',
  warn: 'bg-amber-100 text-amber-900 dark:bg-amber-900/30 dark:text-amber-200',
  danger: 'bg-red-100 text-red-900 dark:bg-red-900/30 dark:text-red-200',
  neutral: 'bg-gray-200 text-gray-800 dark:bg-gray-700/50 dark:text-gray-200',
};

const TONE_ICON: Record<CalloutTone, typeof IconAlertTriangle> = {
  ok: IconCircleCheck,
  warn: IconAlertTriangle,
  danger: IconAlertTriangle,
  neutral: IconInfoCircle,
};

export interface CalloutProps {
  tone: CalloutTone;
  children: ReactNode;
  testId?: string;
}

/** One callout-style line — icon + text, tinted by tone — used for
 * heuristics and flagged anomalies beneath the GitHub stats table. */
const Callout = ({ tone, children, testId }: CalloutProps) => {
  const Icon = TONE_ICON[tone];
  return (
    <div
      className={`flex items-center gap-2 rounded-md px-3 py-1.5 text-sm ${TONE_CLASSES[tone]}`}
      data-testid={testId}
      data-tone={tone}
    >
      <Icon size={15} className="shrink-0" />
      <span>{children}</span>
    </div>
  );
};

export default Callout;
