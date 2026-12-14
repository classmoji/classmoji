import { useState } from 'react';
import { Link } from 'react-router';
import { Avatar } from '@classmoji/ui-components';
import { FolderTabBar, type FolderTabDef } from '~/components/ui/FolderTabs';
import ListRow from '~/components/ui/lists/ListRow';
import { PanelShell } from '~/components/features/dashboard/daybook/dashboardPanels';

export interface AssistantProgressItem {
  id: string;
  name: string | null;
  login: string | null;
  image: string | null;
  /** 0–100. */
  progress: number;
}

export interface AtRiskStudentItem {
  userId: string;
  name: string | null;
  login: string;
  image: string | null;
  missedDeadlines: number;
  href: string;
}

interface StaffAndStudentsCardProps {
  assistants: AssistantProgressItem[];
  atRiskStudents: AtRiskStudentItem[];
}

type TabKey = 'assistants' | 'atRisk';

const TAB_ORDER: FolderTabDef<TabKey>[] = [
  { key: 'assistants', label: 'Assistants' },
  { key: 'atRisk', label: 'At risk' },
];

const AssistantsPanel = ({ items }: { items: AssistantProgressItem[] }) => {
  if (items.length === 0) {
    return (
      <PanelShell title="Assistants" subtitle="Grading progress, by assistant">
        <div className="h-full flex flex-col items-center justify-center text-center">
          <p className="text-sm text-ink-3">No assistants yet</p>
        </div>
      </PanelShell>
    );
  }
  return (
    <PanelShell title="Assistants" subtitle="Grading progress, by assistant">
      <ul className="flex flex-col">
        {items.map(item => (
          <ListRow
            key={item.id}
            leading={<Avatar name={item.name} login={item.login} image={item.image} size={28} />}
            title={item.name ?? item.login ?? 'Unknown'}
            caption={`${Math.round(item.progress)}% graded`}
          />
        ))}
      </ul>
    </PanelShell>
  );
};

const AtRiskPanel = ({ items }: { items: AtRiskStudentItem[] }) => {
  if (items.length === 0) {
    return (
      <PanelShell title="At risk" subtitle="Students missing deadlines">
        <div className="h-full flex flex-col items-center justify-center text-center">
          <p className="text-sm text-ink-3">No students at risk right now</p>
        </div>
      </PanelShell>
    );
  }
  return (
    <PanelShell title="At risk" subtitle="Students missing deadlines">
      <ul className="flex flex-col">
        {items.map(item => (
          <ListRow
            key={item.userId}
            leading={<Avatar name={item.name} login={item.login} image={item.image} size={28} />}
            title={<Link to={item.href}>{item.name ?? item.login}</Link>}
            caption={`${item.missedDeadlines} missed deadline${item.missedDeadlines === 1 ? '' : 's'}`}
          />
        ))}
      </ul>
    </PanelShell>
  );
};

const StaffAndStudentsCard = ({ assistants, atRiskStudents }: StaffAndStudentsCardProps) => {
  const [active, setActive] = useState<TabKey>('assistants');

  return (
    <div className="h-full flex flex-col">
      <FolderTabBar tabs={TAB_ORDER} activeKey={active} onChange={setActive} />
      <section className="flex-1 rounded-2xl rounded-tl-none bg-panel border border-line min-h-[400px] flex flex-col">
        <div className="flex-1 p-5 sm:p-6">
          {active === 'assistants' && <AssistantsPanel items={assistants} />}
          {active === 'atRisk' && <AtRiskPanel items={atRiskStudents} />}
        </div>
      </section>
    </div>
  );
};

export default StaffAndStudentsCard;
