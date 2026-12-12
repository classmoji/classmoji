import { useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { RefObject } from 'react';
import type { ColumnsType } from 'antd/es/table';

/**
 * Not "give every column the same width" — a table's columns rarely hold
 * comparable content, so equal widths would leave a tiny pill with acres of
 * trailing space next to a column that's packed edge to edge. The actual
 * goal: every column keeps its own real (content-driven) width, and the
 * table still spans edge to edge, by handing any surplus beyond that out as
 * one equal number of extra pixels per column — not a multiplicative scale,
 * which would hand a wide column (a row of buttons, say) far more absolute
 * blank space than a narrow one and read as uneven gaps even though the
 * ratio was "fair".
 *
 * A name/title column is different: its content length varies by row and by
 * classroom in a way no single render's measurement should drive the whole
 * table's layout around, so give it its own explicit `width` in the column
 * def passed in (a generous, steady pixel budget, with the cell's own
 * content truncating with an ellipsis past it) rather than leaving it to be
 * measured. The hook treats any column that already carries an explicit
 * `width` as pinned: it keeps exactly that width, is left out of the
 * measuring pass and the natural-content sum, and gets none of the handed-
 * out surplus — only the unpinned columns are measured and evened out, into
 * whatever width is left after every pinned column's own share.
 *
 * How: render once with `tableLayout="auto"`, no `width` on any unpinned
 * column and `scroll={{ x: 'max-content' }}` — not simply no `scroll` at
 * all, which lets the browser's table-layout algorithm stretch the table to
 * fill its container DURING the very measurement meant to be neutral,
 * pooling most of that stretch into whichever column's content is most
 * elastic rather than leaving it to be handed out evenly after. `max-
 * content` keeps the table at its true, unstretched natural width while a
 * `useLayoutEffect` reads each unpinned column's real minimum width off the
 * first body row before the browser paints. The container's width, minus
 * every pinned column's own width, minus that natural sum, is the surplus;
 * split it into one equal share per unpinned column (the last absorbing the
 * rounding remainder, so the total always matches the container exactly —
 * never a stray few px of unwanted scroll) and add it on top of each
 * unpinned column's own natural width. An unpinned column too far below its
 * natural share keeps that smaller, honest width only when the container is
 * actually narrower than pinned-plus-natural — only then is a real
 * horizontal scroll both needed and shown, rather than compressing a column
 * illegibly (give the first column `fixed: 'left'` in the caller's own
 * column def so it stays in view while the rest of the table scrolls, same
 * as any other antd fixed column).
 * `scroll.x` is turned back on, now as that container width (or pinned-
 * plus-natural, if there was nothing to fill) — both renders settle within
 * one paint, so there's no visible flash on mount. Remeasures only when
 * `measureKey` changes (pass something that captures a real content-shape
 * change, e.g. `data.length` or a hash of what's shown — not `data` itself,
 * since a new array reference every render would remeasure constantly for
 * no reason).
 *
 * Owns `width` outright for every unpinned column: pass no `width` on one
 * meant to be measured (a stale one would bias the very measurement it's
 * meant to replace), and the hook fills it in once real widths are known.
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

    // A column that already named its own (numeric) width is pinned: kept
    // exactly as given, left out of the natural measurement and the surplus
    // split below.
    const pinned = columns.map(col => (typeof col.width === 'number' ? col.width : null));
    const rendered = cells.map(cell => cell.getBoundingClientRect().width);
    const unpinnedIdx = pinned.map((p, i) => i).filter(i => pinned[i] === null);
    const natural = unpinnedIdx.map(i => rendered[i]);
    const naturalSum = natural.reduce((sum, w) => sum + w, 0);
    const pinnedSum = pinned.reduce<number>((sum, p) => sum + (p ?? 0), 0);
    const containerWidth = container.getBoundingClientRect().width;
    const availableForRest = containerWidth - pinnedSum;

    if (availableForRest <= naturalSum || natural.length === 0) {
      setWidths(pinned.map((p, i) => p ?? Math.ceil(rendered[i])));
      return;
    }

    // Hand out the surplus beyond the natural sum as one equal number of
    // extra pixels per unpinned column, on top of its own natural width —
    // every column's blank space grows by the same amount, rather than each
    // column's share of a common scale factor, which would make a wide
    // column's blank space grow far more than a narrow one's in absolute
    // terms. The last unpinned column absorbs the rounding remainder, so
    // the total always matches the container width exactly.
    const surplus = availableForRest - naturalSum;
    const share = Math.floor(surplus / natural.length);
    const widenedNatural = natural.map(w => Math.floor(w) + share);
    const widenedNaturalSum = widenedNatural.reduce((sum, w) => sum + w, 0);
    widenedNatural[widenedNatural.length - 1] += Math.floor(availableForRest) - widenedNaturalSum;

    setWidths(
      pinned.map((p, i) => {
        if (p !== null) return p;
        return widenedNatural[unpinnedIdx.indexOf(i)];
      })
    );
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
