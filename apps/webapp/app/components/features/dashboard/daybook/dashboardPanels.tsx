import dayjs from 'dayjs';
import relativeTime from 'dayjs/plugin/relativeTime';

// Every card below renders a `.fromNow()` relative time; extended once here
// rather than duplicated in each, same as admin.$class.quizzes_.$quizId and
// admin.$class.forms do for their own `.fromNow()` calls (idempotent, so this
// doesn't conflict with root.tsx's own app-wide `dayjs.extend`).
dayjs.extend(relativeTime);

/**
 * Shared primitives for the dashboard's tabbed cards (FeedbackResubmitCard,
 * ReposTeamCard) — split out of the single three-tab RetroTabsCard per the
 * port spec's resolved "two cards instead of one" decision. Kept here rather
 * than duplicated in both card files.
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

/** A row's trailing navigable link, icon + label — the same quiet look as
 * TableActionButtons/RowActionButton/RowActionAnchor, for a link that must
 * stay a real `Link` rather than the div-based RowActionButton. Colors carry
 * the `!` important modifier (RowActionAnchor's own convention, not
 * RegradeRequestsTable's unprefixed local copy of this same string): a real
 * `<a>` is styled by antd's own unlayered `a { color }`, which beats a plain
 * Tailwind utility regardless of source order or specificity. */
export const rowActionLinkClass =
  'flex items-center gap-1 cursor-pointer !text-gray-600 hover:!text-gray-800 dark:!text-gray-300 dark:hover:!text-gray-100';
