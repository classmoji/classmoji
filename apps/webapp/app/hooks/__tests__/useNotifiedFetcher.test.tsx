// @vitest-environment jsdom
/**
 * finalize() calls fetcher.reset(), which actually submits a second, throwaway
 * POST (to /reset-fetcher) on the same fetcher. React Router's
 * getSubmittingFetcher carries the previous response's `data` forward while
 * that second request is in flight, so the main effect re-fires (fetcher.state
 * changes) with the same `fetcher.data` it already handled. Before the
 * `handledData` guard, that re-fire found the callout id already deleted and
 * fell into `callout.show(...)`, popping a second, redundant toast right after
 * the first (visible on the late-waiver shield's add/remove toggle).
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const callout = vi.hoisted(() => ({
  show: vi.fn(() => 'callout-id'),
  update: vi.fn(),
  dismiss: vi.fn(),
}));
vi.mock('@classmoji/ui-components', () => ({ useCallout: () => callout }));

let currentFetcher = vi.hoisted(() => ({
  state: 'idle' as string,
  data: undefined as unknown,
  submit: vi.fn(),
}));
vi.mock('react-router', () => ({ useFetcher: () => currentFetcher }));

const { useNotifiedFetcher } = await import('../useNotifiedFetcher');

let container: HTMLDivElement;
let root: Root;
let api: ReturnType<typeof useNotifiedFetcher>;

const Harness = () => {
  api = useNotifiedFetcher();
  return null;
};

const rerender = async () => {
  await act(async () => {
    root.render(<Harness />);
  });
};

beforeEach(() => {
  callout.show.mockClear();
  callout.update.mockClear();
  callout.dismiss.mockClear();
  currentFetcher = { state: 'idle', data: undefined, submit: vi.fn() };
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe('useNotifiedFetcher', () => {
  it('does not pop a second success toast when the reset round-trip re-fires with stale data', async () => {
    await rerender();

    act(() => api.notify('update-late-override', 'Waiving late penalty'));
    expect(callout.show).toHaveBeenCalledTimes(1); // the progress toast

    // The real action resolves with success.
    const successData = { action: 'update-late-override', success: 'Late penalty waived' };
    currentFetcher = { ...currentFetcher, state: 'idle', data: successData };
    await rerender();

    expect(callout.update).toHaveBeenCalledTimes(1); // progress -> success, in place
    expect(callout.show).toHaveBeenCalledTimes(1); // still only the original progress show

    // finalize() called fetcher.reset(), which submits /reset-fetcher on the
    // same fetcher: state flips to "submitting" while getSubmittingFetcher
    // carries the same `successData` object forward as `data`.
    currentFetcher = { ...currentFetcher, state: 'submitting', data: successData };
    await rerender();

    expect(callout.show).toHaveBeenCalledTimes(1); // no extra toast from the stale re-fire
    expect(callout.update).toHaveBeenCalledTimes(1);

    // /reset-fetcher itself resolves with null.
    currentFetcher = { ...currentFetcher, state: 'idle', data: null };
    await rerender();

    expect(callout.show).toHaveBeenCalledTimes(1);
    expect(callout.update).toHaveBeenCalledTimes(1);
  });
});
