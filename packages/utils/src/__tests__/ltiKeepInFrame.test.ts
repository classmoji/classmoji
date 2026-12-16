/**
 * A confined launch session inside the LMS page's frame: a link or
 * `window.open` to one of our hosts that would open a new tab opens in the
 * frame instead (a new tab would be signed out under Canvas's partitioned
 * cookies); any other site opens as asked; outside a frame nothing changes.
 */

import { describe, expect, it, vi } from 'vitest';
import { keepOwnLinksInFrame } from '../ltiKeepInFrame.ts';

const APP = 'https://app.classmoji.test';
const PAGES = 'https://pages.classmoji.test';

class FakeAnchor {
  constructor(
    public href: string,
    public target: string,
    private attrs: Record<string, string> = {}
  ) {}
  hasAttribute(name: string) {
    return name in this.attrs;
  }
  closest() {
    return this;
  }
}

function fakeWindow({ framed = true } = {}) {
  const listeners: ((event: unknown) => void)[] = [];
  const opened: unknown[][] = [];
  const win = {
    location: { origin: APP, href: `${APP}/student/c1`, assign: vi.fn() },
    document: {
      addEventListener: (_: string, fn: (event: unknown) => void) => listeners.push(fn),
      removeEventListener: (_: string, fn: (event: unknown) => void) =>
        listeners.splice(listeners.indexOf(fn), 1),
    },
    open: (...args: unknown[]) => {
      opened.push(args);
      return {} as Window;
    },
  } as unknown as Window & { location: { assign: ReturnType<typeof vi.fn> } };
  (win as unknown as { self: unknown }).self = win;
  (win as unknown as { top: unknown }).top = framed ? {} : win;
  const click = (anchor: FakeAnchor, init: { button?: number } = {}) => {
    const event = { button: init.button ?? 0, defaultPrevented: false, target: anchor };
    const preventDefault = () => (event.defaultPrevented = true);
    for (const fn of listeners)
      fn({
        ...event,
        preventDefault,
        get defaultPrevented() {
          return event.defaultPrevented;
        },
      });
    return event;
  };
  return { win, click, opened, listeners };
}

describe('keepOwnLinksInFrame', () => {
  it('opens our own hosts in the frame, from a link or window.open', () => {
    const { win, click, opened } = fakeWindow();
    keepOwnLinksInFrame(win, [APP, PAGES]);
    const event = click(new FakeAnchor(`${PAGES}/c1/page-1`, '_blank'));
    expect(event.defaultPrevented).toBe(true);
    expect(win.location.assign).toHaveBeenCalledWith(`${PAGES}/c1/page-1`);
    expect(win.open('/student/c1/slides', '_blank')).toBeNull();
    expect(win.location.assign).toHaveBeenLastCalledWith(`${APP}/student/c1/slides`);
    expect(opened).toEqual([]);
  });

  it('leaves another site, a download and a same-frame link alone', () => {
    const { win, click, opened } = fakeWindow();
    keepOwnLinksInFrame(win, [APP, PAGES]);
    expect(click(new FakeAnchor('https://github.com/org/repo', '_blank')).defaultPrevented).toBe(
      false
    );
    expect(
      click(new FakeAnchor(`${PAGES}/file.pdf`, '_blank', { download: '' })).defaultPrevented
    ).toBe(false);
    expect(click(new FakeAnchor(`${APP}/student/c1`, '')).defaultPrevented).toBe(false);
    win.open('https://github.com/org/repo', '_blank');
    expect(opened).toEqual([['https://github.com/org/repo', '_blank', undefined]]);
    expect(win.location.assign).not.toHaveBeenCalled();
  });

  it('changes nothing outside a frame, and undoes itself', () => {
    const top = fakeWindow({ framed: false });
    const open = top.win.open;
    keepOwnLinksInFrame(top.win, [APP]);
    expect(top.win.open).toBe(open);
    expect(top.listeners).toHaveLength(0);

    const framed = fakeWindow();
    const before = framed.win.open;
    const undo = keepOwnLinksInFrame(framed.win, [APP]);
    expect(framed.win.open).not.toBe(before);
    undo();
    expect(framed.win.open).toBe(before);
    expect(framed.listeners).toHaveLength(0);
  });
});
