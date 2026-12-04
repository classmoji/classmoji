import type { ReactNode } from 'react';

const mainRowClass = 'flex items-center gap-1.5';
const extraRowClass = 'mt-0.5';

/**
 * Renders `extra` twice — once as an invisible mirror above `main`, once for
 * real below it — so `main` stays centered on the row's true vertical
 * midpoint whether or not `extra` is present, and however tall it is.
 * Requires `vertical-align: middle` on the enclosing cell (or its row).
 */
export const CenteredCell = ({ main, extra }: { main: ReactNode; extra?: ReactNode }) => (
  <div className="min-w-0">
    <div aria-hidden="true" className={`invisible ${extraRowClass}`}>
      {extra}
    </div>
    <div className={mainRowClass}>{main}</div>
    <div className={extraRowClass}>{extra}</div>
  </div>
);
