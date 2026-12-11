/**
 * The page outline's model: the H1, H2 and H3 headings of a page, in order.
 *
 * Pure so it is unit-tested without a browser: the component reads the raw
 * facts off the DOM (`readHeadings`) and this keeps what the menu shows.
 */

export interface RawHeading {
  /** The block id (`data-id`), or null for a heading without one. */
  id: string | null;
  /** BlockNote omits `data-level` for its default level, 1. */
  levelAttr: string | null;
  text: string;
}

export interface OutlineItem {
  /** Where the heading sits in the list that was read, to find its element again. */
  index: number;
  id: string;
  level: 1 | 2 | 3;
  text: string;
}

/** H1 to H3 only, with the text trimmed; a heading with no text or no id is left out. */
export function toOutline(raw: RawHeading[]): OutlineItem[] {
  const items: OutlineItem[] = [];
  for (const [index, heading] of raw.entries()) {
    const level = heading.levelAttr == null ? 1 : Number(heading.levelAttr);
    if (level !== 1 && level !== 2 && level !== 3) continue;
    const text = heading.text.replace(/\s+/g, ' ').trim();
    if (!text || !heading.id) continue;
    items.push({ index, id: heading.id, level, text });
  }
  return items;
}

/** Whether two outlines show the same thing, so a keystroke elsewhere does not re-render the menu. */
export function sameOutline(a: OutlineItem[], b: OutlineItem[]): boolean {
  return (
    a.length === b.length &&
    a.every(
      (item, i) => item.id === b[i].id && item.level === b[i].level && item.text === b[i].text
    )
  );
}

/**
 * The heading the reader is "in": the last one whose top is at or above `line`
 * (a position from the top of the viewport), else the first. `tops` is in
 * document order. At the very bottom of the page it is the last heading: a short
 * final section never gets its top up to the line, and would never be current.
 */
export function activeIndex(tops: number[], line: number, atBottom = false): number {
  if (atBottom && tops.length > 0) return tops.length - 1;
  let active = 0;
  for (let i = 0; i < tops.length; i++) {
    if (tops[i] <= line) active = i;
    else break;
  }
  return active;
}
