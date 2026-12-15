/**
 * The staff pages list's Lexicon link reads the class in the role of the view
 * it is served under: `/assistant` (the same list, re-exported read-only)
 * carries `roleCeiling=ASSISTANT`, as the pages it opens do; `/admin` and
 * `/teacher` carry none.
 */

import { renderToStaticMarkup } from 'react-dom/server';
import { createMemoryRouter, RouterProvider } from 'react-router';
import { describe, expect, it, vi } from 'vitest';

vi.mock('@classmoji/database', () => ({ default: () => ({}) }));
vi.mock('@classmoji/services', () => ({ ClassmojiService: {} }));
vi.mock('@classmoji/auth/refusal-audit', () => ({ recordMutationRefusal: vi.fn() }));
vi.mock('~/utils/helpers', () => ({
  addClassroomAuditLog: vi.fn(),
  assertClassroomAccess: vi.fn(),
  assertClassroomMutationAllowed: vi.fn(),
}));
vi.mock('~/utils/collab.server', () => ({ closeLivePageForDelete: vi.fn() }));
vi.mock('../loader.server', () => ({ adminLoader: vi.fn() }));
vi.mock('~/components', async () => ({
  TableActionButtons: () => null,
  RecentViewers: () => null,
  PageTitle: ({ children }: { children?: React.ReactNode }) => <h1>{children}</h1>,
  RowTitleLink: (await import('~/components/ui/links/RowTitleLink')).default,
}));
vi.mock('~/hooks', () => ({
  useGitWeb: () => null,
  useDarkMode: () => ({ isDarkMode: false }),
  useProportionalTable: ({ weights }: { weights: Record<string, number> }) => ({
    columnWidths: Object.fromEntries(Object.keys(weights).map(key => [key, '10%'])),
    containerProps: { ref: { current: null }, className: '', style: {} },
    overlayProps: { className: '', 'aria-hidden': true },
  }),
}));
vi.mock('@classmoji/ui-components', async importOriginal => ({
  ...(await importOriginal<typeof import('@classmoji/ui-components')>()),
  useCallout: () => ({ show: () => {} }),
}));

import AdminPages from '../route';

const render = (prefix: 'admin' | 'teacher' | 'assistant') => {
  const router = createMemoryRouter(
    [
      {
        path: '/:prefix/:class/pages',
        element: (
          <AdminPages
            loaderData={
              {
                classSlug: 'cs52',
                pages: [],
                pageViewers: {},
                hasLexicon: true,
                pagesUrl: 'https://pages.test',
              } as never
            }
            params={{ class: 'cs52' } as never}
            matches={[] as never}
          />
        ),
      },
    ],
    { initialEntries: [`/${prefix}/cs52/pages`] }
  );
  return renderToStaticMarkup(<RouterProvider router={router} />);
};

const lexiconHref = (html: string) => /<a href="([^"]+)"[^>]*data-cm-lexicon-link/.exec(html)?.[1];

describe('the staff pages list Lexicon link', () => {
  it('carries the assistant role ceiling under /assistant', () => {
    expect(lexiconHref(render('assistant'))).toBe(
      'https://pages.test/cs52/lexicon?roleCeiling=ASSISTANT'
    );
  });

  it('carries none under /admin and /teacher', () => {
    expect(lexiconHref(render('admin'))).toBe('https://pages.test/cs52/lexicon');
    expect(lexiconHref(render('teacher'))).toBe('https://pages.test/cs52/lexicon');
  });
});
