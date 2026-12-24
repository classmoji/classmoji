/**
 * The student Pages view's Lexicon link carries the student role, as its
 * docked reader does: an owner or teacher browsing /student gets the
 * student's Lexicon page.
 */

import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { describe, expect, it, vi } from 'vitest';

vi.mock('@classmoji/database', () => ({ default: () => ({}) }));
vi.mock('@classmoji/services', () => ({ ClassmojiService: {} }));
vi.mock('~/utils/routeAuth.server', () => ({ requireClassroomMember: vi.fn() }));
vi.mock('~/utils/pagesNav.server', () => ({ loadPagesNav: vi.fn() }));
vi.mock('~/components/features/ask-moji/viewing', () => ({ useAskMojiViewing: () => {} }));
vi.mock('~/hooks', () => ({ useDarkMode: () => ({ isDarkMode: false }) }));
// No launch session whose links stay in the LMS's frame.
vi.mock('react-router', async importOriginal => ({
  ...(await importOriginal<typeof import('react-router')>()),
  useRouteLoaderData: () => undefined,
}));

import StudentPages from '../route';

const render = () =>
  renderToStaticMarkup(
    <MemoryRouter>
      <StudentPages
        loaderData={
          {
            homePage: null,
            pages: [],
            pagesUrl: 'https://pages.test',
            siteOrigin: null,
            siteSlugByPageId: {},
            hasLexicon: true,
          } as never
        }
        params={{ class: 'cs52' } as never}
        matches={[] as never}
      />
    </MemoryRouter>
  );

const lexiconHref = (html: string) => /<a href="([^"]+)"[^>]*data-cm-lexicon-link/.exec(html)?.[1];

describe('the Pages view Lexicon link', () => {
  it("carries the student view's role ceiling", () => {
    expect(lexiconHref(render())).toBe('https://pages.test/cs52/lexicon?roleCeiling=STUDENT');
  });
});
