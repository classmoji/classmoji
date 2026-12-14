import dayjs from 'dayjs';
import { Pill, type PillHue } from '@classmoji/ui-components';
import ListRow from '~/components/ui/lists/ListRow';
import { ASSIGNMENT_TYPE_META } from '~/components/features/assignments/AssignmentsTable';
import { PanelShell } from '~/components/features/dashboard/daybook/dashboardPanels';

/**
 * A staff viewer's regrade-requests tab: the same shape and purpose as the
 * student dashboard's own `ResubmitsPanel` (FeedbackResubmitCard.tsx), with
 * one addition — who asked — since a staff list spans more than one
 * student. Shared by the assistant dashboard's `GradingQueueCard` (their own
 * assignments' requests) and the owner/teacher dashboard's
 * `GradingOverviewCard` (classroom-wide).
 */
export interface StaffRegradeRequestItem {
  id: string;
  kind: 'REPO' | 'QUIZ';
  assignmentTitle: string;
  attemptNumber: number | null;
  status: string;
  createdAt: string | Date;
  studentName: string | null;
}

const STATUS_LABEL: Record<string, string> = {
  IN_REVIEW: 'In Review',
  APPROVED: 'Resolved',
  DENIED: 'Denied',
};

// Matches RegradeRequestsTable's Status column: In Review=Indigo,
// Resolved/Approved=Mint, Denied=Rose.
const STATUS_PILL_HUE: Record<string, PillHue> = {
  IN_REVIEW: 'indigo',
  APPROVED: 'mint',
  DENIED: 'rose',
};

const StaffRegradeRequestsPanel = ({
  items,
  emptyMessage,
}: {
  items: StaffRegradeRequestItem[];
  emptyMessage: string;
}) => {
  if (items.length === 0) {
    return (
      <PanelShell title="Regrade/Resubmit requests" subtitle="Open requests and their status">
        <div className="h-full flex flex-col items-center justify-center text-center">
          <p className="text-sm text-ink-3">{emptyMessage}</p>
        </div>
      </PanelShell>
    );
  }
  return (
    <PanelShell title="Regrade/Resubmit requests" subtitle={`${items.length} total`}>
      <ul className="flex flex-col">
        {items.slice(0, 5).map(item => {
          const TypeIcon = ASSIGNMENT_TYPE_META[item.kind].icon;
          const caption = (
            <>
              {item.studentName && <>{item.studentName} · </>}
              {item.kind === 'QUIZ' && (
                <>Quiz{item.attemptNumber != null ? ` · Attempt ${item.attemptNumber}` : ''} · </>
              )}
              {dayjs(item.createdAt).fromNow()}
            </>
          );
          return (
            <ListRow
              key={item.id}
              twoLine
              leading={<TypeIcon size={18} className="text-gray-400 shrink-0 mt-px" />}
              title={item.assignmentTitle}
              caption={caption}
              action={
                <Pill hue={STATUS_PILL_HUE[item.status] ?? 'neutral'}>
                  {STATUS_LABEL[item.status] ?? item.status}
                </Pill>
              }
            />
          );
        })}
      </ul>
    </PanelShell>
  );
};

export default StaffRegradeRequestsPanel;
