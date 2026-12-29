import { useState } from 'react';
import dayjs from 'dayjs';
import { Link } from 'react-router';
import { IconChecklist } from '@tabler/icons-react';
import type { FolderTabDef } from '~/components/ui/FolderTabs';
import ListRow from '~/components/ui/lists/ListRow';
import { ASSIGNMENT_TYPE_META } from '~/components/features/assignments/AssignmentsTable';
import StaffRegradeRequestsPanel, {
  type StaffRegradeRequestItem,
} from '~/components/features/dashboard/StaffRegradeRequestsPanel';
import {
  PanelShell,
  TabbedCardShell,
  rowActionLinkClass,
} from '~/components/features/dashboard/daybook/dashboardPanels';
import type { WaitingUploadsItem } from '~/components/features/dashboard/daybook/weekSummaryShared';

/** One of this grader's own assigned submissions that needs attention (see `~/utils/gradingNeedsAttention`). */
export interface GradingQueueItem {
  repositoryAssignmentId: string;
  title: string;
  studentName: string | null;
  lastTouchedAt: string | Date;
}

interface GradingQueueCardProps {
  queue: GradingQueueItem[];
  /** File uploads waiting for a grade, by assignment: every assistant's, assigned to nobody. */
  waitingUploads: WaitingUploadsItem[];
  regradeRequests: StaffRegradeRequestItem[];
  gradingHref: string;
}

type TabKey = 'queue' | 'regrade';

const TAB_ORDER: FolderTabDef<TabKey>[] = [
  { key: 'queue', label: 'To grade' },
  { key: 'regrade', label: 'Regrade requests' },
];

const QueuePanel = ({
  items,
  waitingUploads,
  gradingHref,
}: {
  items: GradingQueueItem[];
  waitingUploads: WaitingUploadsItem[];
  gradingHref: string;
}) => {
  const total = items.length + waitingUploads.reduce((sum, item) => sum + item.waiting, 0);
  if (total === 0) {
    return (
      <PanelShell title="To grade" subtitle="File uploads and submissions assigned to you">
        <div className="h-full flex flex-col items-center justify-center text-center">
          <p className="text-sm text-ink-3">All caught up — nothing needs attention</p>
        </div>
      </PanelShell>
    );
  }
  return (
    <PanelShell title="To grade" subtitle={`${total} need${total === 1 ? 's' : ''} attention`}>
      <ul className="flex flex-col">
        {/* All of them: a file upload has no other queue to be found in. */}
        {waitingUploads.map(item => (
          <ListRow
            key={item.assignmentId}
            twoLine
            leading={
              <ASSIGNMENT_TYPE_META.SUBMISSION.icon
                size={18}
                className="text-ink-3 shrink-0 mt-px"
              />
            }
            title={item.title}
            caption={
              <>
                {item.waiting} file upload{item.waiting === 1 ? '' : 's'} · oldest{' '}
                {dayjs(item.oldestSubmittedAt).fromNow()}
              </>
            }
            action={
              <Link to={item.href} className={rowActionLinkClass}>
                <IconChecklist size={17} />
                <span>Grade</span>
              </Link>
            }
          />
        ))}
        {items.slice(0, 8).map(item => (
          <ListRow
            key={item.repositoryAssignmentId}
            twoLine
            leading={
              <ASSIGNMENT_TYPE_META.REPO.icon size={18} className="text-ink-3 shrink-0 mt-px" />
            }
            title={item.title}
            caption={
              <>
                {item.studentName ?? 'Unknown'} · {dayjs(item.lastTouchedAt).fromNow()}
              </>
            }
            action={
              <Link to={gradingHref} className={rowActionLinkClass}>
                <IconChecklist size={17} />
                <span>Grade</span>
              </Link>
            }
          />
        ))}
      </ul>
    </PanelShell>
  );
};

const GradingQueueCard = ({
  queue,
  waitingUploads,
  regradeRequests,
  gradingHref,
}: GradingQueueCardProps) => {
  const [active, setActive] = useState<TabKey>('queue');

  return (
    <TabbedCardShell tabs={TAB_ORDER} activeKey={active} onChange={setActive}>
      {active === 'queue' && (
        <QueuePanel items={queue} waitingUploads={waitingUploads} gradingHref={gradingHref} />
      )}
      {active === 'regrade' && (
        <StaffRegradeRequestsPanel
          items={regradeRequests}
          emptyMessage="No open regrade requests on your assignments"
        />
      )}
    </TabbedCardShell>
  );
};

export default GradingQueueCard;
