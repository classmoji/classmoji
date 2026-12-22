// @vitest-environment jsdom
/**
 * The email change editor on the settings page, MOUNTED in jsdom, with its
 * requests answered by hand:
 *
 *   - a refused Resend that says nothing about the code (`limited`) keeps the
 *     code step open and shows its own line, not an earlier code error;
 *   - Cancel is disabled while a send, a Resend or a verify is in flight, so
 *     no answer arrives after a Cancel;
 *   - a Resend answered after a verify saved the change (and closed the
 *     editor) is not shown: reopening the editor starts clean.
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

interface FakeFetcher {
  state: 'idle' | 'submitting';
  data: Record<string, unknown> | undefined;
  submit: ReturnType<typeof vi.fn>;
}
// One fetcher per useFetcher call site, in the order the page first calls
// them: code (send / Resend), save (verify), School ID, password.
const fetchers = vi.hoisted(() => [] as FakeFetcher[]);

vi.mock('react-router', async importOriginal => {
  const react = await import('react');
  return {
    ...(await importOriginal<typeof import('react-router')>()),
    useFetcher: () => {
      const slot = react.useRef<number | null>(null);
      if (slot.current === null) {
        slot.current = fetchers.length;
        fetchers.push({ state: 'idle', data: undefined, submit: vi.fn() });
      }
      return fetchers[slot.current];
    },
  };
});
vi.mock('~/store', () => ({
  default: () => ({ user: { email: 'me@school.edu', name: 'Me' }, setUser: vi.fn() }),
}));
vi.mock('@classmoji/ui-components', async importOriginal => ({
  ...(await importOriginal<typeof import('@classmoji/ui-components')>()),
  useCallout: () => ({ show: vi.fn() }),
}));
vi.mock('@classmoji/auth/server', () => ({
  auth: { api: {} },
  requireAuth: vi.fn(),
  isViewingAsAnotherUser: vi.fn(),
  isSessionOpen: vi.fn(),
}));
vi.mock('@classmoji/auth/client', () => ({ authClient: {} }));
vi.mock('@classmoji/auth/request-impersonator', () => ({ requestImpersonator: vi.fn() }));
vi.mock('@classmoji/database', () => ({ default: () => ({}) }));
vi.mock('@classmoji/services', () => ({ ClassmojiService: {} }));
vi.mock('~/utils/emailVerification.server', () => ({
  sendEmailVerificationCode: vi.fn(),
  consumeEmailVerificationCode: vi.fn(),
}));
vi.mock('~/utils/emailChangeRate.server', () => ({
  allowEmailChangeStep: vi.fn(),
  EMAIL_CHANGE_LIMIT_MESSAGE: 'Too many attempts. Try again later.',
}));

Object.defineProperty(window, 'matchMedia', {
  writable: true,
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
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const { default: SettingsGeneral } = await import('../route');

let container: HTMLDivElement;
let root: Root;

const render = () => act(() => root.render(<SettingsGeneral />));
const button = (text: string) =>
  [...container.querySelectorAll('button')].find(b => b.textContent?.trim() === text);
const click = (text: string) =>
  act(() => {
    const b = button(text);
    if (!b) throw new Error(`no "${text}" button`);
    b.click();
  });
const type = (placeholder: string, value: string) =>
  act(() => {
    const input = container.querySelector<HTMLInputElement>(`input[placeholder="${placeholder}"]`);
    if (!input) throw new Error(`no "${placeholder}" field`);
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
/** Answer the fetcher's request: in flight first, then idle with `data`. */
const answer = async (fetcher: FakeFetcher, data: Record<string, unknown>) => {
  fetcher.state = 'submitting';
  await render();
  fetcher.state = 'idle';
  fetcher.data = data;
  await render();
};
const alerts = () =>
  [...container.querySelectorAll('.ant-alert-error')].map(a => a.textContent?.trim());
const codeField = () => container.querySelector('input[placeholder="6-digit code"]');

beforeEach(async () => {
  fetchers.length = 0;
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await render();
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe('settings: the email change editor', () => {
  it('keeps the code step through a limited Resend, showing the latest answer', async () => {
    const [code, save] = fetchers;
    await click('Change');
    await type('new.email@university.edu', 'new@school.edu');
    await click('Send code');
    await answer(code, { codeSent: true });
    expect(codeField()).not.toBeNull();

    await type('6-digit code', '000000');
    await click('Verify and save');
    await answer(save, { error: 'Invalid or expired code. Try resending.' });
    expect(alerts()).toEqual(['Invalid or expired code. Try resending.']);

    await click('Resend');
    await answer(code, { error: 'Too many attempts. Try again later.', limited: true });
    expect(alerts()).toEqual(['Too many attempts. Try again later.']);
    expect(codeField()).not.toBeNull();
  });

  it('disables Cancel while a send or a verify is in flight', async () => {
    const [code, save] = fetchers;
    await click('Change');
    await type('new.email@university.edu', 'new@school.edu');
    await click('Send code');
    code.state = 'submitting';
    await render();
    expect(button('Cancel')?.disabled).toBe(true);
    code.state = 'idle';
    code.data = { codeSent: true };
    await render();
    expect(button('Cancel')?.disabled).toBe(false);

    await type('6-digit code', '000000');
    await click('Verify and save');
    save.state = 'submitting';
    await render();
    expect(button('Cancel')?.disabled).toBe(true);
    save.state = 'idle';
    save.data = { error: 'Invalid or expired code. Try resending.' };
    await render();
    expect(button('Cancel')?.disabled).toBe(false);
  });

  it('does not show a Resend answered after the change was saved: the next edit starts clean', async () => {
    const [code, save] = fetchers;
    await click('Change');
    await type('new.email@university.edu', 'new@school.edu');
    await click('Send code');
    await answer(code, { codeSent: true });
    await type('6-digit code', '123456');

    // Resend in flight while the verify saves the change.
    await click('Resend');
    code.state = 'submitting';
    await render();
    await click('Verify and save');
    await answer(save, { changed: true });
    expect(container.textContent).toContain('Email updated to new@school.edu.');
    code.state = 'idle';
    code.data = { codeSent: true };
    await render();

    await click('Change');
    expect(codeField()).toBeNull();
    expect(alerts()).toEqual([]);
  });
});
