// @vitest-environment jsdom
/**
 * "Log out" in the profile menu: one press ends the session once, and until the
 * page is left the button says so and cannot be pressed again.
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const signOut = vi.fn();
const clearSavedCodeAt = vi.fn();
vi.mock('@classmoji/auth/client', () => ({ signOut }));
vi.mock('@classmoji/ui-components/code-exercise-sign-out', () => ({ clearSavedCodeAt }));
vi.mock('react-router', async importOriginal => ({
  ...(await importOriginal<typeof import('react-router')>()),
  useNavigate: () => vi.fn(),
  useRouteLoaderData: () => ({ savedCodeUrls: ['https://pages.test/signed-out'] }),
  Link: ({ children }: { children: React.ReactNode }) => <a href="/">{children}</a>,
}));
vi.mock('~/hooks', async () => ({
  useSignOut: (await import('../../../../hooks/useSignOut')).useSignOut,
  useUser: () => ({ user: { name: 'Sam Rivera' } }),
}));
vi.mock('../LaunchAccount', () => ({
  useLaunchAccount: () => null,
  ReportAccountButton: () => null,
}));
// The menu without the hover that opens it.
vi.mock('antd', () => ({
  Popover: ({ content }: { content: React.ReactNode }) => <>{content}</>,
  Avatar: () => null,
}));

const { default: ProfileDropdown } = await import('../ProfileDropdown');

let container: HTMLDivElement;
let root: Root;
const leave = vi.fn();

beforeEach(async () => {
  signOut.mockReset().mockResolvedValue({ data: { success: true } });
  clearSavedCodeAt.mockReset();
  leave.mockReset();
  vi.stubGlobal('location', {
    origin: 'https://app.test',
    set href(to: string) {
      leave(to);
    },
  });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => root.render(<ProfileDropdown>menu</ProfileDropdown>));
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

const button = () => container.querySelector('button') as HTMLButtonElement;

describe('Log out', () => {
  it('is busy from the press until the page is left, and signs out once', async () => {
    let cleared = () => {};
    clearSavedCodeAt.mockReturnValue(new Promise<void>(resolve => (cleared = resolve)));
    expect(button().textContent).toBe('Log out');

    await act(async () => {
      button().click();
      button().click();
    });
    expect(button().disabled).toBe(true);
    expect(button().textContent).toBe('Signing out…');
    await act(async () => button().click());
    expect(signOut).toHaveBeenCalledOnce();
    expect(clearSavedCodeAt).toHaveBeenCalledWith(['https://pages.test/signed-out']);
    expect(leave).not.toHaveBeenCalled();

    await act(async () => cleared());
    expect(leave).toHaveBeenCalledExactlyOnceWith('https://app.test');
    expect(button().disabled).toBe(true);
  });

  it('can be pressed again when the session could not be ended', async () => {
    signOut.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await act(async () => button().click());
    expect(leave).not.toHaveBeenCalled();
    expect(clearSavedCodeAt).not.toHaveBeenCalled();
    expect(button().disabled).toBe(false);
    await act(async () => button().click());
    expect(leave).toHaveBeenCalledOnce();
  });
});
