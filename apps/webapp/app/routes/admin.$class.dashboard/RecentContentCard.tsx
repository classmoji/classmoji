import { useState } from 'react';
import type { RecentlyEditedItem, RecentlyViewedItem } from '@classmoji/services';
import type { FolderTabDef } from '~/components/ui/FolderTabs';
import { RecentContentPanel, TabbedCardShell } from '~/components/features/dashboard/daybook/dashboardPanels';

interface RecentContentCardProps {
  edited: RecentlyEditedItem[];
  viewed: RecentlyViewedItem[];
}

type TabKey = 'edited' | 'viewed';

const TAB_ORDER: FolderTabDef<TabKey>[] = [
  { key: 'edited', label: 'Recently edited' },
  { key: 'viewed', label: 'Recently viewed' },
];

/**
 * Owner-only: RecentlyViewedCard's own list, plus a "Recently edited" tab of
 * the same five content kinds (pages, slide decks, assignment pages, quizzes,
 * forms) this owner has personally created or changed — same row shape as
 * RecentlyViewedCard, same `RecentContentPanel`, different data source
 * (`ClassmojiService.resourceView.getRecentlyEditedByUser`, the audit log's
 * own CREATE/UPDATE rows for this user, not `resource_views`). Every other
 * role keeps the plain untabbed RecentlyViewedCard.
 */
const RecentContentCard = ({ edited, viewed }: RecentContentCardProps) => {
  const [active, setActive] = useState<TabKey>('edited');

  return (
    <TabbedCardShell tabs={TAB_ORDER} activeKey={active} onChange={setActive}>
      {active === 'edited' && (
        <RecentContentPanel
          title="Recently edited"
          subtitle="Content you've changed recently"
          emptyMessage="Nothing edited yet"
          items={edited.map(item => ({ ...item, at: item.editedAt }))}
        />
      )}
      {active === 'viewed' && (
        <RecentContentPanel
          title="Recently viewed"
          subtitle="Content you've opened recently"
          emptyMessage="Nothing viewed yet"
          items={viewed.map(item => ({ ...item, at: item.viewedAt }))}
        />
      )}
    </TabbedCardShell>
  );
};

export default RecentContentCard;
