import type { ReactNode } from 'react';

const mainRowClass = 'flex items-center gap-1.5';
const extraRowClass = 'mt-0.5';

/**
 * Stacks `main` above `extra` as one block; requires `vertical-align: middle`
 * on the enclosing cell (or its row) to center that block as a whole, so a
 * row with a caption sits a little lower than one without.
 */
export const CenteredCell = ({ main, extra }: { main: ReactNode; extra?: ReactNode }) => (
  <div className="min-w-0">
    <div className={mainRowClass}>{main}</div>
    {extra && <div className={extraRowClass}>{extra}</div>}
  </div>
);
