import { useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { RefObject } from 'react';
import type { ColumnsType } from 'antd/es/table';

/**
 * Measures each column's real content width once, then hands back explicit
 * per-column widths plus a matching `scroll.x`, so antd's own stretch-to-fill
 * behavior (every column's rendered width scaled by the same ratio when the
 * card is wider than `scroll.x`) spreads the extra space in proportion to
 * what each column's content actually needs — not a hand-guessed number.
 *
 * How: render once with `tableLayout="auto"`, no `width` on any column and no
 * `scroll.x`, so the browser's own table-layout algorithm sizes every `<td>`
 * to its true content. A `useLayoutEffect` reads those widths off the first
 * body row before the browser paints, then a width is set per column and
 * `scroll.x` is turned back on — both renders settle within one paint, so
 * there's no visible flash on mount. Remeasures only when `measureKey`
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
 */
export function useEvenColumnWidths<RecordType>(
  columns: ColumnsType<RecordType>,
  measureKey: unknown
): {
  columns: ColumnsType<RecordType>;
  scrollX: number | undefined;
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
  // (tableLayout="auto", no width). No dependency array on purpose — it has
  // to see every commit, not just ones where some specific value changed,
  // and the `widths !== null` guard is what keeps it from looping.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useLayoutEffect(() => {
    if (widths !== null) return;
    const row = containerRef.current?.querySelector('tbody tr');
    if (!row) return;
    const cells = Array.from(row.children) as HTMLElement[];
    if (cells.length !== columns.length) return;
    setWidths(cells.map(cell => Math.ceil(cell.getBoundingClientRect().width)));
  });

  const measuredColumns = useMemo(() => {
    if (!widths) return columns.map(col => ({ ...col, width: undefined }));
    return columns.map((col, i) => ({ ...col, width: widths[i] }));
  }, [columns, widths]);

  return {
    columns: measuredColumns,
    scrollX: widths ? widths.reduce((sum, w) => sum + w, 0) : undefined,
    tableLayout: widths ? undefined : 'auto',
    containerRef,
  };
}
