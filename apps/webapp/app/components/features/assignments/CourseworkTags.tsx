import { forwardRef, type ComponentPropsWithoutRef } from 'react';
import { IconCheck } from '@tabler/icons-react';
import { Pill } from '@classmoji/ui-components';
import type { ChipHue } from '@classmoji/ui-components';
import type { CourseworkStatus, CourseworkType } from '@classmoji/services';

/**
 * The type tag and status pill a student's coursework rows share, on the
 * Assignments page and the dashboard's Up next card. Colours come from the
 * design tokens, which carry their own dark-mode values.
 */

// REPO (Assignment) = Amber, QUIZ = Mint, FORM = Orchid (shared with Slides,
// Teacher role, and the Pro/Maintainer marker — see the chip color system).
const TYPE_TAG_STYLE: Record<CourseworkType, string> = {
  REPO: 'bg-amber-bg text-amber-ink border-amber-bord',
  QUIZ: 'bg-mint-bg text-mint-ink border-mint-bord',
  FORM: 'bg-orchid-bg text-orchid-ink border-orchid-bord',
};

export const CourseworkTypeTag = ({ type }: { type: CourseworkType }) => (
  <span
    className={`inline-flex justify-center min-w-[3.25rem] px-1.5 py-0.5 rounded-md border text-[11px] font-bold tracking-[0.06em] ${TYPE_TAG_STYLE[type]}`}
  >
    {type}
  </span>
);

export const COURSEWORK_STATUS_LABEL: Record<CourseworkStatus, string> = {
  // The Assignments page shows a scheduled row's opening time in its place.
  SCHEDULED: 'Scheduled',
  PREPARING: 'Being set up',
  NOT_SUBMITTED: 'Not submitted',
  SUBMITTED: 'Submitted',
  NOT_STARTED: 'Not started',
  IN_PROGRESS: 'In progress',
  CLOSED: 'Closed',
  DRAFT: 'Draft',
  PUBLISHED: 'Open',
};

// Shared Pill hue classes (the real `.pill`/`.pill-<hue>` in components.css —
// see packages/ui-components/DESIGN.md) — exported so other files with their
// own duplicated status pill (studentTree.tsx) read the same constants
// instead of their own literal hex.
export const MINT_PILL_CLASSES = 'pill-mint';
export const HONEY_PILL_CLASSES = 'pill-honey';

// Submitted=Mint, Not submitted/Not started/Draft=Honey, In review=Indigo,
// Preparing/Scheduled=Indigo, inactive (Closed)=Neutral. Published ("Open")
// is Mint too — it means the same active/positive thing as Submitted, not
// an informational/scheduled state.
//
// Kept as its own hue map (not reusing MINT_PILL_CLASSES/HONEY_PILL_CLASSES,
// which stay raw class strings for studentTree.tsx's own duplicated pill) so
// this file's own Pill can take a `hue` prop instead of a className.
const STATUS_PILL_HUE: Record<CourseworkStatus, ChipHue> = {
  SCHEDULED: 'indigo',
  PREPARING: 'indigo',
  NOT_SUBMITTED: 'honey',
  NOT_STARTED: 'honey',
  IN_PROGRESS: 'indigo',
  SUBMITTED: 'mint',
  CLOSED: 'neutral',
  DRAFT: 'honey',
  PUBLISHED: 'mint',
};

interface CourseworkStatusPillProps extends Omit<ComponentPropsWithoutRef<typeof Pill>, 'hue'> {
  status: CourseworkStatus;
  /** Shown in place of the status's own label (a scheduled row's "Opens Tue 2:00 PM"). */
  label?: string;
}

/** Passes its ref and the rest of its props to the Pill, so a Tooltip around it opens. */
export const CourseworkStatusPill = forwardRef<HTMLSpanElement, CourseworkStatusPillProps>(
  function CourseworkStatusPill({ status, label, style, ...rest }, ref) {
    return (
      // Always capsule: every value here is a per-student coursework status
      // (Submitted/Not submitted/In progress/…), never the entity's own
      // published/open/closed/draft lifecycle — see the pill-shape rule in
      // packages/ui-components/DESIGN.md. Shape follows that category alone,
      // not whether a sibling pill (Late, Missing) happens to be shown too.
      //
      // `.pill`'s lowercase styling is meant for the fixed status words
      // (COURSEWORK_STATUS_LABEL), not a caller's own pre-formatted `label` —
      // opensPillLabel()'s weekday/month/AM-PM casing matches every other date
      // display in the app, and forcing it through CSS lowercase broke that.
      <Pill
        ref={ref}
        hue={STATUS_PILL_HUE[status]}
        style={label ? { ...style, textTransform: 'none' } : style}
        {...rest}
      >
        {status === 'SUBMITTED' && <IconCheck size={12} stroke={3} />}
        {label ?? COURSEWORK_STATUS_LABEL[status]}
      </Pill>
    );
  }
);

/**
 * "Opens Tue, Nov 10, 2:00 PM": when a scheduled assignment opens, in the
 * reader's own time zone. Normal sentence case — for plain text (a heading,
 * an inline note). Use `opensPillLabel` instead inside a `.pill`.
 */
export const opensLabel = (opensAt: string | Date | null | undefined, now = new Date()) => {
  if (!opensAt) return 'Scheduled';
  const date = new Date(opensAt);
  const sameYear = date.getFullYear() === now.getFullYear();
  return `Opens ${date.toLocaleString(undefined, {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    ...(sameYear ? {} : { year: 'numeric' }),
    hour: 'numeric',
    minute: '2-digit',
  })}`;
};

/**
 * `opensLabel`, lowercased to match a Pill's sentence-case convention — for
 * the two real call sites that pass it as `CourseworkStatusPill`'s `label`
 * (which overrides the Pill's own lowercase CSS to keep the date/time's own
 * casing, so the leading word needs to already be lowercase in the string).
 */
export const opensPillLabel = (opensAt: string | Date | null | undefined, now = new Date()) => {
  const label = opensLabel(opensAt, now);
  return label.charAt(0).toLowerCase() + label.slice(1);
};
