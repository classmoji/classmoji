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
 * is the editor's answer to a save refused for a term mark. With `comments=1`
 * the editor gets a comments bridge that lets the reader write (the selection
 * and block buttons), `window.__startedThreads` lists the drafts its
 * buttons started, and `window.__publishCounts(counts)` hands it each block's
 * thread count, as a thread arriving live does (the block's bubble). With `reader=1` the same document is drawn read-only in the
 * reader's viewer instead, with a member's section tick boxes on
 * (`window.__toggled` lists the blocks ticked).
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

import { CommentsBridge } from '~/components/comments/commentsBridge.ts';
import type { NewThreadDraft } from '~/components/comments/types.ts';
import PageEditor, { type PageEditorHandle } from '~/components/editor/PageEditor.tsx';
import type { EditorLexicon } from '~/components/lexicon/types.ts';
import BlockNoteViewer from '~/components/viewer/BlockNoteViewer.tsx';
import { NO_READER_SECTIONS, type ReaderSectionsValue } from '~/hooks/useReaderSections.tsx';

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

const comments =
  params.get('comments') === '1'
    ? (() => {
        const bridge = new CommentsBridge();
        const started: NewThreadDraft[] = [];
        (window as unknown as { __startedThreads: NewThreadDraft[] }).__startedThreads = started;
        bridge.actions = { ...bridge.actions, startThread: draft => started.push(draft) };
        const publish = (counts: Record<string, number>) =>
          bridge.publish({
            input: { anchors: [], counts, activeId: null, draft: null },
            canWrite: true,
          });
        publish({});
        (
          window as unknown as { __publishCounts: (counts: Record<string, number>) => void }
        ).__publishCounts = publish;
        return bridge;
      })()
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

const reader = params.get('reader') === '1';

/** The reader's viewer, as a member who can tick sections reads the page. */
function Reader() {
  const [checked, setChecked] = useState<ReadonlySet<string>>(() => new Set());
  const toggled: string[] = ((window as unknown as { __toggled?: string[] }).__toggled ??= []);
  const sections: ReaderSectionsValue = {
    ...NO_READER_SECTIONS,
    known: true,
    pageId: 'page-1',
    signedIn: true,
    member: true,
    showChecks: true,
    canCheck: true,
    checked,
    toggleCheck: id => {
      toggled.push(id);
      setChecked(previous => {
        const next = new Set(previous);
        if (!next.delete(id)) next.add(id);
        return next;
      });
    },
  };
  return (
    <div className="site-article" style={{ width: 700, padding: 40 }}>
      <BlockNoteViewer
        content={blocks}
        pageId="page-1"
        darkMode={false}
        readerSections={sections}
        comments={comments}
      />
    </div>
  );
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
        comments={comments}
      />
    </div>
  );
}

createRoot(document.getElementById('root')!).render(reader ? <Reader /> : <Page />);
(window as unknown as { __ready: boolean }).__ready = true;
