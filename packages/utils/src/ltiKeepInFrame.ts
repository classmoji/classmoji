/**
 * Links of a confined launch session shown inside the LMS page's frame.
 *
 * Inside Canvas's frame the launch session lives only under Canvas's site
 * (its cookies are partitioned), so a new tab on one of this deployment's
 * hosts opens signed out. In that frame, a link or `window.open` that would
 * open one of our hosts in a new tab opens it in the frame instead; a link to
 * any other site opens as it asks. Outside a frame nothing changes.
 *
 * No credential moves: the frame keeps the session it has.
 */

/**
 * Installs the rule in `win` when it is a frame: `ownOrigins` are this
 * deployment's hosts (the page's own origin counts too). Returns the undo.
 */
export function keepOwnLinksInFrame(win: Window, ownOrigins: readonly string[]): () => void {
  if (win.self === win.top) return () => {};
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
    win.location.assign(url.href);
  };

  const open = win.open;
  const keptOpen: typeof win.open = (href, target, features) => {
    const url = ownUrl(href);
    if (url && (!target || opensElsewhere(target))) {
      win.location.assign(url.href);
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
