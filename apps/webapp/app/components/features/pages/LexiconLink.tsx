import { useEffect, useState } from 'react';
import { useRouteLoaderData } from 'react-router';
import { IconBook } from '@tabler/icons-react';

import { linksStayInFrame } from './linksStayInFrame';
import { lexiconPageUrl } from './pageLinks';
import { usePagePeek } from './PagePeekProvider';

const CLASS_NAME =
  'inline-flex shrink-0 items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-sm font-medium text-ink-2! ring-1 ring-line hover:bg-panel-hover hover:text-ink-1!';

/**
 * The "Lexicon" link of the pages views (student and staff): the class's
 * Lexicon page in the pages app, in a new tab, as the other links into the
 * pages app open (CommonLayout's `usePagesFromParam` adds where it came from).
 * Its loader decides whether it is drawn (the class has at least one term).
 * `roleCeiling` is the view's own (the student or assistant view), as its
 * docked reader carries.
 *
 * Inside the LMS page in a launch session whose links stay in its frame
 * (`linksStayInFrame`: a Canvas launch session), a new tab would be signed
 * out, and the kept link would replace the class with a bare Lexicon page.
 * There, in a view with the peek drawer, it is a button that opens the
 * Lexicon in the drawer, so the class stays around it. Decided after mount,
 * so the first render matches the server's.
 */
export default function LexiconLink({
  pagesUrl,
  classSlug,
  roleCeiling,
}: {
  pagesUrl: string;
  classSlug: string;
  roleCeiling?: 'ASSISTANT' | 'STUDENT';
}) {
  const peek = usePagePeek();
  const rootData = useRouteLoaderData('root') as { keepInFrame?: unknown } | undefined;
  const keepInFrame = rootData?.keepInFrame;
  const keepKey = Array.isArray(keepInFrame) ? keepInFrame.join(' ') : '';
  const [inDrawer, setInDrawer] = useState(false);
  useEffect(() => {
    setInDrawer(keepKey !== '' && linksStayInFrame(keepKey.split(' ')));
  }, [keepKey]);

  const content = (
    <>
      <IconBook size={16} strokeWidth={1.75} aria-hidden="true" />
      Lexicon
    </>
  );

  if (inDrawer && peek) {
    return (
      <button
        type="button"
        onClick={() => peek.openLexicon(roleCeiling)}
        data-cm-lexicon-link=""
        className={`${CLASS_NAME} cursor-pointer`}
      >
        {content}
      </button>
    );
  }

  return (
    <a
      href={lexiconPageUrl(pagesUrl, classSlug, roleCeiling)}
      target="_blank"
      rel="noreferrer"
      data-cm-lexicon-link=""
      className={CLASS_NAME}
    >
      {content}
    </a>
  );
}
