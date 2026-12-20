import { useMemo, useRef } from 'react';
import type { CSSProperties, RefObject } from 'react';
import { useContainerBelowWidth } from './useContainerBelowWidth';
import { useStickyColumnShadow } from './useStickyColumnShadow';
import { proportionalColumnWidths, proportionalTableMinWidth } from '~/utils/proportionalColumns';

export interface UseProportionalTableOptions<K extends string> {
  /** Every column's rough weight — bigger content need, bigger share. */
  weights: Record<K, number>;
  /**
   * This render's actual columns, in order; leave out a conditional column
   * here (not shown for this repo type, say) rather than giving it a weight
   * of 0, or it would still take a (tiny) share of the row. Defaults to every
   * key `weights` names.
   */
  activeKeys?: readonly K[];
  /** Each column's realistic minimum pixel width, below which the table
   * switches to a real horizontal scroll with the sticky column pinned in
   * view instead of squeezing every column past its own minimum. */
  mins: Partial<Record<K, number>>;
  /**
   * The sticky column's weight once the table is already at its floor —
   * close to its own real minimum share, not whatever generous weight it
   * gets in the normal state, since there's no slack left to spread around
   * once every column is already down at its own minimum. Merged over
   * `weights` for the floor-state calculation only; a key named here that
   * isn't in `activeKeys` this render is ignored.
   */
  collapsedWeights?: Partial<Record<K, number>>;
  /** The pinned, leftmost column — gets the sticky background and the
   * shadow cue. Defaults to the first key `activeKeys` (or `weights`) names. */
  stickyKey?: K;
}

export interface UseProportionalTableResult<K extends string> {
  /** This render's column widths, as percentage strings summing to 100%. */
  columnWidths: Record<K, string>;
  /** The table's floor width in px, below which it scrolls. */
  minWidth: number;
  /** Spread onto the table's wrapping div: ref, `.cm-proportional-table`
   * and the two custom properties its CSS (`app/styles/global.css`) reads. */
  containerProps: {
    ref: RefObject<HTMLDivElement | null>;
    className: string;
    style: CSSProperties;
  };
  /** Spread onto the shadow overlay div, right after the `<Table>`. */
  overlayProps: { className: string; 'aria-hidden': true };
}

/**
 * Wires up a `.cm-proportional-table` list table in one call: proportional
 * column widths from a rough per-column weight, a floor width below which it
 * scrolls with its first column pinned, and that pinned column's scroll
 * shadow — the per-table boilerplate `admin.$class.quizzes/route.tsx`
 * originally hand-wrote, now shared. See `proportionalColumnWidths` and
 * `.cm-proportional-table` (global.css) for why this is plain percentages
 * and CSS Grid stacking rather than antd's own `scroll.x`/`fixed` columns.
 *
 * Usage:
 * ```tsx
 * const { containerProps, overlayProps, columnWidths } = useProportionalTable({
 *   weights: QUIZ_COLUMN_WEIGHTS,
 *   mins: QUIZ_COLUMN_MINS,
 *   collapsedWeights: { name: 1.5 },
 * });
 * // <div {...containerProps}>
 * //   <Table tableLayout="fixed" columns={columns.map(c => ({ ...c, width: columnWidths[c.key] }))} ... />
 * //   <div {...overlayProps} />
 * // </div>
 * ```
 */
export function useProportionalTable<K extends string>({
  weights,
  activeKeys,
  mins,
  collapsedWeights,
  stickyKey,
}: UseProportionalTableOptions<K>): UseProportionalTableResult<K> {
  const keys = activeKeys ?? (Object.keys(weights) as K[]);
  const resolvedStickyKey = stickyKey ?? keys[0];

  const activeWeights = useMemo(() => {
    const picked = {} as Record<K, number>;
    for (const key of keys) picked[key] = weights[key];
    return picked;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [keys.join(','), weights]);

  const activeMins = useMemo(() => {
    const picked: Partial<Record<K, number>> = {};
    for (const key of keys) if (mins[key] !== undefined) picked[key] = mins[key];
    return picked;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [keys.join(','), mins]);

  const collapsedActiveWeights = useMemo(() => {
    const merged = { ...activeWeights, ...collapsedWeights };
    const picked = {} as Record<K, number>;
    for (const key of keys) picked[key] = merged[key];
    return picked;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [keys.join(','), activeWeights, collapsedWeights]);

  const minWidth = useMemo(
    () => proportionalTableMinWidth(activeWeights, activeMins),
    [activeWeights, activeMins]
  );
  const normalWidths = useMemo(() => proportionalColumnWidths(activeWeights), [activeWeights]);
  const collapsedWidths = useMemo(
    () => proportionalColumnWidths(collapsedActiveWeights),
    [collapsedActiveWeights]
  );

  return useProportionalTableContainer({
    normalWidths,
    collapsedWidths,
    minWidth,
    stickyKey: resolvedStickyKey,
  });
}

export interface UseProportionalTableContainerOptions<K extends string> {
  /** This render's column widths in the normal state — from `proportionalColumnWidths`, computed once and shared across every separately-rendered `<Table>` that needs it (see below). */
  normalWidths: Record<K, string>;
  /** The same, for once the table is at its floor (see `useProportionalTable`'s `collapsedWeights`). */
  collapsedWidths: Record<K, string>;
  /** The table's floor width in px, below which it scrolls (`proportionalTableMinWidth`). */
  minWidth: number;
  /** The pinned, leftmost column — gets the sticky background and the shadow cue. */
  stickyKey: K;
}

/**
 * The per-table-instance half of `useProportionalTable`, split out for a
 * screen that renders several separately-mounted `<Table>`s which must all
 * use the SAME column widths (`RepositoryAssignmentsTable`'s one `<Table>`
 * per assignment group, say) — each still needs its OWN container ref, floor
 * check and scroll-shadow listener (it scrolls independently of its
 * siblings), but the widths themselves are pure numbers computed once from
 * one shared set of weights, not something each instance should recompute or
 * re-measure. Call `proportionalColumnWidths`/`proportionalTableMinWidth`
 * once at the top (or `useProportionalTable` if there's only one table), then
 * call this once per rendered table with the results.
 */
export function useProportionalTableContainer<K extends string>({
  normalWidths,
  collapsedWidths,
  minWidth,
  stickyKey,
}: UseProportionalTableContainerOptions<K>): UseProportionalTableResult<K> {
  const containerRef = useRef<HTMLDivElement>(null);
  const atFloor = useContainerBelowWidth(containerRef, minWidth);
  useStickyColumnShadow(containerRef);

  const columnWidths = atFloor ? collapsedWidths : normalWidths;

  const containerProps = useMemo(
    () => ({
      ref: containerRef,
      className: 'cm-proportional-table',
      style: {
        '--table-min-width': `${minWidth}px`,
        '--sticky-col-width': columnWidths[stickyKey],
      } as CSSProperties,
    }),
    [minWidth, columnWidths, stickyKey]
  );

  const overlayProps = {
    className: 'cm-proportional-table-shadow',
    'aria-hidden': true as const,
  };

  return { columnWidths, minWidth, containerProps, overlayProps };
}
