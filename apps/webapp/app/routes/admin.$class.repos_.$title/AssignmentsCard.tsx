import dayjs from 'dayjs';
import { Pill } from '@classmoji/ui-components';
import {
  ASSIGNMENT_TYPE_META,
  type AssignmentRowData,
} from '~/components/features/assignments/AssignmentsTable';
import { useGitWeb } from '~/hooks/useGitWeb';
import RowTitleLink from '~/components/ui/links/RowTitleLink';
import { withNavFrom } from '~/utils/navFrom';
import Eyebrow from '~/components/ui/display/Eyebrow';

interface AssignmentsCardProps {
  assignments: AssignmentRowData[];
  classSlug: string;
  rolePrefix: string;
}

/**
 * The assignments that submit through this repository, one line each: where
 * it lives, how students submit, when it is due, and its status. Each row
 * opens the assignment's own page, where its submissions, grades and
 * settings live. Assignments are created from the module card, not here.
 */
const AssignmentsCard = ({ assignments, classSlug, rolePrefix }: AssignmentsCardProps) => {
  const Icon = ASSIGNMENT_TYPE_META.REPO.icon;
  const web = useGitWeb();
  return (
    <div className="flex flex-col gap-2">
      <Eyebrow as="h2" className="pt-3 pb-1">
        Assignments through this {web.isGitLab ? web.terms.repo : 'repo'}
      </Eyebrow>
      {assignments.length === 0 ? (
        <p className="text-sm text-ink-3 py-2">
          None yet. Add an assignment from a module and pick this {web.terms.repo} to make it
          gradable.
        </p>
      ) : (
        <ul className="flex flex-col gap-2">
          {assignments.map(a => (
            <li key={a.id}>
              <RowTitleLink
                to={withNavFrom(`/${rolePrefix}/${classSlug}/assignments/${a.id}`, 'repos')}
                // bg-panel! forced: antd's unlayered `a { background }` reset
                // otherwise beats the plain utility on this real anchor (same
                // issue RowTitleLink's `important` prop works around for color).
                className="flex items-center gap-4 rounded-xl bg-panel! ring-1 ring-line px-4 py-3"
              >
                <Icon size={18} className="text-ink-3 shrink-0" />
                <span className="font-semibold text-ink-1 truncate">{a.title}</span>
                <span className="text-xs text-ink-3 whitespace-nowrap">
                  {a.module.title} · Repo ·{' '}
                  {a.submission_mode === 'REPO' ? 'push' : web.terms.issue}
                </span>
                <span className="flex-1" />
                <span className="text-sm text-ink-3 whitespace-nowrap">
                  {a.student_deadline
                    ? `Due ${dayjs(a.student_deadline).format('MMM D, h:mm A')}`
                    : 'No deadline'}
                </span>
                <Pill hue={a.is_published ? 'mint' : 'honey'} className="shrink-0">
                  {a.is_published ? 'Published' : 'Draft'}
                </Pill>
              </RowTitleLink>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
};

export default AssignmentsCard;
