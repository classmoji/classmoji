import { useEffect, useRef, useState } from 'react';
import type { FetcherWithComponents } from 'react-router';
import { Pill, type PillHue } from '@classmoji/ui-components';
import { BTN_PRIMARY_XS, BTN_XS } from '~/components/ui';

/** Shared pieces of the Ops → LTI screens. */

export const INPUT_CLASS =
  'w-full rounded-md border border-line bg-panel px-2 py-1 text-sm text-ink-0 focus:outline-none focus:border-line-strong';

/** An action's answer: its refusal or failure, in the rose set. */
export const ActionError = ({ error }: { error?: string | null }) =>
  error ? (
    <span role="alert" className="text-[11px] text-rose-ink">
      {error}
    </span>
  ) : null;

export type LtiState = 'awaiting_first_launch' | 'awaiting_approval' | 'approved' | 'off';

const STATE_PILL: Record<LtiState, { label: string; hue: PillHue }> = {
  awaiting_first_launch: { label: 'Awaiting first launch', hue: 'neutral' },
  awaiting_approval: { label: 'Awaiting approval', hue: 'amber' },
  approved: { label: 'Approved', hue: 'mint' },
  off: { label: 'Off', hue: 'rose' },
};

export const StatePill = ({ state }: { state: LtiState }) => (
  <Pill hue={STATE_PILL[state].hue}>{STATE_PILL[state].label}</Pill>
);

/**
 * A button that asks once more before it submits: the first click shows
 * "Confirm" and "Cancel" in its place, until the change comes back saved.
 * For changes that delete, end or vouch for something; never a native dialog.
 */
export const ConfirmSubmit = <T,>({
  fetcher,
  fields,
  label,
  confirmLabel,
  question,
}: {
  fetcher: FetcherWithComponents<T>;
  fields: Record<string, string>;
  label: string;
  confirmLabel: string;
  question: string;
}) => {
  const [asking, setAsking] = useState(false);
  const busy = fetcher.state !== 'idle';
  // Back to the plain button once a submission comes back without an error.
  const wasBusy = useRef(false);
  useEffect(() => {
    if (wasBusy.current && !busy) {
      const answer = fetcher.data as { error?: string } | undefined;
      if (!answer?.error) setAsking(false);
    }
    wasBusy.current = busy;
  }, [busy, fetcher.data]);
  if (!asking) {
    return (
      <button type="button" className={BTN_XS} disabled={busy} onClick={() => setAsking(true)}>
        {label}
      </button>
    );
  }
  return (
    <fetcher.Form method="post" className="flex flex-wrap items-center justify-end gap-2">
      {Object.entries(fields).map(([name, value]) => (
        <input key={name} type="hidden" name={name} value={value} />
      ))}
      <span className="text-[11px] text-ink-2">{question}</span>
      <button type="submit" className={BTN_PRIMARY_XS} disabled={busy}>
        {confirmLabel}
      </button>
      <button type="button" className={BTN_XS} disabled={busy} onClick={() => setAsking(false)}>
        Cancel
      </button>
    </fetcher.Form>
  );
};

/** A stored proof or bind launch, as label and value lines. */
export const LaunchDetails = ({
  title,
  fields,
}: {
  title: string;
  fields: readonly (readonly [string, string])[] | null;
}) => (
  <div className="min-w-0">
    <div className="text-[11px] uppercase tracking-wider text-ink-4 mb-1">{title}</div>
    {fields && fields.length > 0 ? (
      <dl className="grid grid-cols-[max-content_1fr] gap-x-3 gap-y-0.5 text-xs">
        {fields.map(([label, value]) => (
          <div key={label} className="contents">
            <dt className="text-ink-3">{label}</dt>
            <dd className="text-ink-1 break-all">{value}</dd>
          </div>
        ))}
      </dl>
    ) : (
      <div className="text-xs text-ink-3">None yet</div>
    )}
  </div>
);
