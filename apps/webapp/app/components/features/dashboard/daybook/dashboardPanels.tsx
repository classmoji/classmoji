import dayjs from 'dayjs';
import relativeTime from 'dayjs/plugin/relativeTime';
import { FolderTabBar, type FolderTabDef } from '~/components/ui/FolderTabs';

// Every card below renders a `.fromNow()` relative time; extended once here
// rather than duplicated in each, same as admin.$class.quizzes_.$quizId and
// admin.$class.forms do for their own `.fromNow()` calls (idempotent, so this
// doesn't conflict with root.tsx's own app-wide `dayjs.extend`).
dayjs.extend(relativeTime);

/**
 * Shared primitives for the dashboard's cards (GradingOverviewCard,
 * GradingQueueCard, FeedbackResubmitCard, StaffRegradeRequestsPanel,
 * RecentlyViewedCard). Kept here rather than duplicated in each card file.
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
    <h3 className="text-base sm:text-lg font-semibold text-ink-0 tracking-tight">{title}</h3>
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
  'flex items-center gap-1 cursor-pointer !text-gray-600 hover:!text-gray-800 dark:!text-gray-300 dark:hover:!text-gray-100';
