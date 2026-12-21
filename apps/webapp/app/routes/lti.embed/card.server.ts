/**
 * The card `/lti/embed` shows a browser with no launch session of the course
 * link the plugin names, and what it is built from. Server-only: a route
 * module's other exports reach the browser bundle.
 */
import { escapeHtml, framedPage } from '@classmoji/auth/lti';
import { COURSERA_FRAME_ORIGINS } from '@classmoji/utils/lti-frame';

/** Who may frame it: Coursera's page and the plugin's frame. */
export const FRAME_SOURCES = COURSERA_FRAME_ORIGINS;

/**
 * The card's referrer policy. Safari gives a tab the policy of the page that
 * opened it, for every page later loaded there that sends none (Coursera's
 * item page sends none), and under `no-referrer` or `same-origin` Coursera's
 * launch form posts with `Origin: null`. `strict-origin-when-cross-origin`
 * sends another site this host alone, never the card's query (its course
 * link id and item address).
 */
export const CARD_REFERRER_POLICY = 'strict-origin-when-cross-origin';

/** The course's LTI item the card links to: a `https://www.coursera.org/` URL, normalised, or null. */
export function courseraItemUrl(value: string | null): string | null {
  if (!value || value.length > 2048) return null;
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.host !== 'www.coursera.org') return null;
    if (url.username || url.password) return null;
    return url.href;
  } catch {
    return null;
  }
}

/**
 * This plugin item's own address (`/lti/embed` with its link, item and page or
 * deck), opened by the card's "Open this page in a new tab": a tab is first
 * party, so it reads the browser's own launch session of the link.
 */
export function embedTabUrl(params: {
  link: string | null;
  page: string | null;
  deck: string | null;
  item: string | null;
}): string {
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) if (value) query.set(key, value);
  return `/lti/embed?${query}`;
}

/**
 * The card's script. Continue's click handler asks for storage access before
 * anything else (Safari grants it only inside the tap's gesture), then loads
 * the page again. A refusal (the request rejected, or granted with no access
 * after all) shows the line that says the browser blocked it, with "Open
 * this page in a new tab"; Continue stays for another try.
 */
export const CONTINUE_SCRIPT = `(function () {
  var button = document.getElementById('continue');
  var blocked = document.getElementById('blocked');
  function refused() { blocked.hidden = false; }
  if (typeof document.requestStorageAccess !== 'function') {
    button.addEventListener('click', function () { location.reload(); });
    return;
  }
  button.addEventListener('click', function () {
    document.requestStorageAccess().then(function () {
      if (typeof document.hasStorageAccess !== 'function') return location.reload();
      document.hasStorageAccess().then(function (has) {
        if (has) location.reload();
        else refused();
      }, refused);
    }, refused);
  });
})();`;

/**
 * The card for the class `className` names (null: "Classmoji"), the same for
 * everyone shown it; `tabUrl` is this item's own address (`embedTabUrl`).
 * Opened top level (`topLevel`: the request says `Sec-Fetch-Dest: document`,
 * that address opened in a tab) storage access changes nothing, so the card
 * says only "Open <class> once": no Continue, no script. A request that does
 * not say so keeps Continue.
 */
export function embedCard(
  itemUrl: string | null,
  className: string | null,
  tabUrl: string,
  { topLevel }: { topLevel: boolean }
): Response {
  const name = escapeHtml(className ?? 'Classmoji');
  const open = itemUrl
    ? `<a href="${escapeHtml(itemUrl)}" target="_blank" rel="noopener noreferrer">Open ${name} once</a> to see it here.`
    : `Open ${name} once from this course to see it here.`;
  if (topLevel) {
    return framedPage(`<p>${open}</p>`, {
      frameSources: FRAME_SOURCES,
      referrerPolicy: CARD_REFERRER_POLICY,
    });
  }
  return framedPage(
    `<button id="continue" type="button">Continue</button>
<p>${open}</p>
<div id="blocked" hidden>
<p>Your browser blocked Classmoji here.</p>
<p><a href="${escapeHtml(tabUrl)}" target="_blank" rel="noopener noreferrer">Open this page in a new tab</a></p>
</div>`,
    {
      frameSources: FRAME_SOURCES,
      script: CONTINUE_SCRIPT,
      referrerPolicy: CARD_REFERRER_POLICY,
    }
  );
}
