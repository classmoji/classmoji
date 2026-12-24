import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { Link, useFetcher, type FetcherWithComponents } from 'react-router';
import type { LtiLaunchStop, PlatformInput } from '@classmoji/services/lti';
import { Pill, type PillHue } from '@classmoji/ui-components';
import { BTN_DANGER_XS, BTN_PRIMARY_XS, BTN_XS } from '~/components/ui';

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

/** A platform kind as the screens name it. */
export const KIND_LABEL: Record<PlatformInput['kind'], string> = {
  canvas: 'Canvas',
  coursera: 'Coursera',
};

/** A card's buttons: at most half its width, so a question wraps beside the details. */
export const CARD_ACTIONS = 'min-w-0 sm:max-w-[50%] sm:shrink-0';

export type LtiState = 'awaiting_first_launch' | 'awaiting_approval' | 'approved' | 'off';

/** Each waiting state says what it waits for, and who does it. */
const STATE_PILL: Record<LtiState, { label: string; hue: PillHue }> = {
  awaiting_first_launch: { label: 'Waiting for its first launch by the owner', hue: 'neutral' },
  awaiting_approval: { label: 'Waiting for you to approve', hue: 'amber' },
  approved: { label: 'Approved', hue: 'mint' },
  off: { label: 'Turned off', hue: 'rose' },
};

export const StatePill = ({ state }: { state: LtiState }) => (
  <Pill hue={STATE_PILL[state].hue}>{STATE_PILL[state].label}</Pill>
);

export const platformCardId = (id: string) => `platform-${id}`;
export const installCardId = (id: string) => `install-${id}`;
export const linkCardId = (id: string) => `link-${id}`;

/** What stops a row's launches from above it (`ltiLaunchStop`), linked to where that is changed. */
export const StopPill = ({
  stop,
  platform,
  installId = '',
}: {
  stop: LtiLaunchStop | null;
  platform: { id: string; name: string };
  installId?: string;
}) => {
  if (!stop) return null;
  const install = `/ops/lti/installs#${installCardId(installId)}`;
  const { to, label, hue } = (
    {
      platform_off: {
        to: `/ops/lti#${platformCardId(platform.id)}`,
        label: `${platform.name} is turned off`,
        hue: 'rose',
      },
      install_off: { to: install, label: 'Install turned off', hue: 'rose' },
      install_not_approved: {
        to: install,
        label: 'Its install waits for you to approve',
        hue: 'amber',
      },
    } satisfies Record<LtiLaunchStop, { to: string; label: string; hue: PillHue }>
  )[stop];
  return (
    <Link to={to} className="hover:underline">
      <Pill hue={hue}>{label}</Pill>
    </Link>
  );
};

/** The id of each LTI list, where focus goes when the card it was in is gone. */
export const LIST_ID = 'lti-list';

/** The look of a card or list that takes focus (`tabIndex={-1}`) after an action. */
export const FOCUS_HOME =
  'scroll-mt-4 focus:outline-none focus-visible:ring-2 focus-visible:ring-accent';

/**
 * Keeps keyboard focus near an action once its button goes: a finished action
 * may take the button, or its whole card, off the page, and focus would fall
 * to the top of it. `settle` puts it on the button while there is one, else
 * the card (`homeId`), else the list; only when nothing else has taken it.
 * Leaving the page's tree after an action settles too.
 */
function useReturnFocus(homeId: string | undefined) {
  const button = useRef<HTMLButtonElement>(null);
  const acted = useRef(false);
  const settle = useCallback(
    () =>
      requestAnimationFrame(() => {
        const at = document.activeElement;
        if (at && at !== document.body) return;
        const target =
          button.current ??
          (homeId ? document.getElementById(homeId) : null) ??
          document.getElementById(LIST_ID);
        target?.focus({ preventScroll: true });
      }),
    [homeId]
  );
  useEffect(
    () => () => {
      if (acted.current) settle();
    },
    [settle]
  );
  return { button, acted, settle };
}

type Fields = Record<string, string>;

const HiddenFields = ({ fields }: { fields: Fields }) => (
  <>
    {Object.entries(fields).map(([name, value]) => (
      <input key={name} type="hidden" name={name} value={value} />
    ))}
  </>
);

/** A button that submits at once: for a change that takes nothing away. */
export const SubmitButton = <T,>({
  fetcher,
  fields,
  label,
  disabled = false,
  homeId,
}: {
  fetcher: FetcherWithComponents<T>;
  fields: Fields;
  label: string;
  disabled?: boolean;
  /** The card this button is in (`useReturnFocus`). */
  homeId?: string;
}) => {
  const busy = fetcher.state !== 'idle';
  const { button, acted, settle } = useReturnFocus(homeId);
  useEffect(() => {
    if (!busy && acted.current) settle();
  }, [busy, acted, settle]);
  return (
    <fetcher.Form method="post" onSubmit={() => void (acted.current = true)}>
      <HiddenFields fields={fields} />
      <button ref={button} type="submit" className={BTN_PRIMARY_XS} disabled={busy || disabled}>
        {label}
      </button>
    </fetcher.Form>
  );
};

/**
 * A button that asks once more before it submits: the first click shows the
 * question with "Confirm" and "Cancel" in its place, until the change comes
 * back saved. For changes that delete, end or vouch for something; never a
 * native dialog. Focus goes to the question itself, so a held Enter presses
 * nothing and a screen reader reads it, and back to the button on Cancel,
 * which also takes away an earlier refusal.
 */
export const ConfirmSubmit = <T,>({
  fetcher,
  fields,
  label,
  confirmLabel,
  question,
  danger = false,
  disabled = false,
  homeId,
  align = 'end',
}: {
  fetcher: FetcherWithComponents<T>;
  fields: Fields;
  label: string;
  confirmLabel: string;
  question: string;
  /** The change deletes or turns something off. */
  danger?: boolean;
  disabled?: boolean;
  /** The card this button is in (`useReturnFocus`). */
  homeId?: string;
  align?: 'start' | 'end';
}) => {
  const [asking, setAsking] = useState(false);
  const busy = fetcher.state !== 'idle';
  const questionId = useId();
  const group = useRef<HTMLDivElement>(null);
  const { button, acted, settle } = useReturnFocus(homeId);
  // Back to the plain button once a submission comes back without an error.
  const wasBusy = useRef(false);
  useEffect(() => {
    if (wasBusy.current && !busy) {
      const answer = fetcher.data as { error?: string } | undefined;
      if (!answer?.error) setAsking(false);
    }
    wasBusy.current = busy;
  }, [busy, fetcher.data]);
  const wasAsking = useRef(false);
  useEffect(() => {
    if (asking && !wasAsking.current) group.current?.focus({ preventScroll: true });
    if (!asking && wasAsking.current) settle();
    wasAsking.current = asking;
  }, [asking, settle]);
  if (!asking) {
    return (
      <button
        ref={button}
        type="button"
        className={BTN_XS}
        disabled={busy || disabled}
        onClick={() => setAsking(true)}
      >
        {label}
      </button>
    );
  }
  return (
    <fetcher.Form method="post" onSubmit={() => void (acted.current = true)}>
      <HiddenFields fields={fields} />
      <div
        ref={group}
        role="group"
        aria-labelledby={questionId}
        tabIndex={-1}
        className={`flex flex-wrap items-center gap-2 rounded-md ${align === 'end' ? 'justify-end' : ''} ${FOCUS_HOME}`}
      >
        <span id={questionId} className="min-w-0 text-[11px] text-ink-2">
          {question}
        </span>
        <button type="submit" className={danger ? BTN_DANGER_XS : BTN_PRIMARY_XS} disabled={busy}>
          {confirmLabel}
        </button>
        <button
          type="button"
          className={BTN_XS}
          disabled={busy}
          onClick={() => {
            fetcher.reset();
            setAsking(false);
          }}
        >
          Cancel
        </button>
      </div>
    </fetcher.Form>
  );
};

/**
 * What turning a platform, an install or a course link off does, asked before
 * it is done. No number: sessions open and end while the page is read.
 */
export const TURN_OFF_QUESTION =
  'Its launches and scores stop, and learners who opened it from the LMS are signed out.';

/**
 * The one switch of a platform, an install and a course link: "Turn off" asks
 * first and says what ends; "Turn on" does not. The row's state is its pill.
 */
export const LaunchSwitch = ({
  fields,
  off,
  homeId,
}: {
  /** The row's own id field. */
  fields: Fields;
  off: boolean;
  homeId: string;
}) => {
  const fetcher = useFetcher<{ ok?: boolean; error?: string }>();
  return (
    <div className="flex flex-col items-end gap-1">
      {off ? (
        <SubmitButton
          key="on"
          fetcher={fetcher}
          fields={{ ...fields, intent: 'disable', disabled: 'false' }}
          label="Turn on"
          homeId={homeId}
        />
      ) : (
        <ConfirmSubmit
          key="off"
          fetcher={fetcher}
          fields={{ ...fields, intent: 'disable', disabled: 'true' }}
          label="Turn off"
          confirmLabel="Turn off"
          question={TURN_OFF_QUESTION}
          danger
          homeId={homeId}
        />
      )}
      <ActionError error={fetcher.data?.error} />
    </div>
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
            <dd className="text-ink-1 wrap-anywhere">{value}</dd>
          </div>
        ))}
      </dl>
    ) : (
      <div className="text-xs text-ink-3">None yet</div>
    )}
  </div>
);
