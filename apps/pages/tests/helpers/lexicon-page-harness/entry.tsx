/**
 * Browser entry for the unit suite's Lexicon page harness
 * (`lexiconPageHarness.ts`): the real `LexiconPage` under a memory router at
 * `/:classroomSlug/lexicon`, its loader reading `/data.json` from the
 * harness origin (so a spec decides what each load, a revalidation included,
 * answers), with the app's toast container. The address's hash is the
 * `hash` query parameter.
 */
import { useEffect } from 'react';
import { createRoot } from 'react-dom/client';
import { createMemoryRouter, RouterProvider, useLoaderData } from 'react-router';
import { ToastContainer } from 'react-toastify';

import { LexiconPage } from '~/components/lexicon/page/LexiconPage.tsx';
import type { LexiconPageData } from '~/components/lexicon/page/types.ts';

const params = new URLSearchParams(location.search);
if (params.get('dark') === '1') document.documentElement.classList.add('dark');

function Screen() {
  const data = useLoaderData() as LexiconPageData;
  useEffect(() => {
    (window as unknown as { __ready: boolean }).__ready = true;
  }, []);
  return <LexiconPage data={data} />;
}

const router = createMemoryRouter(
  [
    {
      path: '/:classroomSlug/lexicon',
      loader: async () => (await fetch('/data.json')).json(),
      Component: Screen,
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
