import dayjs from 'dayjs';
import relativeTime from 'dayjs/plugin/relativeTime';
import { Link } from 'react-router';
import { IconFileText, IconPresentation, IconClipboardList } from '@tabler/icons-react';
import type { RecentlyViewedKind } from '@classmoji/services';
import { FolderTabBar, type FolderTabDef } from '~/components/ui/FolderTabs';
import ListRow from '~/components/ui/lists/ListRow';
import { NEEDS_GIT_ACCOUNT_MESSAGE } from '~/utils/repoAccess';
import { ASSIGNMENT_TYPE_META } from '~/components/features/assignments/AssignmentsTable';

// Every card below renders a `.fromNow()` relative time; extended once here
// rather than duplicated in each, same as admin.$class.quizzes_.$quizId and
// admin.$class.forms do for their own `.fromNow()` calls (idempotent, so this
// doesn't conflict with root.tsx's own app-wide `dayjs.extend`).
dayjs.extend(relativeTime);

/**
 * Shared primitives for the dashboard's cards (GradingOverviewCard,
 * GradingQueueCard, FeedbackResubmitCard, StaffRegradeRequestsPanel,
 * RecentlyViewedCard, RecentContentCard). Kept here rather than duplicated
 * in each card file.
 *
 * Relative-time display uses dayjs's own `.fromNow()` rather than a
 * hand-rolled formatter — the same convention already used by
 * GitHubStatsPanel, the quizzes and forms pages, and student.$class.repos.
 */

export const PanelShell = ({
  title,
  subtitle,
  children,
  footer,
}: {
  title: string;
  subtitle?: React.ReactNode;
  children: React.ReactNode;
  footer?: React.ReactNode;
}) => (
  <div className="h-full flex flex-col">
    <h3 className="text-sm font-semibold text-ink-0">{title}</h3>
    {subtitle && <div className="text-xs text-ink-3 mt-0.5">{subtitle}</div>}
    <div className="flex-1 mt-4 min-h-0">{children}</div>
    {footer && (
      <div className="mt-3 pt-3 border-t border-line/60 flex items-center justify-between gap-2">
        {footer}
      </div>
    )}
  </div>
);

/**
 * The shell every tabbed dashboard card shares: a `FolderTabBar` above a
 * rounded panel whose top-left corner stays square where it meets the active
 * tab. Used by GradingOverviewCard, GradingQueueCard and FeedbackResubmitCard
 * so the look (corner radius, min height, padding) and any future tweak to
 * it live in one place.
 */
export function TabbedCardShell<K extends string>({
  tabs,
  activeKey,
  onChange,
  dataTour,
  children,
}: {
  tabs: FolderTabDef<K>[];
  activeKey: K;
  onChange: (key: K) => void;
  /** The tab row's own `data-tour` attribute; see `FolderTabBar`'s. */
  dataTour?: string;
  children: React.ReactNode;
}) {
  return (
    <div className="h-full flex flex-col">
      <FolderTabBar tabs={tabs} activeKey={activeKey} onChange={onChange} dataTour={dataTour} />
      <section className="flex-1 rounded-2xl rounded-tl-none bg-panel border border-line min-h-[400px] flex flex-col">
        <div className="flex-1 p-5 sm:p-6">{children}</div>
      </section>
    </div>
  );
}

/** A row's trailing navigable link, icon + label — the same quiet look as
 * TableActionButtons/RowActionButton/RowActionAnchor, for a link that must
 * stay a real `Link` rather than the div-based RowActionButton. Colors carry
 * the `!` important modifier (RowActionAnchor's own convention, not
 * RegradeRequestsTable's unprefixed local copy of this same string): a real
 * `<a>` is styled by antd's own unlayered `a { color }`, which beats a plain
 * Tailwind utility regardless of source order or specificity. */
export const rowActionLinkClass =
  'flex items-center gap-1 cursor-pointer !text-ink-2 hover:!text-ink-1';

/**
 * One row RecentContentPanel shows: the same shape
 * `ClassmojiService.resourceView.getRecentlyViewedByUser` and
 * `getRecentlyEditedByUser` both resolve to, with their own `viewedAt`/
 * `editedAt` field renamed to the generic `at` so one panel renders either.
 */
export interface RecentContentRow {
  kind: RecentlyViewedKind;
  id: string;
  title: string;
  /** Null when the row has no link (`needsGitAccount`). */
  href: string | null;
  external: boolean;
  at: Date | string;
  assignmentType?: string;
  /** A repository assignment for a learner with no Github or Gitlab account: the caption says so. */
  needsGitAccount?: boolean;
}

const RECENT_CONTENT_KIND_ICON = {
  page: IconFileText,
  slide: IconPresentation,
  assignment: IconClipboardList,
  quiz: ASSIGNMENT_TYPE_META.QUIZ.icon,
  form: ASSIGNMENT_TYPE_META.FORM.icon,
} as const;

const recentContentIconFor = (row: RecentContentRow) =>
  row.kind === 'assignment' && row.assignmentType && row.assignmentType in ASSIGNMENT_TYPE_META
    ? ASSIGNMENT_TYPE_META[row.assignmentType as 'REPO' | 'QUIZ' | 'FORM'].icon
    : RECENT_CONTENT_KIND_ICON[row.kind];

/**
 * A plain list of recently-touched content (pages, slide decks, assignment
 * pages, quizzes, forms) — the shared body of RecentlyViewedCard (every
 * role) and RecentContentCard's two tabs (owner only): same row shape, same
 * icon-by-kind, same "View" action, different title/subtitle/emptyMessage
 * and different `items` for whichever recency this panel is showing.
 */
export const RecentContentPanel = ({
  title,
  subtitle,
  emptyMessage,
  items,
}: {
  title: string;
  subtitle: string;
  emptyMessage: string;
  items: RecentContentRow[];
}) => {
  if (items.length === 0) {
    return (
      <PanelShell title={title} subtitle={subtitle}>
        <div className="h-full flex flex-col items-center justify-center text-center">
          <p className="text-sm text-ink-3">{emptyMessage}</p>
        </div>
      </PanelShell>
    );
  }
  return (
    <PanelShell title={title} subtitle={subtitle}>
      <ul className="flex flex-col">
        {items.map(item => {
          const Icon = recentContentIconFor(item);
          return (
            <ListRow
              key={`${item.kind}-${item.id}`}
              twoLine
              leading={<Icon size={18} className="text-ink-3 shrink-0 mt-px" />}
              // Click the title to view it — the same row convention every
              // other table in the app uses, rather than a separate trailing
              // "View" action.
              title={
                item.href === null ? (
                  item.title
                ) : item.external ? (
                  <a
                    href={item.href}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="!text-ink-0 hover:underline"
                  >
                    {item.title}
                  </a>
                ) : (
                  <Link to={item.href} className="!text-ink-0 hover:underline">
                    {item.title}
                  </Link>
                )
              }
              caption={
                item.needsGitAccount ? (
                  // The time first, and the reason wraps: neither is cut.
                  <span className="whitespace-normal">
                    {dayjs(item.at).fromNow()} · {NEEDS_GIT_ACCOUNT_MESSAGE}
                  </span>
                ) : (
                  dayjs(item.at).fromNow()
                )
              }
            />
          );
        })}
      </ul>
    </PanelShell>
  );
};
