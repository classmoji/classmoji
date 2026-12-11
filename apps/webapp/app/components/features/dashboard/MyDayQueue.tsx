import { Card, Empty } from 'antd';
import { Pill, type ChipHue } from '@classmoji/ui-components';
import { CardHeader } from '~/components';
import UserAvatar from '~/components/shared/UserAvatar';

export interface MyDayQueueRow {
  repositoryAssignmentId: string;
  studentName: string | null;
  studentLogin: string | null;
  studentImage?: string | null;
  assignmentTitle: string;
  ageDays: number;
}

interface MyDayQueueProps {
  queue: MyDayQueueRow[];
}

// >7d waiting = Rose (danger), >3d = Amber (warning), else Neutral.
function slaColor(ageDays: number): { hue: ChipHue; label: string } {
  if (ageDays > 7) return { hue: 'rose', label: `${ageDays}d` };
  if (ageDays > 3) return { hue: 'amber', label: `${ageDays}d` };
  return { hue: 'neutral', label: `${ageDays}d` };
}

const MyDayQueue = ({ queue }: MyDayQueueProps) => {
  return (
    <Card className="h-full !rounded-2xl" data-testid="my-day-queue">
      <CardHeader>My Day</CardHeader>
      {queue.length === 0 ? (
        <Empty
          image={Empty.PRESENTED_IMAGE_SIMPLE}
          description={<span className="text-ink-3">Inbox zero — nice.</span>}
        />
      ) : (
        <ul className="divide-y divide-gray-100 dark:divide-gray-800">
          {queue.map(row => {
            const sla = slaColor(row.ageDays);
            const displayName = row.studentName || row.studentLogin || 'Unknown';
            return (
              <li
                key={row.repositoryAssignmentId}
                className="flex items-center gap-3 py-2 min-w-0"
                data-testid="my-day-row"
              >
                <UserAvatar
                  login={row.studentLogin}
                  image={row.studentImage}
                  name={row.studentName}
                  seed={row.repositoryAssignmentId}
                  size={32}
                />
                <div className="min-w-0 flex-1">
                  <div className="text-sm text-ink-0 truncate">{displayName}</div>
                  <div className="text-xs text-ink-3 truncate">{row.assignmentTitle}</div>
                </div>
                <Pill hue={sla.hue} className="flex-shrink-0 tabular-nums">
                  {sla.label}
                </Pill>
              </li>
            );
          })}
        </ul>
      )}
    </Card>
  );
};

export default MyDayQueue;
