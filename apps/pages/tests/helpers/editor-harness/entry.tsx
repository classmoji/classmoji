/**
 * Browser entry for the unit suite's editor harness (`editorHarness.ts`): the
 * real `PageEditor`, alone on a page, optionally bound to a local Yjs
 * document (live editing). `window.__rerender()` re-renders its parent, the
 * way any state change in the page route does; with live editing, so does
 * every awareness change, as in the real route. `window.__remoteCaret(n)`
 * puts a collaborator's caret at character `n` of the first paragraph, the
 * awareness update a peer's caret move delivers; `window.__remoteSetAttribute`
 * changes a block's attribute in the live document as a peer's update would,
 * and `window.__liveAttributes` reads them back. `window.__recoverUnknownTerms`
 * is the editor's answer to a save refused for a term mark.
 *
 * The document is the default below, or the blocks a spec passes in the
 * `blocks` query parameter (JSON).
 */
import { useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import * as Y from 'yjs';
import { Awareness, applyAwarenessUpdate, encodeAwarenessUpdate } from 'y-protocols/awareness';
import { FRAGMENT } from '@classmoji/page-schema/constants';
import { pageContentToYDoc } from '@classmoji/page-schema/server';

import PageEditor, { type PageEditorHandle } from '~/components/editor/PageEditor.tsx';
import type { EditorLexicon } from '~/components/lexicon/types.ts';

const params = new URLSearchParams(location.search);
const text = (t: string) => [{ type: 'text', text: t, styles: {} }];
const defaultBlocks = [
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
const blocks: unknown[] = params.has('blocks') ? JSON.parse(params.get('blocks')!) : defaultBlocks;
// The class's lexicon, as the editor's loader hands it (the `lexicon` parameter, JSON).
const lexicon: EditorLexicon | null = params.has('lexicon')
  ? (JSON.parse(params.get('lexicon')!) as EditorLexicon)
  : null;

const live = params.get('collab') === '1';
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

if (collab) {
  // A second client's awareness, as a peer's provider would relay it.
  const peer = new Awareness(new Y.Doc());
  peer.setLocalStateField('user', { id: 'u2', name: 'Peer', color: '#cf222e' });
  (window as unknown as { __remoteCaret: (at: number) => void }).__remoteCaret = at => {
    const fragment = collab.doc.getXmlFragment(FRAGMENT);
    const firstText = [...fragment.createTreeWalker(node => node instanceof Y.XmlText)][0];
    const position = Y.relativePositionToJSON(
      Y.createRelativePositionFromTypeIndex(firstText as Y.XmlText, at)
    );
    peer.setLocalStateField('cursor', { anchor: position, head: position });
    applyAwarenessUpdate(
      collab.provider.awareness,
      encodeAwarenessUpdate(peer, [peer.clientID]),
      'peer'
    );
  };
  // A remote change that sets `attribute` on the first `nodeName` element of
  // the live document, raw: whatever value a peer's update carries.
  (
    window as unknown as {
      __remoteSetAttribute: (nodeName: string, attribute: string, value: unknown) => void;
    }
  ).__remoteSetAttribute = (nodeName, attribute, value) => {
    const fragment = collab.doc.getXmlFragment(FRAGMENT);
    const [element] = fragment.createTreeWalker(
      node => node instanceof Y.XmlElement && node.nodeName === nodeName
    );
    collab.doc.transact(() => {
      (element as Y.XmlElement).setAttribute(attribute, value as string);
    }, 'peer');
  };
  // What the live document holds: `attribute` of every `nodeName` element.
  (
    window as unknown as {
      __liveAttributes: (nodeName: string, attribute: string) => unknown[];
    }
  ).__liveAttributes = (nodeName, attribute) =>
    [
      ...collab.doc
        .getXmlFragment(FRAGMENT)
        .createTreeWalker(node => node instanceof Y.XmlElement && node.nodeName === nodeName),
    ].map(element => (element as Y.XmlElement).getAttribute(attribute));
}

function Page() {
  const [renders, setRenders] = useState(0);
  // The editor's document as the page route would save it (`getContent`).
  const editorRef = useRef<PageEditorHandle | null>(null);
  (window as unknown as { __content: () => unknown }).__content = () =>
    editorRef.current?.getContent();
  // What the page route calls after a save refused for a term mark.
  // `baseline`: the document the last save or load held (the route's save baseline).
  (
    window as unknown as { __recoverUnknownTerms: (baseline: unknown) => Promise<unknown> }
  ).__recoverUnknownTerms = baseline => editorRef.current!.recoverUnknownTerms!(baseline);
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
        ref={editorRef}
        initialContent={live ? null : blocks}
        pageId="page-1"
        darkMode={document.documentElement.classList.contains('dark')}
        collab={collab as never}
        lexicon={lexicon}
      />
    </div>
  );
}

createRoot(document.getElementById('root')!).render(<Page />);
(window as unknown as { __ready: boolean }).__ready = true;
