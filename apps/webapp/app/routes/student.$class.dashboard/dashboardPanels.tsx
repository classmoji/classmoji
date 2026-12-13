import dayjs from 'dayjs';

/**
 * Shared primitives for the dashboard's tabbed cards (FeedbackResubmitCard,
 * ReposTeamCard) — split out of the single three-tab RetroTabsCard per the
 * port spec's resolved "two cards instead of one" decision. Kept here rather
 * than duplicated in both card files.
 */

export const fromNow = (date: string | Date) => {
  const diffMs = Date.now() - dayjs(date).valueOf();
  const diffMin = Math.round(diffMs / 60000);
  if (diffMin < 1) return 'just now';
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.round(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  const diffDay = Math.round(diffHr / 24);
  if (diffDay < 30) return `${diffDay}d ago`;
  return dayjs(date).format('MMM D');
};

export const initials = (name: string | null, login: string | null) => {
  const source = name || login || '?';
  return source
    .split(/\s+/)
    .map(p => p[0])
    .filter(Boolean)
    .slice(0, 2)
    .join('')
    .toUpperCase();
};

export const Eyebrow = ({ children }: { children: React.ReactNode }) => (
  <div className="text-xs font-semibold tracking-[0.18em] text-ink-4 mb-2">{children}</div>
);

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
