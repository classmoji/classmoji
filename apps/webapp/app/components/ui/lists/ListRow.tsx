import type { ReactNode } from 'react';

export interface ListRowProps {
  /** A type icon or an avatar/avatar stack, already sized and colored by the caller. Omit for a
   * row with no leading visual. */
  leading?: ReactNode;
  /** True for a row with its own caption line beneath the title: the leading visual and the
   * trailing action both align to the title line, not the center of the whole two-line block
   * (`items-start`, not `items-center`). */
  twoLine?: boolean;
  title: ReactNode;
  /** The row's second text line, under the title. */
  caption?: ReactNode;
  /** The row's one trailing action — a link, a button, or a status pill. */
  action?: ReactNode;
  className?: string;
}

/**
 * A compact list row — leading icon/avatar, a title (+ optional caption line), one trailing
 * action — with the hover fill, rounding and bleed padding ItemRow (modules editor) and
 * StudentModuleCard (student modules/assignments) each hand-roll on their own
 * (`rounded-lg transition-colors hover:bg-stone-50 dark:hover:bg-neutral-800`, `px-2 -mx-2` so
 * the fill extends slightly past the row's own content). Reach for this instead of copying that
 * wrapper again — see DESIGN.md's decision order.
 */
const ListRow = ({ leading, twoLine = false, title, caption, action, className = '' }: ListRowProps) => (
  <li
    className={`flex ${twoLine ? 'items-start' : 'items-center'} gap-3 py-2.5 px-2 -mx-2 rounded-lg transition-colors hover:bg-stone-50 dark:hover:bg-neutral-800 border-b border-line/60 last:border-0 ${className}`}
  >
    {leading}
    <div className="flex-1 min-w-0">
      <div className="text-sm font-medium text-ink-0 truncate">{title}</div>
      {caption && <div className="text-xs text-ink-3 truncate">{caption}</div>}
    </div>
    {action && (twoLine ? <span className="self-center shrink-0">{action}</span> : action)}
  </li>
);

export default ListRow;
