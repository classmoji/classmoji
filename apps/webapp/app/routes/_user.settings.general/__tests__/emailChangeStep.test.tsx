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
 *     editor) is not shown: reopening the editor starts clean;
 *   - with a verified address the send names it, and Verify takes a code
 *     from each address before it sends both.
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
vi.mock('@classmoji/services/address-code', () => ({
  sendAddressCode: vi.fn(),
  checkAddressCode: vi.fn(),
  burnPendingAddressCodes: vi.fn(),
  sendAddressChangedNotice: vi.fn(),
  bindingForSend: vi.fn(),
  readBrowserBinding: vi.fn(),
  requestIp: vi.fn(),
  addressCodeCheckMessage: vi.fn(),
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
const typeInto = (selector: string, value: string) =>
  act(() => {
    const input = container.querySelector<HTMLInputElement>(selector);
    if (!input) throw new Error(`no "${selector}" field`);
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
const type = (placeholder: string, value: string) =>
  typeInto(`input[placeholder="${placeholder}"]`, value);
const NEW_CODE = '#new-address-code';
const CURRENT_CODE = '#current-address-code';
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
const codeField = () => container.querySelector(NEW_CODE);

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

    await typeInto(NEW_CODE, '00000000');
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

    await typeInto(NEW_CODE, '00000000');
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
    await typeInto(NEW_CODE, '12345678');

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

  it('with a verified address, takes a code from each address before Verify sends both', async () => {
    const [code, save] = fetchers;
    await click('Change');
    await type('new.email@university.edu', 'new@school.edu');
    await click('Send code');
    await answer(code, { codeSent: true, currentCodeSentTo: 'me@school.edu' });

    const labels = [...container.querySelectorAll('label')].map(l => l.textContent?.trim());
    expect(labels).toContain('Code sent to me@school.edu');
    expect(labels).toContain('Code sent to new@school.edu');
    expect(container.querySelector(CURRENT_CODE)).not.toBeNull();

    await typeInto(NEW_CODE, '22222222');
    expect(button('Verify and save')?.disabled).toBe(true);
    await typeInto(CURRENT_CODE, '1111');
    expect(button('Verify and save')?.disabled).toBe(true);
    await typeInto(CURRENT_CODE, '11111111');
    expect(button('Verify and save')?.disabled).toBe(false);

    await click('Verify and save');
    expect(save.submit).toHaveBeenCalledTimes(1);
    expect(save.submit.mock.calls[0][0]).toEqual({
      intent: 'change-email',
      email: 'new@school.edu',
      code: '22222222',
      current_code: '11111111',
    });
  });

  it('without a verified address, shows one box and Verify needs only its 8 digits', async () => {
    const [code] = fetchers;
    await click('Change');
    await type('new.email@university.edu', 'new@school.edu');
    await click('Send code');
    await answer(code, { codeSent: true, currentCodeSentTo: null });
    expect(container.querySelector(CURRENT_CODE)).toBeNull();
    await typeInto(NEW_CODE, '1234567');
    expect(button('Verify and save')?.disabled).toBe(true);
    await typeInto(NEW_CODE, '12345678');
    expect(button('Verify and save')?.disabled).toBe(false);
  });
});
