import { forwardRef } from 'react';
import type { HTMLAttributes, ReactNode, CSSProperties } from 'react';

export interface PanelProps extends HTMLAttributes<HTMLDivElement> {
  children?: ReactNode;
  className?: string;
  /** Optional padding override, applied via inline style. */
  padding?: number | string;
  /** Adds the shared --shadow-card token, for a panel floating over other content. */
  elevated?: boolean;
  /** The element to render as. Default 'div'; 'section'/'aside' for a landmark-worthy surface. */
  as?: 'div' | 'section' | 'aside';
}

/**
 * The shared "resting surface" look: rounded corners, a token-backed
 * background and ring. Uses Tailwind arbitrary-value classes against the raw
 * CSS custom properties (not the theme-registered `bg-panel`/`ring-line`
 * utilities), so it renders correctly in apps that only load tokens.css,
 * like apps/slides.
 */
export const Panel = forwardRef<HTMLElement, PanelProps>(function Panel(
  { children, className, padding, elevated, as: Tag = 'div', style, ...rest },
  ref
) {
  const mergedStyle: CSSProperties | undefined =
    padding !== undefined ? { padding, ...style } : style;
  const classes = [
    'rounded-2xl bg-[var(--panel)] ring-1 ring-[var(--line)]',
    elevated ? 'shadow-[var(--shadow-card)]' : '',
    className ?? '',
  ]
    .filter(Boolean)
    .join(' ');
  return (
    <Tag ref={ref as never} className={classes} style={mergedStyle} {...rest}>
      {children}
    </Tag>
  );
});

Panel.displayName = 'Panel';
