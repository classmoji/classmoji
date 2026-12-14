import dayjs from 'dayjs';
import { Link } from 'react-router';
import { IconEye, IconFileText, IconPresentation, IconClipboardList } from '@tabler/icons-react';
import type { RecentlyViewedItem } from '@classmoji/services';
import RowActionAnchor from '~/components/ui/buttons/RowActionAnchor';
import ListRow from '~/components/ui/lists/ListRow';
import { ASSIGNMENT_TYPE_META } from '~/components/features/assignments/AssignmentsTable';
import { PanelShell, rowActionLinkClass } from '~/components/features/dashboard/daybook/dashboardPanels';

/**
 * Every role's bottom-right dashboard card: this signed-in person's own
 * recently-viewed content in this classroom — individual pages, slide
 * decks, assignment pages, quizzes and forms — never the high-level list/
 * tab pages (Pages, Modules, Assignments, Grading, the dashboard itself,
 * …). Replaces the tabbed cards that used to sit here (StaffAndStudentsCard
 * for owner/teacher, ReposTeamCard for student, MyGradingActivityCard for
 * assistant) — a single plain list, no tabs, same for every role.
 *
 * The data comes from `ClassmojiService.resourceView.getRecentlyViewedByUser`
 * — the same `resource_views` table the "who else is viewing this" presence
 * feature already reads, just the opposite direction (this viewer's own
 * history, not a page's other viewers).
 */
const KIND_ICON = {
  page: IconFileText,
  slide: IconPresentation,
  assignment: IconClipboardList,
  quiz: ASSIGNMENT_TYPE_META.QUIZ.icon,
  form: ASSIGNMENT_TYPE_META.FORM.icon,
} as const;

const iconFor = (item: RecentlyViewedItem) =>
  item.kind === 'assignment' && item.assignmentType && item.assignmentType in ASSIGNMENT_TYPE_META
    ? ASSIGNMENT_TYPE_META[item.assignmentType as 'REPO' | 'QUIZ' | 'FORM'].icon
    : KIND_ICON[item.kind];

const RecentlyViewedCard = ({ items }: { items: RecentlyViewedItem[] }) => {
  if (items.length === 0) {
    return (
      <div className="h-full rounded-2xl bg-panel border border-line p-5 sm:p-6">
        <PanelShell title="Recently viewed" subtitle="Content you've opened recently">
          <div className="h-full flex flex-col items-center justify-center text-center">
            <p className="text-sm text-ink-3">Nothing viewed yet</p>
          </div>
        </PanelShell>
      </div>
    );
  }
  return (
    <div className="h-full rounded-2xl bg-panel border border-line p-5 sm:p-6">
      <PanelShell title="Recently viewed" subtitle="Content you've opened recently">
        <ul className="flex flex-col">
          {items.map(item => {
            const Icon = iconFor(item);
            return (
              <ListRow
                key={`${item.kind}-${item.id}`}
                twoLine
                leading={<Icon size={18} className="text-gray-400 shrink-0 mt-px" />}
                title={item.title}
                caption={dayjs(item.viewedAt).fromNow()}
                action={
                  item.external ? (
                    <RowActionAnchor href={item.href} icon={<IconEye size={17} />} newTab>
                      View
                    </RowActionAnchor>
                  ) : (
                    <Link to={item.href} className={rowActionLinkClass}>
                      <IconEye size={17} />
                      <span>View</span>
                    </Link>
                  )
                }
              />
            );
          })}
        </ul>
      </PanelShell>
    </div>
  );
};

export default RecentlyViewedCard;
