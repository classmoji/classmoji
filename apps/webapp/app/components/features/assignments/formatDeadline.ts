import dayjs from 'dayjs';
import type { AssignmentStatus } from './AssignmentsTabsCard';

/**
 * The Deadline column's text. Only a row the student still owes work on can be
 * overdue or due soon; a completed (submitted) row, the same status its green
 * pill shows, gets the plain date, or it would read "Submitted" and
 * "overdue" side by side.
 */
// The weekday-prefixed "ddd MMM D, h:mm A" is the same deadline format the
// assignment page's own Due line and the dashboard's Up next card use.
const DATE_FORMAT = 'ddd MMM D, h:mm A';

export const formatDeadline = (deadline: string, status: AssignmentStatus, now = dayjs()) => {
  const target = dayjs(deadline);
  const time = target.format('h:mm A');
  if (status === 'completed') return target.format(DATE_FORMAT);
  const today = now.startOf('day');
  const days = target.startOf('day').diff(today, 'day');
  if (days < 0) return `overdue · ${target.format(DATE_FORMAT)}`;
  if (days === 0) return `due today, ${time}`;
  if (days === 1) return `due tomorrow, ${time}`;
  return target.format(DATE_FORMAT);
};
