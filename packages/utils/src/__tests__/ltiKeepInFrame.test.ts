/**
 * A confined launch session inside the LMS page's frame: a link or
 * `window.open` to one of our hosts that would open a new tab opens in the
 * frame instead (a new tab would be signed out under Canvas's partitioned
 * cookies); any other site opens as asked. A window whose top-level page is
 * ours (an unframed window, or the pages reader docked in a top-level webapp)
 * is left alone; without `location.ancestorOrigins` every frame counts as
 * inside the LMS page.
 */

import { describe, expect, it, vi } from 'vitest';
import { insideLmsPage, keepOwnLinksInFrame } from '../ltiKeepInFrame.ts';

const APP = 'https://app.classmoji.test';
const PAGES = 'https://pages.classmoji.test';
const CANVAS = 'https://school.instructure.com';
const OWN = [APP, PAGES];

/** `location.ancestorOrigins` as a browser gives it: a DOMStringList, nearest first. */
const originList = (origins: string[]) => {
  const list: Record<number, string> & { length: number; item(i: number): string | null } = {
    length: origins.length,
    item: (i: number) => origins[i] ?? null,
  };
  origins.forEach((origin, i) => (list[i] = origin));
  return list;
};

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

type Ancestors = string[] | 'absent' | 'throws';

function fakeWindow({
  framed = true,
  ancestors = [CANVAS] as Ancestors,
}: { framed?: boolean; ancestors?: Ancestors } = {}) {
  const listeners: ((event: unknown) => void)[] = [];
  const opened: unknown[][] = [];
  const win = {
    location: { origin: APP, href: `${APP}/student/c1`, assign: vi.fn() } as Record<
      string,
      unknown
    >,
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
  if (ancestors === 'throws') {
    Object.defineProperty(win.location, 'ancestorOrigins', {
      get: () => {
        throw new Error('Permission denied');
      },
    });
  } else if (ancestors !== 'absent') {
    (win.location as unknown as Record<string, unknown>).ancestorOrigins = originList(
      framed ? ancestors : []
    );
  }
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
    keepOwnLinksInFrame(win, OWN);
    const event = click(new FakeAnchor(`${PAGES}/c1/page-1`, '_blank'));
    expect(event.defaultPrevented).toBe(true);
    expect(win.location.assign).toHaveBeenCalledWith(`${PAGES}/c1/page-1`);
    expect(win.open('/student/c1/slides', '_blank')).toBeNull();
    expect(win.location.assign).toHaveBeenLastCalledWith(`${APP}/student/c1/slides`);
    expect(opened).toEqual([]);
  });

  it('leaves another site, a download and a same-frame link alone', () => {
    const { win, click, opened } = fakeWindow();
    keepOwnLinksInFrame(win, OWN);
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
    keepOwnLinksInFrame(top.win, OWN);
    expect(top.win.open).toBe(open);
    expect(top.listeners).toHaveLength(0);

    const framed = fakeWindow();
    const before = framed.win.open;
    const undo = keepOwnLinksInFrame(framed.win, OWN);
    expect(framed.win.open).not.toBe(before);
    undo();
    expect(framed.win.open).toBe(before);
    expect(framed.listeners).toHaveLength(0);
  });

  it('leaves our own docked reader alone when the top-level page is ours', () => {
    // The pages reader docked in the webapp opened in a tab.
    const docked = fakeWindow({ ancestors: [APP] });
    const open = docked.win.open;
    keepOwnLinksInFrame(docked.win, OWN);
    expect(docked.win.open).toBe(open);
    expect(docked.listeners).toHaveLength(0);
    expect(docked.click(new FakeAnchor(`${PAGES}/c1/page-2`, '_blank')).defaultPrevented).toBe(
      false
    );
  });

  it('acts in the reader docked in the webapp inside the LMS page', () => {
    // Nearest first: the webapp's frame, then Canvas at the top.
    const nested = fakeWindow({ ancestors: [APP, CANVAS] });
    keepOwnLinksInFrame(nested.win, OWN);
    expect(nested.click(new FakeAnchor(`${PAGES}/c1/page-2`, '_blank')).defaultPrevented).toBe(
      true
    );
  });
});

describe('keepOwnLinksInFrame’s rewrite', () => {
  // MUTATION: assign the link's own address, not the rewritten one → this fails.
  it('opens a kept link at the address the app gives it, from a link or window.open', () => {
    const { win, click, opened } = fakeWindow();
    const rewrite = vi.fn((url: URL) => new URL(`${url.href}?embed=true`));
    keepOwnLinksInFrame(win, OWN, { rewrite });
    click(new FakeAnchor(`${PAGES}/c1/page-1`, '_blank'));
    expect(win.location.assign).toHaveBeenLastCalledWith(`${PAGES}/c1/page-1?embed=true`);
    win.open(`${PAGES}/c1/page-2`, '_blank');
    expect(win.location.assign).toHaveBeenLastCalledWith(`${PAGES}/c1/page-2?embed=true`);
    expect(opened).toEqual([]);
    // Another site is never handed to it.
    click(new FakeAnchor('https://example.org/x', '_blank'));
    expect(rewrite).toHaveBeenCalledTimes(2);
  });
});

describe('insideLmsPage', () => {
  const inside = (opts: Parameters<typeof fakeWindow>[0]) =>
    insideLmsPage(fakeWindow(opts).win, OWN);

  it('reads the top-level page from location.ancestorOrigins', () => {
    expect(inside({ ancestors: [CANVAS] })).toBe(true);
    expect(inside({ ancestors: [APP, CANVAS] })).toBe(true);
    expect(inside({ ancestors: [APP] })).toBe(false);
    expect(inside({ ancestors: [PAGES] })).toBe(false);
    expect(inside({ ancestors: [CANVAS, APP] })).toBe(false);
    // A masked top-level page (a no-referrer frame) is not ours: the LMS's.
    expect(inside({ ancestors: ['null'] })).toBe(true);
  });

  it('counts every frame as inside when the browser cannot say', () => {
    expect(inside({ ancestors: 'absent' })).toBe(true);
    expect(inside({ ancestors: 'throws' })).toBe(true);
    expect(inside({ ancestors: [] })).toBe(true);
  });

  it('is never inside for a top-level window', () => {
    expect(inside({ framed: false, ancestors: 'absent' })).toBe(false);
    expect(inside({ framed: false, ancestors: 'throws' })).toBe(false);
  });
});
