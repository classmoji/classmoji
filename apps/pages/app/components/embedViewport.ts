/**
 * The slice of this (tall, `autoHeight`) document that is currently inside
 * the browser's viewport, in this document's own pixel coordinates — see
 * `parseViewportMessage` in `routes/$classroomSlug/embedBridge.ts`, which is
 * this module's one caller.
 *
 * Published as CSS custom properties on the root element, not React state:
 * the host posts this on every scroll tick (already rAF-throttled on its
 * side), and routing it through `useState` would re-render the whole
 * embedded route tree once per tick — layout, outlet context, page route,
 * every floating control's ancestors — which is what made the first version
 * of this feel stuttery under a fast scroll. A CSS variable update is a
 * style recalc, not a React render, and it reaches anything that reads it —
 * our own floating toolbar, the comments panel (sized between the top and
 * bottom variables rather than anchored to one edge), and the toast
 * container's library CSS we don't control a ref for (see tailwind.css's
 * `--toastify-toast-top` override).
 *
 * No CSS transition on `top` here, on purpose: a consumer tried one (to
 * smooth the one-tick jitter between the host's `scroll` listener and this
 * postMessage hop, visible at the tail of a slow momentum scroll) and it
 * made fast, sustained scrolling far worse. A value arrives roughly every
 * paint; a transition retargets toward each new one from wherever it
 * currently sits, so under continuous fast scrolling the target keeps
 * moving ahead of it faster than it can converge — the lag compounds for as
 * long as the scroll continues, instead of staying bounded to one tick, and
 * reads as the floating controls freezing (or scrolling clean off screen)
 * until the scroll settles enough for the transition to catch up. An
 * instant jump has a worse best case (that one-tick jitter) but a far
 * better worst case (no compounding), which matters more.
 */
export interface ViewportSlice {
  visibleTop: number;
  visibleBottom: number;
}

export function publishViewportSlice(slice: ViewportSlice): void {
  if (typeof document === 'undefined') return;
  const root = document.documentElement.style;
  root.setProperty('--embed-viewport-top', `${slice.visibleTop}px`);
  root.setProperty('--embed-viewport-bottom', `${slice.visibleBottom}px`);
  root.setProperty(
    '--embed-viewport-center',
    `${(slice.visibleTop + slice.visibleBottom) / 2}px`
  );
}
