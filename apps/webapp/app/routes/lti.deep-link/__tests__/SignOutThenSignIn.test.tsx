// @vitest-environment jsdom
/**
 * The picker's "Sign in to Classmoji" for a browser holding a learner's launch
 * session, MOUNTED in jsdom: it goes to the sign-in page only once the launch
 * session is signed out. A sign-out answered with an error, or one that never
 * completes, keeps the person on the picker with a message, since the sign-in
 * page would send the launch session to its learner's class.
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const signOut = vi.fn();
vi.mock('@classmoji/auth/client', () => ({ signOut }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const { SignOutThenSignIn } = await import('../SignOutThenSignIn');

const HREF = '/?redirect=%2Flti%2Fdeep-link';

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  signOut.mockReset();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

async function click(assign: (to: string) => void) {
  await act(async () => {
    root.render(<SignOutThenSignIn href={HREF} assign={assign} />);
  });
  const button = container.querySelector('button');
  expect(button?.textContent).toBe('Sign in to Classmoji');
  await act(async () => {
    button!.click();
  });
}

describe('the picker’s sign-in over a launch session', () => {
  it('signs the launch session out, then goes to the sign-in page', async () => {
    signOut.mockResolvedValue({ data: { success: true }, error: null });
    const assign = vi.fn();
    await click(assign);
    expect(signOut).toHaveBeenCalledTimes(1);
    expect(assign).toHaveBeenCalledWith(HREF);
    expect(container.querySelector('[role="alert"]')).toBeNull();
  });

  it.each([
    [
      'answered with an error',
      () => signOut.mockResolvedValue({ data: null, error: { status: 500 } }),
    ],
    ['that never completes', () => signOut.mockRejectedValue(new TypeError('Failed to fetch'))],
  ])('on a sign-out %s, stays on the picker and says so', async (_label, arrange) => {
    arrange();
    const assign = vi.fn();
    await click(assign);
    expect(assign).not.toHaveBeenCalled();
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      'sign out of the learner session'
    );
    expect(container.querySelector('button')?.disabled).toBe(false);
  });
});
