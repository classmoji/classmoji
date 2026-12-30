// @vitest-environment jsdom
/**
 * Signing out deletes the code kept on the device: whose, when, and that a
 * failure is not forgotten. Mojishell's own deleting is stood in for.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const seam = vi.hoisted(() => ({ load: vi.fn(), clear: vi.fn() }));
vi.mock('@classmoji/ui-components/mojishell', () => ({
  mojishellAvailable: true,
  mojishellRelease: null,
  loadMojishell: seam.load,
}));

type Module = typeof import('../savedCode.ts');
let saved: Module;

beforeEach(async () => {
  vi.resetModules();
  localStorage.clear();
  seam.clear.mockReset();
  seam.load.mockReset().mockResolvedValue({
    createSandboxRegistry: () => ({ clearUserSaves: seam.clear }),
  });
  saved = await import('../savedCode.ts');
  saved.noteSavedCode('ada');
  saved.noteSavedCode('grace');
  saved.noteSavedCode('ada');
});

const cleared = () => seam.clear.mock.calls.map(([user]) => user);

describe('clearSavedCode', () => {
  it('deletes everyone’s when nobody is signed in, once', async () => {
    await saved.clearSavedCode(null);
    expect(cleared()).toEqual(['ada', 'grace']);
    await saved.clearSavedCode(null);
    expect(cleared()).toHaveLength(2);
  });

  it('keeps the code of whoever is signed in', async () => {
    await saved.clearSavedCode('grace');
    expect(cleared()).toEqual(['ada']);
    await saved.clearSavedCode(null);
    expect(cleared()).toEqual(['ada', 'grace']);
  });

  it('loads nothing when there is nothing to delete', async () => {
    localStorage.clear();
    await saved.clearSavedCode(null);
    expect(seam.load).not.toHaveBeenCalled();
  });

  it('tries again after a failure', async () => {
    seam.load.mockRejectedValueOnce(new Error('offline'));
    await expect(saved.clearSavedCode(null)).rejects.toThrow('offline');
    await saved.clearSavedCode(null);
    expect(cleared()).toEqual(['ada', 'grace']);
  });
});

describe('followClearedCode', () => {
  it('stops another tab’s exercises for the user who signed out, and only them', async () => {
    const stop = saved.followClearedCode();
    const change = (oldValue: string[], newValue: string[] | null) =>
      window.dispatchEvent(
        new StorageEvent('storage', {
          key: 'classmoji:code-exercise-users',
          oldValue: JSON.stringify(oldValue),
          newValue: newValue && JSON.stringify(newValue),
        })
      );
    change(['ada'], ['ada', 'grace']);
    change(['ada', 'grace'], ['grace']);
    await vi.waitFor(() => expect(cleared()).toEqual(['ada']));
    stop();
    change(['grace'], null);
    await Promise.resolve();
    expect(cleared()).toEqual(['ada']);
  });
});

describe('clearSavedCodeAt', () => {
  const urls = ['https://pages.test/x', 'https://slides.test/x'];
  const frames = () => [...document.querySelectorAll('iframe')];
  afterEach(() => vi.useRealTimers());

  it('waits for each app’s own answer, then takes the frames away', async () => {
    const { clearSavedCodeAt, SAVED_CODE_CLEARED } = await import('../signOut.ts');
    const done = vi.fn();
    const waiting = clearSavedCodeAt(urls).then(done);
    expect(frames().map(frame => frame.src)).toEqual(urls);
    const answer = (index: number, origin = new URL(urls[index]).origin) =>
      window.dispatchEvent(
        new MessageEvent('message', {
          data: { type: SAVED_CODE_CLEARED },
          source: frames()[index].contentWindow,
          origin,
        })
      );
    answer(1, 'https://elsewhere.test');
    expect(frames()).toHaveLength(2);
    answer(1);
    await Promise.resolve();
    expect(done).not.toHaveBeenCalled();
    answer(0);
    await waiting;
    expect(frames()).toHaveLength(0);
  });

  it('gives up on one that does not answer, and has nothing to do without any', async () => {
    vi.useFakeTimers();
    const { clearSavedCodeAt } = await import('../signOut.ts');
    const waiting = clearSavedCodeAt(urls);
    await vi.runAllTimersAsync();
    await waiting;
    expect(frames()).toHaveLength(0);
    await clearSavedCodeAt(undefined);
  });
});
