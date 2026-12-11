import type { HTMLAttributes } from 'react';

export type PillHue = 'neutral' | 'honey' | 'mint' | 'amber' | 'rose' | 'indigo' | 'orchid';

interface PillProps extends HTMLAttributes<HTMLSpanElement> {
  hue: PillHue;
}

/**
 * The app's one badge shape, for every status, role, type and count label:
 * `@classmoji/ui-components`' Pill, whose stylesheet this app cannot load. The
 * look is `.cm-pill` in app/styles/tailwind.css.
 */
export function Pill({ hue, className = '', ...rest }: PillProps) {
  return <span className={`cm-pill cm-pill-${hue} ${className}`.trim()} {...rest} />;
}
