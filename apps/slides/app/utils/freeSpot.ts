/**
 * Where a wide new block goes on a slide that may already hold something.
 * All numbers are slide pixels from the slide's own top left corner, as an
 * `.sl-block` stores them. Imports nothing: its tests run it in a browser.
 */

export interface Spot {
  left: number;
  top: number;
  width: number;
  height: number;
}

/** The part of a slide's height something takes up. */
export interface Taken {
  top: number;
  bottom: number;
}

/** Where it goes on a slide with nothing in the way: under a heading. */
export const DEFAULT_SPOT: Spot = { left: 30, top: 100, width: 900, height: 500 };
const GAP = 20;
const LOWEST = 700 - GAP;
/** An exercise draws no lower than about 355: in a lower block it would reach past the slide. */
const MIN_HEIGHT = 360;
/**
 * A code block in the slide's text is higher when read than when edited: its
 * highlighting, left out of the editor, comes with padding.
 */
const HIGHLIGHT_PADDING = 40;
/** What shows without a word of text. */
const PICTURE = 'img, video, audio, iframe, .iframe-wrapper, svg, canvas, table, hr, .sl-block';

/**
 * The highest free band that has room for the default height, else the
 * tallest one. When none is high enough, the foot of the slide, where it
 * covers the least.
 */
export function freeSpot(taken: Taken[]): Spot {
  const bands: Taken[] = [];
  let from = DEFAULT_SPOT.top;
  for (const { top, bottom } of [...taken].sort((a, b) => a.top - b.top)) {
    if (top - GAP > from) bands.push({ top: from, bottom: Math.min(top - GAP, LOWEST) });
    from = Math.max(from, bottom + GAP);
  }
  bands.push({ top: from, bottom: LOWEST });

  let best = { top: 0, height: 0 };
  for (const band of bands) {
    const height = Math.min(DEFAULT_SPOT.height, band.bottom - band.top);
    if (height > best.height) best = { top: band.top, height };
  }
  if (best.height < MIN_HEIGHT) best = { top: LOWEST - MIN_HEIGHT, height: MIN_HEIGHT };
  return { ...DEFAULT_SPOT, top: Math.ceil(best.top), height: Math.floor(best.height) };
}

/** What a slide on screen, at whatever scale, holds. */
export function takenOn(section: HTMLElement): Taken[] {
  const origin = section.getBoundingClientRect();
  const scale = origin.width / section.offsetWidth || 1;
  const taken: Taken[] = [];

  const measure = (parent: Element): void => {
    let grown = 0;
    for (const node of parent.childNodes) {
      // The columns of a layout are as high as the slide, whatever is in them.
      if (node instanceof HTMLDivElement && parent.matches('[class*="slide-layout-"]')) {
        if (!node.matches('.sl-block')) {
          measure(node);
          continue;
        }
      }
      const range = document.createRange();
      range.selectNode(node);
      const box = (node instanceof Element ? node : range).getBoundingClientRect();
      if (!box.width || !box.height) continue;
      const isBlock = node instanceof Element && node.matches('.sl-block');
      const top = (box.top - origin.top) / scale + (isBlock ? 0 : grown);
      if (node instanceof Element && !isBlock) {
        // An empty paragraph is only somewhere to type.
        const empty = !node.textContent?.trim();
        if (empty && !node.matches(PICTURE) && !node.querySelector(PICTURE)) continue;
        grown +=
          (node.matches('pre') ? 1 : node.querySelectorAll('pre').length) * HIGHLIGHT_PADDING;
      }
      const bottom = (box.bottom - origin.top) / scale + (isBlock ? 0 : grown);
      taken.push({ top, bottom });
    }
  };
  measure(section);
  return taken;
}
