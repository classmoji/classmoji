import { createContext, useContext } from 'react';

/**
 * The classroom layout's answer to a navigation inside an embedded reader's
 * frame (another page, the Lexicon page, a deck, or back from one): the
 * reader's top (`top`) is scrolled into view in the layout's scroll box, and
 * in a Canvas frame Canvas's page is brought to the frame's top as an in-app
 * navigation does (`CanvasFrameFit.navigated`). Outside the layout it does
 * nothing.
 */
export const ReaderNavigatedContext = createContext<(top: HTMLElement | null) => void>(() => {});

export const useReaderNavigated = () => useContext(ReaderNavigatedContext);

/** The room left above the reader's top when it is scrolled into view: its breadcrumb's. */
export const READER_TOP_ROOM = 64;

/**
 * Scrolls `box` up so that `top`, with `room` above it, is in view when the
 * box is scrolled past that point; never scrolls it down.
 */
export function scrollReaderTopIntoView(
  box: HTMLElement,
  top: HTMLElement,
  room: number = READER_TOP_ROOM
): void {
  const offset = top.getBoundingClientRect().top - box.getBoundingClientRect().top + box.scrollTop;
  const target = Math.max(0, Math.floor(offset - room));
  if (box.scrollTop > target) box.scrollTop = target;
}
