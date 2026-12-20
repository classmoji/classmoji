export type RowActionColor = 'default' | 'positive' | 'danger';

/** Shared hover-color classes for the quiet inline icon+text row/table action
 * look (TableActionButtons, RowActionButton) — not .btn, which is a
 * different, bordered/pill component. 'default' is plain gray turning to ink
 * on hover; 'positive' is for an action that completes/approves something
 * (e.g. "Resolve", the same green RegradeRequestsTable's own resolve links
 * use); 'danger' is for a delete/remove-like action. */
export const ROW_ACTION_COLOR_CLASSES: Record<RowActionColor, string> = {
  default: 'text-ink-2 hover:text-ink-1',
  positive: 'text-green-600 hover:text-green-700 dark:text-green-500 dark:hover:text-green-400',
  danger: 'text-red-600 hover:text-red-700 dark:text-red-400 dark:hover:text-red-300',
};
