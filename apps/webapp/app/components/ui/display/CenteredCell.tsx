import type { ReactNode } from 'react';

const mainRowClass = 'flex items-center gap-1.5';
// `flex`, not a plain block: a caption that is bare text (no wrapping flex
// div of its own) would otherwise inherit this row's ambient 22px line-height
// as an invisible "strut" on the wrapping div, inflating it well past the
// caption's own ~16px line box and reading as extra space above/below the
// text that no margin or padding accounts for. A flex container sizes to
// its children's real content instead, so this still gives any caller's
// already-flex `extra` content (an icon-spacer row, say) the same look.
const extraRowClass = 'mt-0.5 flex';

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
