// @vitest-environment jsdom
/**
 * A progress callout is shown `persistent: true` (it must stay up while work
 * is in flight). When the caller later `update()`s it to a finished variant
 * with an explicit `autoDismissMs`, that is the caller asking for a timed
 * dismiss — but `persistent: true` was still sitting in the merged state
 * (inherited from `current`, never re-asserted by the update's `partial`),
 * and `resolveAutoDismissMs` checked `persistent` before `autoDismissMs`, so
 * the explicit duration was silently ignored and the toast never dismissed
 * without a manual click. `useNotifiedFetcher`'s progress -> success toast on
 * the late-waiver shield is exactly this sequence.
 */
import { useEffect } from 'react';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CalloutProvider,
  DEFAULT_CALLOUT_SLOT_ID,
  useCalloutSlotInternal,
} from '../CalloutProvider.tsx';
import { useCallout } from '../useCallout.ts';
import type { ActiveCallout, CalloutHandle } from '../types.ts';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;
let handle: CalloutHandle;
let active: ActiveCallout | null;

const Harness = () => {
  handle = useCallout();
  const slot = useCalloutSlotInternal(DEFAULT_CALLOUT_SLOT_ID);
  active = slot.active;
  useEffect(() => {
    slot.registerSlot();
    return slot.unregisterSlot;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  return null;
};

beforeEach(async () => {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root.render(
      <CalloutProvider>
        <Harness />
      </CalloutProvider>
    );
  });
});

afterEach(() => {
  vi.useRealTimers();
  act(() => root.unmount());
  container.remove();
});

describe('CalloutProvider update()', () => {
  it('auto-dismisses a persistent progress toast updated to success with an explicit autoDismissMs', () => {
    vi.useFakeTimers();

    let id = '';
    act(() => {
      id = handle.show({ variant: 'progress', title: 'Waiving late penalty', persistent: true });
    });
    expect(active?.title).toBe('Waiving late penalty');
    expect(active?.persistent).toBe(true);

    act(() => {
      handle.update(id, {
        variant: 'success',
        title: 'Late penalty waived',
        autoDismissMs: 2000,
      });
    });
    expect(active?.variant).toBe('success');
    expect(active?.title).toBe('Late penalty waived');

    act(() => {
      vi.advanceTimersByTime(2000);
    });
    expect(active).toBeNull();
  });

  it('still auto-dismisses the progress->success morph when no explicit autoDismissMs is given', () => {
    vi.useFakeTimers();

    let id = '';
    act(() => {
      id = handle.show({ variant: 'progress', title: 'Saving…', persistent: true });
    });

    act(() => {
      handle.update(id, { variant: 'success', title: 'Saved' });
    });
    expect(active?.variant).toBe('success');

    act(() => {
      vi.advanceTimersByTime(2000);
    });
    expect(active).toBeNull();
  });

  it('an error updated from a persistent progress toast stays up (no autoDismissMs given)', () => {
    vi.useFakeTimers();

    let id = '';
    act(() => {
      id = handle.show({ variant: 'progress', title: 'Saving…', persistent: true });
    });

    act(() => {
      handle.update(id, { variant: 'error', title: 'Could not save' });
    });

    act(() => {
      vi.advanceTimersByTime(10_000);
    });
    expect(active?.variant).toBe('error');
    expect(active?.title).toBe('Could not save');
  });
});
