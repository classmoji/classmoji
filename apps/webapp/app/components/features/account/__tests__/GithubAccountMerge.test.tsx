// @vitest-environment jsdom
/**
 * The merge offer, rendered in a data router with a stand-in for
 * /api/account-merge:
 *
 *   - offered only when Connect Github said the account is elsewhere, with a
 *     form that posts `start` and the page it is on;
 *   - back from Github, the dialog names the account to be deleted and says
 *     it cannot be undone, and only its button posts `confirm`;
 *   - every refusal reaches the person; the ones that change nothing for good
 *     point to hello@classmoji.io, and an unknown code still says something.
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { createMemoryRouter, RouterProvider } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const callout = vi.hoisted(() => ({ show: vi.fn() }));
vi.mock('@classmoji/ui-components', async importOriginal => {
  const actual = await importOriginal<typeof import('@classmoji/ui-components')>();
  return { ...actual, useCallout: () => callout };
});

const { GithubAccountMerge } = await import('../GithubAccountMerge');

const READY = {
  status: 'ready',
  github: 'ada-codes',
  oldAccount: { email: 'ada.old@example.com', name: 'Ada Old', createdAt: '2026-11-14T10:00:00Z' },
  expiresAt: '2026-12-24T10:00:00Z',
};

let container: HTMLDivElement;
let root: Root;
const api = { preview: vi.fn(), post: vi.fn() };

const render = async (query: string, offer = false, from: 'settings' | 'picker' = 'settings') => {
  const router = createMemoryRouter(
    [
      {
        path: '/settings/connections',
        element: <GithubAccountMerge from={from} offer={offer} />,
      },
      {
        path: '/api/account-merge',
        loader: () => api.preview(),
        action: async ({ request }) => api.post(Object.fromEntries(await request.formData())),
      },
    ],
    { initialEntries: [`/settings/connections${query}`] }
  );
  await act(async () => {
    root.render(<RouterProvider router={router} />);
  });
  await act(async () => {
    await new Promise(resolve => setTimeout(resolve, 0));
  });
  return router;
};
const text = () => document.body.textContent ?? '';
const button = (label: string) =>
  [...document.body.querySelectorAll('button')].find(b => b.textContent?.includes(label));

beforeEach(() => {
  vi.clearAllMocks();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  document.body.innerHTML = '';
});

describe('GithubAccountMerge', () => {
  it('shows nothing until Connect Github says the account is elsewhere', async () => {
    await render('');
    expect(container.textContent).toBe('');
    expect(api.preview).not.toHaveBeenCalled();
  });

  it('offers the Github sign-in, for the page it is on, and names support', async () => {
    await render('', true, 'picker');
    expect(text()).toContain('That Github account is connected to another Classmoji account.');
    expect(text()).toContain('you will be asked before anything is deleted');
    expect(text()).toContain('hello@classmoji.io');
    const form = container.querySelector('form') as HTMLFormElement;
    expect(form.getAttribute('action')).toBe('/api/account-merge');
    expect(form.method).toBe('post');
    expect(Object.fromEntries(new FormData(form))).toEqual({ intent: 'start', from: 'picker' });
    expect(button('Confirm with Github')).toBeTruthy();
    expect(api.preview).not.toHaveBeenCalled();
  });

  it('names the account to be deleted and merges only on its button', async () => {
    api.preview.mockResolvedValue(READY);
    api.post.mockResolvedValue({ merged: true, github: 'ada-codes' });
    const router = await render('?merge=ready');

    expect(text()).toContain('Delete the other account and move Github here?');
    expect(text()).toContain('This account will be permanently deleted:');
    expect(text()).toContain('Github @ada-codes');
    expect(text()).toContain('ada.old@example.com');
    expect(text()).toContain('Ada Old');
    expect(text()).toContain('This cannot be undone.');
    expect(api.post).not.toHaveBeenCalled();

    await act(async () => {
      button('Delete that account and move Github')?.click();
      await new Promise(resolve => setTimeout(resolve, 0));
    });
    expect(api.post).toHaveBeenCalledExactlyOnceWith({ intent: 'confirm' });
    expect(callout.show).toHaveBeenCalledExactlyOnceWith({
      variant: 'success',
      title: 'Github @ada-codes is now connected to this account. The other account was deleted.',
    });
    expect(router.state.location.search).toBe('');
  });

  it('changes nothing when the dialog is cancelled', async () => {
    api.preview.mockResolvedValue(READY);
    await render('?merge=ready');
    await act(async () => {
      button('Cancel')?.click();
    });
    expect(api.post).not.toHaveBeenCalled();
    expect(text()).toContain('Nothing was changed.');
  });

  it.each([
    ['not_empty', 'has classes, work, a plan or other sign-ins'],
    ['current_has_github', 'already has a different Github account connected'],
    ['unavailable', 'can’t be merged here'],
  ])('points to support when the preview refuses: %s', async (reason, words) => {
    api.preview.mockResolvedValue({ status: 'refused', reason });
    await render('?merge=ready');
    expect(text().replace(/'/g, '’')).toContain(words);
    expect(text()).toContain('Nothing was changed.');
    expect(document.body.querySelector('a[href="mailto:hello@classmoji.io"]')).toBeTruthy();
    expect(button('Delete that account')).toBeUndefined();
  });

  it.each([
    ['expired', 'expired or was already used', true],
    ['cancelled', 'was cancelled', true],
    ['failed', 'did not confirm the account', true],
    ['slow', 'Too many attempts', false],
    ['viewing_as', 'while viewing as another user', false],
  ])('says why the Github sign-in came to nothing: %s', async (code, words, again) => {
    await render(`?merge=${code}`);
    expect(text()).toContain(words);
    expect(Boolean(button('Sign in to Github again'))).toBe(again);
    expect(api.preview).not.toHaveBeenCalled();
  });

  it.each(['constructor', 'something-new'])('still answers an unknown code: %s', async code => {
    await render(`?merge=${code}`);
    expect(text()).toContain('The accounts could not be merged.');
    expect(text()).toContain('hello@classmoji.io');
  });

  it('says so when the confirm is refused or fails, with support', async () => {
    api.preview.mockResolvedValue(READY);
    api.post.mockResolvedValue({ merged: false, reason: 'error' });
    await render('?merge=ready');
    await act(async () => {
      button('Delete that account and move Github')?.click();
      await new Promise(resolve => setTimeout(resolve, 0));
    });
    expect(text()).toContain('The accounts could not be merged.');
    expect(text()).toContain('Nothing was changed.');
    expect(callout.show).not.toHaveBeenCalled();
  });

  it('keeps the dialog when asked to slow down', async () => {
    api.preview.mockResolvedValue(READY);
    api.post.mockResolvedValue({ merged: false, reason: 'slow' });
    await render('?merge=ready');
    await act(async () => {
      button('Delete that account and move Github')?.click();
      await new Promise(resolve => setTimeout(resolve, 0));
    });
    expect(text()).toContain('Too many attempts');
    expect(button('Delete that account and move Github')).toBeTruthy();
  });
});
