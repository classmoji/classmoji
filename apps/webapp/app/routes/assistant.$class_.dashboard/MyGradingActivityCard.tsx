import dayjs from 'dayjs';
import ListRow from '~/components/ui/lists/ListRow';
import { ASSIGNMENT_TYPE_META } from '~/components/features/assignments/AssignmentsTable';
import { PanelShell } from '~/components/features/dashboard/daybook/dashboardPanels';

/** One submission this grader has graded, newest first — the mirror of the student dashboard's "feedback received" list, from the grader's side. */
export interface GradedItem {
  repositoryAssignmentId: string;
  title: string;
  studentName: string | null;
  gradedAt: string | Date;
  emoji: string;
}

const MyGradingActivityCard = ({ items }: { items: GradedItem[] }) => {
  if (items.length === 0) {
    return (
      <div className="h-full rounded-2xl bg-panel border border-line p-5 sm:p-6">
        <PanelShell title="Recently graded" subtitle="Your own grading activity">
          <div className="h-full flex flex-col items-center justify-center text-center">
            <p className="text-sm text-ink-3">Nothing graded yet</p>
          </div>
        </PanelShell>
      </div>
    );
  }
  return (
    <div className="h-full rounded-2xl bg-panel border border-line p-5 sm:p-6">
      <PanelShell title="Recently graded" subtitle="Your own grading activity">
        <ul className="flex flex-col">
          {items.slice(0, 8).map(item => (
            <ListRow
              key={item.repositoryAssignmentId}
              twoLine
              leading={
                <ASSIGNMENT_TYPE_META.REPO.icon size={18} className="text-gray-400 shrink-0 mt-px" />
              }
              title={item.title}
              caption={
                <>
                  {item.studentName ?? 'Unknown'} · {dayjs(item.gradedAt).fromNow()}
                </>
              }
              action={<span className="text-lg leading-none">{item.emoji}</span>}
            />
          ))}
        </ul>
      </PanelShell>
    </div>
  );
};

export default MyGradingActivityCard;
