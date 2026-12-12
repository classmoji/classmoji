import type { Key } from 'react';

/**
 * A list table's columns as plain percentage widths, computed once from a
 * rough weight per column (bigger weight = more room) — pure CSS, no
 * measurement. Pair with the `.cm-proportional-table` class (`app/styles/
 * global.css`) on the table's wrapping div, which pins the first column in
 * view and turns on a real horizontal scroll below the table's own
 * `--table-min-width`, set as an inline custom property on the same div.
 *
 * Deliberately plain percentages, not `calc((100% - Npx) * weight)` for a
 * name/title column kept at one literal pixel width: browsers' fixed-table-
 * layout column-sizing pass doesn't reliably resolve a `calc()` mixing `%`
 * and `px` on a `<col>` — every such column silently falls back to equally
 * dividing the leftover space, discarding the intended weights entirely
 * (confirmed live: columns given different `calc()` strings all rendered
 * at the same width). A name/title column that needs to stay a steady,
 * generous size and ellipsize past it instead gets the biggest weight here
 * (not a literal width) — it still shrinks with the viewport, just less
 * sharply felt once the table hits its floor and the whole row shrinks
 * together, rather than staying rigid while everything else gives way.
 *
 * Weights need not sum to anything in particular — they're normalized
 * against each other here — so a column left out one render (one only
 * shown for a certain repo type, say) doesn't skew the rest.
 */
export function proportionalColumnWidths<K extends string>(
  weights: Partial<Record<K, number>>
): Record<K, string> {
  const entries = Object.entries(weights) as [K, number][];
  const total = entries.reduce((sum, [, weight]) => sum + weight, 0);
  return Object.fromEntries(
    entries.map(([key, weight]) => [key, `${(weight / total) * 100}%`])
  ) as Record<K, string>;
}

/**
 * The table's own floor for `.cm-proportional-table`'s `--table-min-width`:
 * the smallest width at which every column's percentage share (from these
 * same `weights`) is still at least that column's own realistic minimum
 * (`mins`, in px) — NOT the sum of the minimums, which can come out too
 * small. A column is `min / (its share of the total weight)`; the biggest
 * one sets the floor, since every other column already clears its own
 * minimum there. Pass the same `weights` given to `proportionalColumnWidths`.
 */
export function proportionalTableMinWidth<K extends string>(
  weights: Partial<Record<K, number>>,
  mins: Partial<Record<K, number>>
): number {
  const entries = Object.entries(weights) as [K, number][];
  const total = entries.reduce((sum, [, weight]) => sum + weight, 0);
  const required = entries.map(([key, weight]) => (mins[key] ?? 0) / (weight / total));
  return Math.ceil(Math.max(0, ...required));
}

/**
 * The real `columns` array for a render, built from the SAME `activeKeys`
 * passed to `useProportionalTable` — so a column gated on a role/permission
 * (`canEdit`, `canManage`, a student/staff split) is excluded by naming it
 * once, in `activeKeys`, rather than a second time by hand in the `columns`
 * array itself. Two lists that should always agree but are kept in sync by
 * hand will eventually drift; this is the one place that reads `activeKeys`
 * to decide what actually renders.
 */
export function pickActiveColumns<T extends { key?: Key }>(
  columns: T[],
  activeKeys: readonly string[]
): T[] {
  const active = new Set(activeKeys);
  return columns.filter(column => column.key !== undefined && active.has(String(column.key)));
}
