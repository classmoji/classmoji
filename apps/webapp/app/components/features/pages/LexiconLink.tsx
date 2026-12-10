import { IconBook } from '@tabler/icons-react';

import { lexiconPageUrl } from './pageLinks';

/**
 * The "Lexicon" link of the pages views (student and staff): the class's
 * Lexicon page in the pages app, in a new tab, as the other links into the
 * pages app open (CommonLayout's `usePagesFromParam` adds where it came from).
 * Its loader decides whether it is drawn (the class has at least one term).
 */
export default function LexiconLink({
  pagesUrl,
  classSlug,
}: {
  pagesUrl: string;
  classSlug: string;
}) {
  return (
    <a
      href={lexiconPageUrl(pagesUrl, classSlug)}
      target="_blank"
      rel="noreferrer"
      data-cm-lexicon-link=""
      className="inline-flex shrink-0 items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-sm font-medium text-ink-2! ring-1 ring-line hover:bg-panel-hover hover:text-ink-1!"
    >
      <IconBook size={16} strokeWidth={1.75} aria-hidden="true" />
      Lexicon
    </a>
  );
}
