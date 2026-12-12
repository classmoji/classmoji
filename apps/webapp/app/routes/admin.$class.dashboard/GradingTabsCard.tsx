import { useState } from 'react';
import { StatsGradingProgress, TAGradingLeaderboard } from '~/components';
import { FolderTabBar, type FolderTabDef } from '~/components/ui/FolderTabs';

type TabKey = 'grading' | 'ta';

const TABS: FolderTabDef<TabKey>[] = [
  { key: 'grading', label: 'Grading progress' },
  { key: 'ta', label: 'TA activity' },
];

interface GradingProgressItem {
  id?: string;
  title: string;
  progress: number;
  student_deadline: string | Date | null;
  [key: string]: unknown;
}

interface GradingLeaderboardItem {
  id: string;
  login: string | null;
  name: string | null;
  progress: number;
  gradedCount?: number;
  gradedThisWeek?: number;
}

interface GradingTabsCardProps {
  gradingProgress: GradingProgressItem[];
  assistantsProgress: GradingLeaderboardItem[];
}

const GradingTabsCard = ({ gradingProgress, assistantsProgress }: GradingTabsCardProps) => {
  const [active, setActive] = useState<TabKey>('grading');

  return (
    <div className="flex flex-col">
      <FolderTabBar
        tabs={TABS}
        activeKey={active}
        onChange={setActive}
        dataTour="dashboard-grading-tabs"
      />

      <section className="rounded-2xl rounded-tl-none bg-panel ring-1 ring-line p-4 sm:p-5 min-h-[240px] flex flex-col">
        {active === 'grading' ? (
          <StatsGradingProgress gradingProgress={gradingProgress} bare />
        ) : (
          <TAGradingLeaderboard progress={assistantsProgress} bare />
        )}
      </section>
    </div>
  );
};

export default GradingTabsCard;
