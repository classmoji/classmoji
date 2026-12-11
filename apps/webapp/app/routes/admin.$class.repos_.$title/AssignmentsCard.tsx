import dayjs from 'dayjs';
import { StatusChip } from '@classmoji/ui-components';
import {
  ASSIGNMENT_TYPE_META,
  type AssignmentRowData,
} from '~/components/features/assignments/AssignmentsTable';
import { useGitWeb } from '~/hooks/useGitWeb';
import GradesReleasedControl, {
  type GradeReleaseChange,
} from '~/components/features/grading/GradesReleasedControl';

interface AssignmentsCardProps {
  assignments: AssignmentRowData[];
  /** Submitted count per assignment id, computed from the student repos. */
  submittedById: Record<string, number>;
  totalRepos: number;
  onEdit: (assignment: AssignmentRowData) => void;
  onToggleGradesReleased: (assignmentId: string, change: GradeReleaseChange) => void;
  /** A release request in flight: its assignment shows the value being set. */
  pendingRelease?: { assignmentId: string; released: boolean } | null;
  /**
   * False for a read-only viewer (an assistant): the row still reports how many
   * submitted and whether grades are out, but neither can be changed here.
   */
  canEdit?: boolean;
}

/**
 * The assignments that submit through this repository, one line each: where
 * it lives, how students submit, when it is due, how many have, and whether
 * grades are visible. Assignments are created from the module card, not here.
 */
const AssignmentsCard = ({
  assignments,
  submittedById,
  totalRepos,
  onEdit,
  onToggleGradesReleased,
  pendingRelease = null,
  canEdit = true,
}: AssignmentsCardProps) => {
  const Icon = ASSIGNMENT_TYPE_META.REPO.icon;
  const web = useGitWeb();
  return (
    <div className="rounded-2xl bg-panel ring-1 ring-line px-5 py-4 flex flex-col gap-2">
      <div className="text-xs font-semibold uppercase tracking-wide text-ink-3">
        Assignments through this {web.isGitLab ? web.terms.repo : 'repo'}
      </div>
      {assignments.length === 0 ? (
        <p className="text-sm text-ink-3 py-2">
          None yet. Add an assignment from a module and pick this {web.terms.repo} to make it
          gradable.
        </p>
      ) : (
        assignments.map(a => (
          <div
            key={a.id}
            className="flex items-center gap-4 rounded-lg bg-stone-50 dark:bg-neutral-800/60 px-3 py-2"
          >
            <Icon size={18} className="text-gray-400 shrink-0" />
            <span className="font-semibold text-ink-1 truncate">{a.title}</span>
            <span className="text-xs text-ink-3 whitespace-nowrap">
              {a.module.title} · Repo · {a.submission_mode === 'REPO' ? 'push' : web.terms.issue}
            </span>
            <span className="flex-1" />
            <span className="text-sm text-ink-3 whitespace-nowrap">
              {a.student_deadline
                ? `Due ${dayjs(a.student_deadline).format('MMM D, h:mm A')}`
                : 'No deadline'}
            </span>
            <span className="text-sm font-medium text-ink-1 tabular-nums whitespace-nowrap">
              {submittedById[a.id] ?? 0} / {totalRepos} submitted
            </span>
            {canEdit ? (
              <GradesReleasedControl
                variant="inline"
                released={a.grades_released}
                pendingReleased={
                  pendingRelease?.assignmentId === a.id ? pendingRelease.released : null
                }
                onChange={change => onToggleGradesReleased(a.id, change)}
              />
            ) : (
              a.grades_released && (
                <span className="text-xs text-ink-2 whitespace-nowrap">Grades released</span>
              )
            )}
            <StatusChip hue={a.is_published ? 'mint' : 'honey'} className="shrink-0">
              {a.is_published ? 'Published' : 'Draft'}
            </StatusChip>
            {canEdit && (
              <button
                type="button"
                onClick={() => onEdit(a)}
                className="text-sm font-medium text-sky-600 hover:text-sky-700 dark:text-sky-400"
              >
                Edit
              </button>
            )}
          </div>
        ))
      )}
    </div>
  );
};

export default AssignmentsCard;
