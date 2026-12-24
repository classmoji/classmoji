/**
 * Browser entry for the unit suite's Lexicon page harness
 * (`lexiconPageHarness.ts`): the real `LexiconPage` under a memory router at
 * `/:classroomSlug/lexicon`, its loader reading `/data.json` from the
 * harness origin (so a spec decides what each load, a revalidation included,
 * answers), with the app's toast container. The address's hash is the
 * `hash` query parameter. The framed page's Escape forwarder
 * (`forwardPageEscape`) is installed as the page layout installs it in the
 * webapp's frame; each Escape it would send to the host is counted in
 * `window.__pageEsc`. With `embed=1` (a frame in the harness's host page,
 * `mountLexiconPage`'s `framed`) the page gets the embedded layout's context,
 * its parent at the harness's own origin.
 */
import { useEffect } from 'react';
import { createRoot } from 'react-dom/client';
import { createMemoryRouter, Outlet, RouterProvider, useLoaderData } from 'react-router';
import { ToastContainer } from 'react-toastify';

import { LexiconPage } from '~/components/lexicon/page/LexiconPage.tsx';
import type { LexiconPageData } from '~/components/lexicon/page/types.ts';
import { forwardPageEscape } from '~/routes/$classroomSlug/embedBridge.ts';

const params = new URLSearchParams(location.search);
if (params.get('dark') === '1') document.documentElement.classList.add('dark');

const escapes = window as unknown as { __pageEsc: number };
escapes.__pageEsc = 0;
forwardPageEscape(window, () => {
  escapes.__pageEsc += 1;
});

function Screen() {
  const data = useLoaderData() as LexiconPageData;
  useEffect(() => {
    (window as unknown as { __ready: boolean }).__ready = true;
  }, []);
  return <LexiconPage data={data} />;
}

const embedContext =
  params.get('embed') === '1'
    ? { viewportTracking: true, embedParentOrigin: location.origin }
    : undefined;

function Layout() {
  return <Outlet context={embedContext} />;
}

const router = createMemoryRouter(
  [
    {
      path: '/:classroomSlug',
      Component: Layout,
      children: [
        {
          path: 'lexicon',
          loader: async () => (await fetch('/data.json')).json(),
          Component: Screen,
        },
      ],
    },
  ],
  { initialEntries: [`/cs/lexicon${params.get('hash') ?? ''}`] }
);

createRoot(document.getElementById('root')!).render(
  <>
    <RouterProvider router={router} />
    <ToastContainer position="bottom-right" />
  </>
);
