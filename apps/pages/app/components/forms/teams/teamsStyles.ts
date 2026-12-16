/**
 * Setup's "landed here" highlight (a Can't-solve deep-link scrolled to this
 * row or card): the same two color pairs, reused by every row/card component
 * that can be a deep-link target (`data-highlight` set true), so retheming
 * the indicator means editing one place instead of each call site by hand.
 */

export const HIGHLIGHT_RING_CLASS =
  'data-[highlight=true]:ring-2 data-[highlight=true]:ring-gray-400 dark:data-[highlight=true]:ring-neutral-500';

export const HIGHLIGHT_BG_CLASS =
  'data-[highlight=true]:bg-gray-100 dark:data-[highlight=true]:bg-gray-800/40';
