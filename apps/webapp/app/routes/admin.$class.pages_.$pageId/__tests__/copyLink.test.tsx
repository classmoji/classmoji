// @vitest-environment jsdom
/**
 * The page editor window's "Copy link", MOUNTED in jsdom: it shows for a Public
 * or Private page and never for a Draft, names the address it copies on hover,
 * and copies the loader's `shareUrl`, saying so; when the clipboard refuses it
 * says that instead, with the address to copy by hand.
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { createMemoryRouter, RouterProvider } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const show = vi.hoisted(() => vi.fn());

vi.mock('~/hooks', () => ({ useDarkMode: () => ({ isDarkMode: false }) }));
vi.mock('~/components', async () => ({
  RecentViewers: () => null,
  BreadcrumbTrail: (await import('~/components/ui/links/BreadcrumbTrail')).default,
}));
vi.mock('~/components/layout/navigation/CommonLayout', async () => {
  const { createContext } = await import('react');
  return { RecentViewersContext: createContext(null) };
});
vi.mock('~/components/features/ask-moji/viewing', () => ({
  useAskMojiViewing: () => {},
}));
vi.mock('~/utils/helpers', () => ({ assertClassroomAccess: vi.fn() }));
vi.mock('@classmoji/services', () => ({ ClassmojiService: {} }));
vi.mock('@classmoji/ui-components', async importOriginal => ({
  ...(await importOriginal<typeof import('@classmoji/ui-components')>()),
  useCallout: () => ({ show }),
}));

import PageEditorWindow from '../route';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

Object.defineProperty(window, 'matchMedia', {
  configurable: true,
  value: (query: string) => ({
    matches: false,
    media: query,
    onchange: null,
    addListener: () => {},
    removeListener: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => false,
  }),
});
globalThis.ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
} as unknown as typeof ResizeObserver;

const SHARE_URL = 'https://cs52.site.test/syllabus';
const loaderData = (status: 'draft' | 'private' | 'public') => ({
  page: {
    id: 'p-1',
    title: 'Syllabus',
    status,
    shareUrl: SHARE_URL,
    createdBy: null,
    updatedAt: new Date('2026-12-01T12:00:00Z').toISOString(),
    linkedTo: [],
  },
  pagesUrl: 'https://pages.test',
  module: null,
  assignment: null,
});

let container: HTMLDivElement;
let root: Root;
const writeText = vi.fn();

beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  show.mockReset();
  writeText.mockReset();
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: { writeText },
  });
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

const mount = async (status: 'draft' | 'private' | 'public') => {
  const router = createMemoryRouter(
    [
      {
        path: '/admin/:class/pages/:pageId',
        element: (
          <PageEditorWindow
            loaderData={loaderData(status) as never}
            params={{ class: 'cs52' } as never}
            matches={[] as never}
          />
        ),
      },
    ],
    { initialEntries: ['/admin/cs52/pages/p-1'] }
  );
  await act(async () => {
    root.render(<RouterProvider router={router} />);
  });
};

const copyLink = () =>
  [...container.querySelectorAll('button')].find(b => b.textContent === 'Copy link') ?? null;
const button = () => {
  const el = copyLink();
  if (!el) throw new Error('no Copy link button');
  return el;
};

describe('Copy link in the page editor window', () => {
  it.each([['public'], ['private']] as const)(
    'shows for a %s page, naming the address on hover',
    async status => {
      await mount(status);
      expect(copyLink()).not.toBeNull();
      expect(button().getAttribute('title')).toBe(SHARE_URL);
    }
  );

  it('never shows for a draft', async () => {
    await mount('draft');
    expect(copyLink()).toBeNull();
  });

  it('copies the address and says so', async () => {
    writeText.mockResolvedValue(undefined);
    await mount('public');
    await act(async () => {
      button().click();
    });
    expect(writeText).toHaveBeenCalledWith(SHARE_URL);
    expect(show).toHaveBeenCalledWith(
      expect.objectContaining({
        variant: 'success',
        title: 'Page link copied',
      })
    );
  });

  it('says the copy failed, with the address, when the clipboard refuses', async () => {
    writeText.mockRejectedValue(new Error('denied'));
    await mount('private');
    await act(async () => {
      button().click();
    });
    expect(show).toHaveBeenCalledTimes(1);
    expect(show).toHaveBeenCalledWith(
      expect.objectContaining({
        variant: 'error',
        title: 'Could not copy the link.',
        message: SHARE_URL,
      })
    );
  });
});
