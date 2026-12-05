/**
 * Browser entry for the unit suite's editor harness (`editorHarness.ts`): the
 * real `PageEditor`, alone on a page, optionally bound to a local Yjs
 * document (live editing). `window.__rerender()` re-renders its parent, the
 * way any state change in the page route does; with live editing, so does
 * every awareness change, as in the real route.
 */
import { useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import * as Y from 'yjs';
import { Awareness } from 'y-protocols/awareness';
import { pageContentToYDoc } from '@classmoji/page-schema/server';

import PageEditor from '~/components/editor/PageEditor.tsx';

const text = (t: string) => [{ type: 'text', text: t, styles: {} }];
const blocks = [
  {
    id: 'a',
    type: 'paragraph',
    props: {},
    content: text('Double click a word in this sentence.'),
    children: [],
  },
  {
    id: 'b',
    type: 'paragraph',
    // Not left-aligned, so "Align text left" has something to change.
    props: { textAlignment: 'right' },
    content: text('Another paragraph with more text.'),
    children: [],
  },
];

const live = new URLSearchParams(location.search).get('collab') === '1';
const collab = live
  ? (() => {
      const doc = pageContentToYDoc({ blocks } as never) as Y.Doc;
      return {
        doc,
        provider: { awareness: new Awareness(doc) },
        user: { id: 'u1', name: 'Tester', color: '#1f883d' },
      };
    })()
  : null;

function Page() {
  const [renders, setRenders] = useState(0);
  (window as unknown as { __rerender: () => void }).__rerender = () => setRenders(n => n + 1);
  // With live editing the page route re-renders the editor on every awareness
  // change (the collab session's peers, `useCollabSession`): the cursor moves,
  // and focus leaving the editor clears it. The harness does the same.
  const [, setAwarenessChanges] = useState(0);
  useEffect(() => {
    const awareness = collab?.provider.awareness;
    if (!awareness) return;
    const onChange = () => setAwarenessChanges(n => n + 1);
    awareness.on('change', onChange);
    return () => awareness.off('change', onChange);
  }, []);
  return (
    <div className="site-article" style={{ width: 700, padding: 40 }} data-renders={renders}>
      <PageEditor
        initialContent={live ? null : blocks}
        pageId="page-1"
        darkMode={false}
        collab={collab as never}
      />
    </div>
  );
}

createRoot(document.getElementById('root')!).render(<Page />);
(window as unknown as { __ready: boolean }).__ready = true;
