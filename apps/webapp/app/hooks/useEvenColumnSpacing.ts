import { useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { RefObject } from 'react';
import type { ColumnsType } from 'antd/es/table';

/**
 * Not "give every column the same width" — a table's columns rarely hold
 * comparable content, so equal widths would leave a tiny pill with acres of
 * trailing space next to a column that's packed edge to edge. The actual
 * goal: the gap after each column's content should *look* even, which means
 * sizing every column close to what it really needs, not a hand-guessed
 * number — so when the card is wider than the content needs, that extra
 * space lands in proportion to each column's own real size instead of
 * pooling unevenly wherever a column happened to be given too much room.
 *
 * How: render once with `tableLayout="auto"`, no `width` on any column and
 * `scroll={{ x: 'max-content' }}` — not simply no `scroll` at all, which
 * lets the browser's table-layout algorithm stretch the table to fill its
 * container DURING the very measurement meant to be neutral, pooling most
 * of that stretch into whichever column's content is most elastic (a row of
 * buttons, say) rather than spreading it proportionally. `max-content` keeps
 * the table at its true, unstretched natural width while a `useLayoutEffect`
 * reads each column's real minimum width off the first body row before the
 * browser paints. Those natural widths are then scaled by one common ratio
 * (the container's real width over their sum) so they fill the container
 * exactly, each gaining space in proportion to its own real size rather than
 * the browser's own stretch heuristics — the last column absorbs the
 * rounding remainder, so the total always matches the container exactly
 * (never a stray few px of unwanted scroll). A column too far below its
 * `min-width` keeps the smaller, honest share only when the container is
 * actually narrower than that sum — only then is a real horizontal scroll
 * both needed and shown, rather than compressing a column illegibly.
 * `scroll.x` is turned back on, now as that container width (or the natural
 * sum, if there was nothing to fill) — both renders settle within one paint,
 * so there's no visible flash on mount. Remeasures only when `measureKey`
 * changes (pass something that captures a real content-shape change, e.g.
 * `data.length` or a hash of what's shown — not `data` itself, since a new
 * array reference every render would remeasure constantly for no reason).
 *
 * Owns `width` outright: pass columns with no `width` of their own (a stale
 * one would bias the very measurement it's meant to replace), and the hook
 * fills it in once real widths are known.
 *
 * Needs the table's own row count and shape to match `columns` one-to-one:
 * does not yet account for a selection or expand column antd adds beside it.
 * Wrap the `Table` in a plain `<div ref={containerRef}>` to use it.
 *
 * Several differently-rendered `Table`s that must share one column model (a
 * grouped table rendered as one `<Table>` per group, say) can't each call
 * this hook — one hidden instance measures instead, fed every group's rows
 * flattened together so a column's width reflects the real max across all
 * of them, and `widths` (not just `columns`) is exposed so every group's own
 * `columns` can have that same array applied via `withEvenColumnSpacing`.
 */
export function useEvenColumnSpacing<RecordType>(
  columns: ColumnsType<RecordType>,
  measureKey: unknown
): {
  columns: ColumnsType<RecordType>;
  widths: number[] | null;
  scrollX: number | 'max-content' | undefined;
  tableLayout: 'auto' | undefined;
  containerRef: RefObject<HTMLDivElement | null>;
} {
  const containerRef = useRef<HTMLDivElement>(null);
  const [widths, setWidths] = useState<number[] | null>(null);

  // A real content-shape change invalidates the last measurement.
  useLayoutEffect(() => {
    setWidths(null);
  }, [measureKey]);

  // Runs after every commit, including the reset above's: a no-op once
  // `widths` is already set for this shape, so the only real work happens
  // right after a reset, while the table is still rendering unmeasured
  // (tableLayout="auto", no width, scroll.x "max-content" so nothing
  // stretches yet). No dependency array on purpose — it has to see every
  // commit, not just ones where some specific value changed, and the
  // `widths !== null` guard is what keeps it from looping.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useLayoutEffect(() => {
    if (widths !== null) return;
    const container = containerRef.current;
    const row = container?.querySelector('tbody tr');
    if (!container || !row) return;
    const cells = Array.from(row.children) as HTMLElement[];
    if (cells.length !== columns.length) return;

    const natural = cells.map(cell => cell.getBoundingClientRect().width);
    const naturalSum = natural.reduce((sum, w) => sum + w, 0);
    const containerWidth = container.getBoundingClientRect().width;

    if (containerWidth <= naturalSum || naturalSum === 0) {
      setWidths(natural.map(w => Math.ceil(w)));
      return;
    }

    // Scale every column up by the same ratio so the real content-width
    // proportions are kept, then let only the last column absorb whatever
    // rounding leaves over — every other column's own share is rounded down,
    // so the sum of all of them never overshoots the container width.
    const scale = containerWidth / naturalSum;
    const scaled = natural.map(w => Math.floor(w * scale));
    const scaledSum = scaled.reduce((sum, w) => sum + w, 0);
    scaled[scaled.length - 1] += Math.floor(containerWidth) - scaledSum;
    setWidths(scaled);
  });

  const measuredColumns = useMemo(() => {
    if (!widths) return columns.map(col => ({ ...col, width: undefined }));
    return columns.map((col, i) => ({ ...col, width: widths[i] }));
  }, [columns, widths]);

  return {
    columns: measuredColumns,
    widths,
    scrollX: widths ? widths.reduce((sum, w) => sum + w, 0) : 'max-content',
    tableLayout: widths ? undefined : 'auto',
    containerRef,
  };
}

/**
 * Applies one hook's measured `widths` to another, differently-labeled
 * `columns` array of the same shape — for a group of `Table`s that must all
 * share one column model but can't each call the hook (see above).
 */
export function withEvenColumnSpacing<RecordType>(
  columns: ColumnsType<RecordType>,
  widths: number[] | null
): ColumnsType<RecordType> {
  if (!widths) return columns.map(col => ({ ...col, width: undefined }));
  return columns.map((col, i) => ({ ...col, width: widths[i] }));
}
