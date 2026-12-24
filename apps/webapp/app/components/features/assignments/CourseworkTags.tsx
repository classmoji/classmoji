import { forwardRef, type ComponentPropsWithoutRef } from 'react';
import { IconCheck } from '@tabler/icons-react';
import { Pill } from '@classmoji/ui-components';
import type { PillHue } from '@classmoji/ui-components';
import type { CourseworkStatus, CourseworkType } from '@classmoji/services';

/**
 * The type tag and status pill a student's coursework rows share, on the
 * Assignments page and the dashboard's Up next card. Colours come from the
 * design tokens, which carry their own dark-mode values.
 */

// The hues match the assignments table's own type column.
const TYPE_PILL: Record<CourseworkType, { hue: PillHue; label: string }> = {
  REPO: { hue: 'amber', label: 'Repo' },
  QUIZ: { hue: 'mint', label: 'Quiz' },
  FORM: { hue: 'orchid', label: 'Form' },
  SUBMISSION: { hue: 'teal', label: 'File upload' },
};

export const CourseworkTypeTag = ({ type }: { type: CourseworkType }) => (
  <Pill hue={TYPE_PILL[type].hue} className="min-w-[3.25rem] justify-center">
    {TYPE_PILL[type].label}
  </Pill>
);

const COURSEWORK_STATUS_LABEL: Record<CourseworkStatus, string> = {
  // `courseworkStatus` names a scheduled row's opening time in its place.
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

// Submitted=Mint, Not submitted/Not started/Draft=Honey, In review=Indigo,
// Preparing/Scheduled=Indigo, inactive (Closed)=Neutral. Published ("Open")
// is Mint too — it means the same active/positive thing as Submitted, not
// an informational/scheduled state.
const STATUS_PILL_HUE: Record<CourseworkStatus, PillHue> = {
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

/** The fields of a coursework row its status pill reads. */
interface CourseworkStatusRow {
  status?: string | null;
  opensAt?: string | Date | null;
  /** Set while a self-formed group assignment waits for the student to join a team. */
  teamHref?: string | null;
}

/**
 * A coursework row's status and the word for it, on every screen that shows
 * the row; null when it has none (a PUBLIC form records nobody's answer).
 */
export const courseworkStatus = (
  row: CourseworkStatusRow
): { status: CourseworkStatus; label: string } | null => {
  if (!row.status || !Object.hasOwn(COURSEWORK_STATUS_LABEL, row.status)) return null;
  const status = row.status as CourseworkStatus;
  if (status === 'SCHEDULED') return { status, label: opensLabel(row.opensAt) };
  if (status === 'PREPARING' && row.teamHref) return { status, label: 'Needs a team' };
  return { status, label: COURSEWORK_STATUS_LABEL[status] };
};

/** Passes its ref and the rest of its props to the Pill, so a Tooltip around it opens. */
export const CourseworkStatusPill = forwardRef<HTMLSpanElement, CourseworkStatusPillProps>(
  function CourseworkStatusPill({ status, label, ...rest }, ref) {
    return (
      <Pill ref={ref} hue={STATUS_PILL_HUE[status]} {...rest}>
        {status === 'SUBMITTED' && <IconCheck size={12} stroke={3} />}
        {label ?? COURSEWORK_STATUS_LABEL[status]}
      </Pill>
    );
  }
);

/**
 * "Opens Tue, Nov 10, 2:00 PM": when a scheduled assignment opens, in the
 * reader's own time zone.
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
