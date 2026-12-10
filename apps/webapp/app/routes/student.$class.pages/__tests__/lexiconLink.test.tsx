/**
 * The Pages view's Lexicon link carries the view's role, as its docked reader
 * does: an owner or teacher browsing /student gets the student's Lexicon page,
 * one browsing /assistant the assistant's.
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

import StudentPages from '../route';

const render = (rolePath: '/student' | '/assistant') =>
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
            rolePath,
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
    expect(lexiconHref(render('/student'))).toBe(
      'https://pages.test/cs52/lexicon?roleCeiling=STUDENT'
    );
  });

  it("carries the assistant view's role ceiling", () => {
    expect(lexiconHref(render('/assistant'))).toBe(
      'https://pages.test/cs52/lexicon?roleCeiling=ASSISTANT'
    );
  });
});
