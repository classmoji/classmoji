import { useId, useLayoutEffect, useRef, type ReactNode } from 'react';

/**
 * Classmoji's own small hover/focus label: dark, rounded, this app's own font
 * (the browser's native `title` tooltip uses the OS's UI font and chrome, and
 * nothing here can style it) — CSS-only, no positioning library, so it never
 * jumps after the trigger's first paint. `group/tip` scopes the hover/focus
 * trigger to THIS wrapper, so a tooltip nested inside another hoverable
 * element (a button inside a toolbar) never answers to the wrong hover.
 *
 * For a status pill that is plain text, not a control (`SyncStatusIndicator`,
 * the "Saved"/"Saved to GitHub" labels): those already carry their own
 * `role="status"`/visible text for screen readers, so this is a sighted-only
 * supplement, not a replacement for an accessible name.
 */
export function Tooltip({
  label,
  children,
  side = 'bottom',
  align = 'center',
  className = '',
}: {
  label: string;
  children: ReactNode;
  /** Which way the label opens. Bottom fits a top toolbar's pills (the common case). */
  side?: 'top' | 'bottom';
  /**
   * Horizontal anchor of the bubble (the arrow stays centered under the
   * trigger either way — small enough it's never the one at risk). 'center'
   * (the default) centers a 220px-wide bubble under the trigger, which runs
   * it past the edge of the viewport — widening the page with a horizontal
   * scrollbar neither narrower nor further right could ever actually show —
   * for a trigger that sits near the window's right edge, such as a status
   * pill in a right-aligned toolbar. 'end' anchors the bubble's own right
   * edge to the trigger's instead, so it only ever grows further left, into
   * room that trigger already has.
   */
  align?: 'center' | 'end';
  className?: string;
}) {
  const id = useId();
  const bubbleRef = useRef<HTMLSpanElement>(null);
  // `w-max` sizes the bubble to its natural single-line width, capped at
  // 250px — right for the common single-line case, but CSS has no
  // intrinsic-sizing keyword for "fit my own width to my post-wrap
  // content": `max-content` is defined on the UNWRAPPED text, so once it
  // exceeds the cap the box just sits at the full 250px even though the
  // widest wrapped line needs less (table/shrink-to-fit don't help either —
  // tried, and reverted: both size against the containing block, which
  // here is the trigger's own small wrapper, and collapse to min-content,
  // i.e. one word per line). So: measure the actual rendered line widths
  // after layout and pin `width` to the widest one, but only once wrapping
  // has genuinely happened (more than one line) — a single-line label is
  // untouched and keeps relying on `w-max` alone.
  useLayoutEffect(() => {
    const el = bubbleRef.current;
    const text = el?.firstChild;
    if (!el || !text) return;
    const range = document.createRange();
    range.selectNodeContents(text);
    const lines = range.getClientRects();
    if (lines.length <= 1) {
      el.style.width = '';
      return;
    }
    let maxLine = 0;
    for (const rect of lines) maxLine = Math.max(maxLine, rect.width);
    const cs = getComputedStyle(el);
    const extra =
      parseFloat(cs.paddingLeft) +
      parseFloat(cs.paddingRight) +
      parseFloat(cs.borderLeftWidth) +
      parseFloat(cs.borderRightWidth);
    el.style.width = `${Math.ceil(maxLine + extra)}px`;
  }, [label]);
  // antd's own Tooltip values (read live off its injected `.ant-tooltip`/
  // `.ant-tooltip-inner`/`.ant-tooltip-arrow` rules), copied exactly rather
  // than approximated, since antd's is the tooltip this app's tooltip is
  // meant to be indistinguishable from: background rgba(20,21,26,.85) (dark
  // mode: antd's own Tooltip token, #404040), border-radius 6px, padding
  // 6px/8px, 14px/1.57143 Mona Sans, that triple box-shadow, max-width
  // 250px — and the arrow is antd's actual rounded-teardrop `clip-path`
  // shape (a plain rotated square reads as a visibly different tooltip
  // style up close), flush against the bubble exactly as antd's is (an
  // `.ant-tooltip-arrow` sits at `translateY(-100%)` off the tooltip body's
  // own top edge: zero gap between arrow and bubble).
  const bg = 'bg-[rgba(20,21,26,0.85)] dark:bg-[#404040]';
  return (
    <span className={`group/tip relative inline-flex ${className}`}>
      <span aria-describedby={id}>{children}</span>
      {/* 16x16, like antd's own arrow box: the visible teardrop only fills its
          bottom half, so the box must sit with that half flush against the
          bubble's near edge, not level with it — `top` is offset by the
          box's own 16px height, same as antd's `translateY(±100%)` off the
          tooltip body's edge. 'top' additionally rotates 180° (about the
          box's center, so its position is unaffected) to point the same
          half the other way. */}
      <span
        aria-hidden
        className={`pointer-events-none absolute left-1/2 z-[1200] h-4 w-4 -translate-x-1/2 overflow-hidden opacity-0 transition-opacity delay-300 duration-150 group-hover/tip:opacity-100 group-hover/tip:delay-300 group-focus-within/tip:opacity-100 ${
          side === 'bottom' ? 'top-[calc(100%-10px)]' : 'top-[-6px] rotate-180'
        }`}
      >
        <span
          className={`absolute bottom-0 left-0 h-2 w-4 ${bg}`}
          style={{
            clipPath:
              'path("M 0 8 A 4 4 0 0 0 2.82843 6.82843 L 6.58579 3.07107 A 2 2 0 0 1 9.41421 3.07107 L 13.1716 6.82843 A 4 4 0 0 0 16 8 Z")',
          }}
        />
      </span>
      <span
        ref={bubbleRef}
        id={id}
        role="tooltip"
        className={`pointer-events-none absolute z-[1200] w-max max-w-[250px] min-w-[28px] rounded-md ${bg} px-2 py-1.5 text-left text-sm font-normal leading-[1.57143] text-white opacity-0 shadow-[0_6px_16px_0_rgba(0,0,0,0.08),0_3px_6px_-4px_rgba(0,0,0,0.12),0_9px_28px_8px_rgba(0,0,0,0.05)] transition-opacity delay-300 duration-150 group-hover/tip:opacity-100 group-hover/tip:delay-300 group-focus-within/tip:opacity-100 ${
          align === 'end' ? 'right-0' : 'left-1/2 -translate-x-1/2'
        } ${side === 'bottom' ? 'top-[calc(100%+6px)]' : 'bottom-[calc(100%+6px)]'}`}
      >
        {label}
      </span>
    </span>
  );
}
