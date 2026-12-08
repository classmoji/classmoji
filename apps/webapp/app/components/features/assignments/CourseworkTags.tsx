import { IconCheck } from '@tabler/icons-react';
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

// Shared Pill tones (borderless, read from the chip color system's tokens —
// see packages/ui-components/DESIGN.md) — exported so other files with their
// own duplicated status pill (studentTree.tsx) read the same constants
// instead of their own literal hex.
export const MINT_PILL_CLASSES = 'bg-[var(--mint-bg)] text-[var(--mint-ink)]';
export const HONEY_PILL_CLASSES = 'bg-[var(--honey-bg)] text-[var(--honey-ink)]';

// Submitted=Mint, Not submitted/Not started/Draft=Honey, In review=Indigo,
// Preparing/Scheduled=Indigo, inactive (Closed)=Neutral.
const STATUS_PILL_STYLE: Record<CourseworkStatus, string> = {
  SCHEDULED: 'bg-[var(--indigo-bg)] text-[var(--indigo-ink)]',
  PREPARING: 'bg-[var(--indigo-bg)] text-[var(--indigo-ink)]',
  NOT_SUBMITTED: HONEY_PILL_CLASSES,
  NOT_STARTED: HONEY_PILL_CLASSES,
  IN_PROGRESS: 'bg-[var(--indigo-bg)] text-[var(--indigo-ink)]',
  SUBMITTED: MINT_PILL_CLASSES,
  CLOSED: 'bg-[var(--chip-neutral-bg)] text-[var(--chip-neutral-ink)]',
  DRAFT: HONEY_PILL_CLASSES,
  PUBLISHED: 'bg-[var(--indigo-bg)] text-[var(--indigo-ink)]',
};

export const CourseworkStatusPill = ({
  status,
  label,
}: {
  status: CourseworkStatus;
  /** Shown in place of the status's own label (a scheduled row's "Opens Tue 2:00 PM"). */
  label?: string;
}) => (
  <span
    className={`inline-flex items-center gap-1 text-xs font-semibold px-2 py-0.5 rounded-full whitespace-nowrap ${STATUS_PILL_STYLE[status]}`}
  >
    {status === 'SUBMITTED' && <IconCheck size={12} stroke={3} />}
    {label ?? COURSEWORK_STATUS_LABEL[status]}
  </span>
);

/**
 * "Opens Tue, Nov 10, 2:00 PM": when a scheduled assignment opens, in the
 * reader's own time zone. The Assignments and Modules pages both use it.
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
