// @vitest-environment jsdom
/**
 * "This isn't my account" in the app: the dialog's button works only once the
 * person types the confirm word, and the report posts that word with it.
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { App } from 'antd';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const { ReportAccountButton } = await import('../LaunchAccount');

let container: HTMLDivElement;
let root: Root;
let submitted: HTMLFormElement[];

beforeEach(() => {
  submitted = [];
  vi.spyOn(HTMLFormElement.prototype, 'submit').mockImplementation(function (
    this: HTMLFormElement
  ) {
    submitted.push(this);
  });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  document.body.innerHTML = '';
  vi.restoreAllMocks();
});

const okButton = () =>
  [...document.querySelectorAll<HTMLButtonElement>('.ant-modal-confirm-btns button')].find(
    b => b.textContent === 'Unlink and sign out'
  );

const type = async (value: string) => {
  const input = document.querySelector<HTMLInputElement>('[data-lti-report-confirm]')!;
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
    setter.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
};

describe('ReportAccountButton', () => {
  it('holds the button until the word is typed, then posts the report with it', async () => {
    await act(async () => {
      root.render(
        <App>
          <ReportAccountButton masked="ti…@example.edu" />
        </App>
      );
    });
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-lti-report]')!.click();
    });
    expect(document.body.textContent).toContain('ti…@example.edu');
    expect(document.body.textContent).toContain('To confirm, type unlink');
    // The word is set apart from the sentence.
    expect(document.querySelector('[data-lti-report-word]')?.tagName).toBe('CODE');
    expect(document.querySelector('[data-lti-report-word]')?.textContent).toBe('unlink');
    expect(okButton()?.disabled).toBe(true);

    await type('unlin');
    expect(okButton()?.disabled).toBe(true);
    await type(' Unlink ');
    expect(okButton()?.disabled).toBe(false);

    await act(async () => okButton()!.click());
    expect(submitted).toHaveLength(1);
    const [form] = submitted;
    expect(form.method).toBe('post');
    expect(new URL(form.action).pathname).toBe('/lti/report');
    expect(new FormData(form).get('confirm')).toBe(' Unlink ');
  });
});
