/**
 * The card `/lti/embed` shows a browser with no launch session of the course
 * link the plugin names, and what it is built from. Server-only: a route
 * module's other exports reach the browser bundle.
 */
import { escapeHtml, framedPage } from '@classmoji/auth/lti';
import { COURSERA_FRAME_ORIGINS } from '@classmoji/utils/lti-frame';

/** Who may frame it: Coursera's page and the plugin's frame. */
export const FRAME_SOURCES = COURSERA_FRAME_ORIGINS;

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
 * The card's script. Continue's click handler asks for storage access before
 * anything else (Safari grants it only inside the tap's gesture), then loads
 * the page again; a refusal does nothing.
 */
export const CONTINUE_SCRIPT = `(function () {
  var button = document.getElementById('continue');
  if (typeof document.requestStorageAccess !== 'function') {
    button.addEventListener('click', function () { location.reload(); });
    return;
  }
  button.addEventListener('click', function () {
    document.requestStorageAccess().then(function () { location.reload(); }, function () {});
  });
})();`;

/** The card for the class `className` names (null: "Classmoji"), the same for everyone shown it. */
export function embedCard(itemUrl: string | null, className: string | null): Response {
  const name = escapeHtml(className ?? 'Classmoji');
  const open = itemUrl
    ? `<a href="${escapeHtml(itemUrl)}" target="_blank" rel="noopener noreferrer">Open ${name} once</a> to see it here.`
    : `Open ${name} once from this course to see it here.`;
  return framedPage(`<button id="continue" type="button">Continue</button>\n<p>${open}</p>`, {
    frameSources: FRAME_SOURCES,
    script: CONTINUE_SCRIPT,
    referrerPolicy: 'no-referrer',
  });
}
