import type { RecentlyViewedItem } from '@classmoji/services';
import { RecentContentPanel } from '~/components/features/dashboard/daybook/dashboardPanels';

/**
 * Every role's bottom-left dashboard card: this signed-in person's own
 * recently-viewed content in this classroom — individual pages, slide
 * decks, assignment pages, quizzes and forms — never the high-level list/
 * tab pages (Pages, Modules, Assignments, Grading, the dashboard itself,
 * …). A single plain list, no tabs, same for every role. The owner's
 * dashboard instead shows RecentContentCard, which adds a "Recently
 * edited" tab beside the same list this card renders.
 *
 * The data comes from `ClassmojiService.resourceView.getRecentlyViewedByUser`
 * — the same `resource_views` table the "who else is viewing this" presence
 * feature already reads, just the opposite direction (this viewer's own
 * history, not a page's other viewers).
 */
const RecentlyViewedCard = ({ items }: { items: RecentlyViewedItem[] }) => (
  <div className="h-full rounded-2xl bg-panel border border-line p-5 sm:p-6">
    <RecentContentPanel
      title="Recently viewed"
      subtitle="Content you've opened recently"
      emptyMessage="Nothing viewed yet"
      items={items.map(item => ({ ...item, at: item.viewedAt }))}
    />
  </div>
);

export default RecentlyViewedCard;
