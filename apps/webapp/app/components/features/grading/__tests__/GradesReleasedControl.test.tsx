// @vitest-environment jsdom
/**
 * The "Grades released" switch. Flipping it is one click, as before, and
 * always emails (`emailStudents: true`); while grades are hidden, the arrow
 * beside it opens "Release without emailing", which releases with
 * `emailStudents: false`. Once released there is nothing quiet to choose, so
 * the arrow is gone and hiding stays one click.
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import GradesReleasedControl, { pendingGradeRelease } from '../GradesReleasedControl';

let container: HTMLDivElement;
let root: Root;
const onChange = vi.fn();

beforeAll(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  window.matchMedia ??= (() => ({
    matches: false,
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
  })) as unknown as typeof window.matchMedia;
});

beforeEach(() => {
  onChange.mockReset();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  document.body.innerHTML = '';
});

const mount = async (
  released: boolean,
  variant?: 'pill' | 'inline',
  pendingReleased: boolean | null = null
) => {
  await act(async () => {
    root.render(
      <GradesReleasedControl
        released={released}
        pendingReleased={pendingReleased}
        onChange={onChange}
        variant={variant}
      />
    );
  });
};
const toggle = () => container.querySelector('[role="switch"]') as HTMLButtonElement;
const caret = () =>
  container.querySelector('[aria-label="More ways to release grades"]') as HTMLButtonElement | null;

describe.each(['pill', 'inline'] as const)('GradesReleasedControl (%s)', variant => {
  it('the switch releases with the email, as before', async () => {
    await mount(false, variant);
    await act(async () => toggle().click());
    expect(onChange).toHaveBeenCalledExactlyOnceWith({ released: true, emailStudents: true });
  });

  it('"Release without emailing" releases without it', async () => {
    await mount(false, variant);
    await act(async () => caret()!.click());
    const item = [...document.querySelectorAll('[role="menuitem"]')].find(
      el => el.textContent === 'Release without emailing'
    ) as HTMLElement | undefined;
    expect(item).toBeDefined();
    await act(async () => item!.click());
    expect(onChange).toHaveBeenCalledExactlyOnceWith({ released: true, emailStudents: false });
  });

  it('once released: no arrow, and the switch hides them in one click', async () => {
    await mount(true, variant);
    expect(caret()).toBeNull();
    await act(async () => toggle().click());
    expect(onChange).toHaveBeenCalledExactlyOnceWith({ released: false, emailStudents: true });
  });

  it('hidden again: the arrow is back', async () => {
    await mount(true, variant);
    await mount(false, variant);
    expect(caret()).not.toBeNull();
  });

  it('while a release is in flight it shows the value being set and takes no clicks', async () => {
    await mount(false, variant, true);
    expect(toggle().getAttribute('aria-checked')).toBe('true');
    expect(toggle().disabled).toBe(true);
    expect(caret()).toBeNull();
    await act(async () => toggle().click());
    expect(onChange).not.toHaveBeenCalled();
  });
});

describe('pendingGradeRelease', () => {
  const sending = (json: unknown, formAction = '/api/gitRepoAssignment/intro?/updateGradeRelease') =>
    pendingGradeRelease({ state: 'submitting', formAction, json });

  it('reads the release a fetcher is sending', () => {
    expect(sending({ assignment_id: 'a-1', grades_released: true, email_students: false })).toEqual({
      assignmentId: 'a-1',
      released: true,
    });
  });

  it('is null when idle, for another action, or for a body of another shape', () => {
    expect(pendingGradeRelease({ state: 'idle', formAction: '?/updateGradeRelease' })).toBeNull();
    expect(sending({ assignment_id: 'a-1', grades_released: true }, '/x?/autograde')).toBeNull();
    expect(sending({ assignment_id: 'a-1', grades_released: 'true' })).toBeNull();
    expect(sending(undefined)).toBeNull();
    expect(pendingGradeRelease(null)).toBeNull();
  });
});
