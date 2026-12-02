import { Dropdown, Switch, Tooltip } from 'antd';
import type { MenuProps } from 'antd';
import { IconChevronDown } from '@tabler/icons-react';

export interface GradeReleaseChange {
  released: boolean;
  /** False only for "Release without emailing": students get the in-app notice alone. */
  emailStudents: boolean;
}

/** The part of a fetcher this reads: its state, where it posts, and the JSON it sent. */
interface ReleaseFetcher {
  state: string;
  formAction?: string;
  json?: unknown;
}

/**
 * The grade release this fetcher is sending, if any: which assignment and the
 * value asked for. A page shows that value (and keeps the control still) until
 * the request settles and its data reloads; a failed request falls back to the
 * stored value on its own.
 */
export const pendingGradeRelease = (
  fetcher: ReleaseFetcher | null | undefined
): { assignmentId: string; released: boolean } | null => {
  if (!fetcher || fetcher.state === 'idle') return null;
  if (!(fetcher.formAction ?? '').includes('/updateGradeRelease')) return null;
  const body = fetcher.json as { assignment_id?: unknown; grades_released?: unknown } | undefined;
  if (typeof body?.assignment_id !== 'string' || typeof body.grades_released !== 'boolean') {
    return null;
  }
  return { assignmentId: body.assignment_id, released: body.grades_released };
};

interface GradesReleasedControlProps {
  released: boolean;
  /** The value a release request in flight is setting: shown, and the control is still. */
  pendingReleased?: boolean | null;
  onChange: (change: GradeReleaseChange) => void;
  /** `pill`: the assignment page's header control; `inline`: a row in a list. */
  variant?: 'pill' | 'inline';
}

const QUIET_RELEASE = 'release-without-email';

/**
 * The "Grades released" switch. Flipping it on releases the grades and the
 * graded students get a notice in Classmoji and an email, as before; flipping
 * it off hides them. While grades are hidden, the arrow beside it offers
 * "Release without emailing": the same release, with the notice and no email.
 */
const GradesReleasedControl = ({
  released: storedReleased,
  pendingReleased = null,
  onChange,
  variant = 'pill',
}: GradesReleasedControlProps) => {
  const pill = variant === 'pill';
  const pending = pendingReleased !== null;
  const released = pendingReleased ?? storedReleased;

  const menu: MenuProps = {
    items: [{ key: QUIET_RELEASE, label: 'Release without emailing' }],
    onClick: ({ key }) => {
      if (key === QUIET_RELEASE) onChange({ released: true, emailStudents: false });
    },
  };

  return (
    <span
      className={
        pill
          ? 'inline-flex items-center h-8 rounded-lg ring-1 ring-line bg-panel text-sm text-ink-2 whitespace-nowrap'
          : 'inline-flex items-center gap-1 text-xs text-ink-2 whitespace-nowrap'
      }
    >
      <Tooltip title="When on, students can see their grades for this assignment.">
        <label className={`flex items-center gap-2 cursor-pointer ${pill ? 'h-full px-3' : ''}`}>
          <Switch
            size="small"
            checked={released}
            disabled={pending}
            onChange={checked => onChange({ released: checked, emailStudents: true })}
          />
          Grades released
        </label>
      </Tooltip>
      {!released && (
        <Dropdown trigger={['click']} placement="bottomRight" menu={menu} disabled={pending}>
          <button
            type="button"
            aria-haspopup="menu"
            disabled={pending}
            aria-label="More ways to release grades"
            className={
              pill
                ? 'flex items-center justify-center h-full px-2 border-l border-line rounded-r-lg text-ink-3 hover:text-ink-1 hover:bg-panel-hover focus-visible:outline focus-visible:outline-2 focus-visible:outline-sky-500 disabled:opacity-50'
                : 'flex items-center justify-center h-5 w-5 rounded text-ink-3 hover:text-ink-1 hover:bg-panel-hover focus-visible:outline focus-visible:outline-2 focus-visible:outline-sky-500 disabled:opacity-50'
            }
          >
            <IconChevronDown size={14} />
          </button>
        </Dropdown>
      )}
      {/* In a list, a released row keeps the arrow's room so the switches line up. */}
      {released && !pill && <span aria-hidden className="h-5 w-5" />}
    </span>
  );
};

export default GradesReleasedControl;
