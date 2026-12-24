/**
 * Links of a confined launch session shown inside the LMS page's frame.
 *
 * Inside Canvas's frame the launch session lives only under Canvas's site
 * (its cookies are partitioned), so a new tab on one of this deployment's
 * hosts opens signed out. In that frame, a link or `window.open` that would
 * open one of our hosts in a new tab opens it in the frame instead; a link to
 * any other site opens as it asks.
 *
 * It acts only inside the LMS page (`insideLmsPage`): a window whose top-level
 * page is one of ours (the webapp opened in a tab, and the pages reader
 * docked in it) is left alone, since a new tab there keeps the session.
 *
 * No credential moves: the frame keeps the session it has.
 */

/** `location.ancestorOrigins`, a `DOMStringList`. */
interface OriginList {
  readonly length: number;
  item?(index: number): string | null;
  readonly [index: number]: string | undefined;
}

/**
 * Whether `win` sits inside the LMS page: framed, under a top-level page that
 * is not one of `own` (our hosts and `win`'s own origin).
 *
 * The top-level page's origin is the last entry of `location.ancestorOrigins`.
 * A confined session's pages may be framed only by its LMS and our own hosts
 * (`frame-ancestors`), so a top-level page that is not ours is the LMS page;
 * a masked one (`null`, under a no-referrer frame) counts as the LMS's too. A
 * browser without the list (or whose read throws, or that lists no ancestor
 * for a framed window) cannot tell the LMS page from our own docked reader,
 * so it counts every frame as inside: a link then stays in the frame it is
 * in, which keeps the session, where a new tab could lose it.
 */
export function insideLmsPage(win: Window, own: readonly string[]): boolean {
  if (win.self === win.top) return false;
  try {
    const ancestors = (win.location as { ancestorOrigins?: OriginList }).ancestorOrigins;
    if (!ancestors || typeof ancestors.length !== 'number' || ancestors.length === 0) return true;
    const last = ancestors.length - 1;
    const top = typeof ancestors.item === 'function' ? ancestors.item(last) : ancestors[last];
    return typeof top !== 'string' || (top !== win.location.origin && !own.includes(top));
  } catch {
    return true;
  }
}

/**
 * Installs the rule in `win` when it sits inside the LMS page
 * (`insideLmsPage`): a link or `window.open` to one of `ownOrigins` (this
 * deployment's hosts; the page's own origin counts too) that would open a new
 * tab opens in the frame, at the address `rewrite` gives it (the app's own
 * params it keeps; by default the link's). Returns the undo.
 */
export function keepOwnLinksInFrame(
  win: Window,
  ownOrigins: readonly string[],
  { rewrite = url => url }: { rewrite?: (url: URL) => URL } = {}
): () => void {
  if (!insideLmsPage(win, ownOrigins)) return () => {};
  const own = new Set([win.location.origin, ...ownOrigins]);
  /** The URL `href` names when it is one of our hosts, else null. */
  const ownUrl = (href: string | URL | null | undefined): URL | null => {
    if (href === null || href === undefined || href === '') return null;
    try {
      const url = new URL(String(href), win.location.href);
      return own.has(url.origin) ? url : null;
    } catch {
      return null;
    }
  };
  const opensElsewhere = (target: string | null | undefined) =>
    !!target && !['_self', '_parent', '_top'].includes(target.toLowerCase());

  const onClick = (event: MouseEvent) => {
    if (event.defaultPrevented || event.button !== 0) return;
    const found = (event.target as Element | null)?.closest?.('a[href]');
    const anchor = found as (Element & { href: string; target: string }) | null | undefined;
    if (!anchor || anchor.hasAttribute('download') || !opensElsewhere(anchor.target)) return;
    const url = ownUrl(anchor.href);
    if (!url) return;
    event.preventDefault();
    win.location.assign(rewrite(url).href);
  };

  const open = win.open;
  const keptOpen: typeof win.open = (href, target, features) => {
    const url = ownUrl(href);
    if (url && (!target || opensElsewhere(target))) {
      win.location.assign(rewrite(url).href);
      return null;
    }
    return open.call(win, href, target, features);
  };

  win.document.addEventListener('click', onClick, true);
  win.open = keptOpen;
  return () => {
    win.document.removeEventListener('click', onClick, true);
    if (win.open === keptOpen) win.open = open;
  };
}
