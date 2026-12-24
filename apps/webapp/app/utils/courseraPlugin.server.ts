/**
 * The Classmoji plugin for Coursera: the zip an OWNER downloads from the
 * course link screen for a Coursera course link and uploads once in the
 * course's Plugin Manager. A plugin item shows a Classmoji page or deck
 * inside the Coursera page, through `/lti/embed` on this webapp's origin.
 *
 * Two files:
 *  - `manifest.json`: its name, the frame's sandbox (scripts, same origin,
 *    forms, pop-ups that leave the sandbox, storage access on a tap), and
 *    configuration examples for this course link (a page and a deck);
 *  - `index.html`: reads the item's configuration from Coursera, frames its
 *    `url` only when that is this webapp's `/lti/embed`, and sets the item's
 *    height.
 *
 * It asks Coursera for no macro: the hashed user id it could fill in is
 * unsigned and never used.
 */
import JSZip from 'jszip';

/** The sandbox Coursera gives the plugin's frame. `allow-popups` lets the card's link open its tab. */
export const COURSERA_PLUGIN_SANDBOX = [
  'allow-scripts',
  'allow-same-origin',
  'allow-forms',
  'allow-popups',
  'allow-popups-to-escape-sandbox',
  'allow-storage-access-by-user-activation',
].join(' ');

const PLUGIN_VERSION = '1.0.0';
const DEFAULT_HEIGHT = '900';
const LTI_ITEM_PLACEHOLDER = 'https://www.coursera.org/learn/COURSE/ungradedLti/ITEM';

/** The embed URL a plugin item's configuration names, for this course link. */
export function courseraEmbedUrl(
  webappOrigin: string,
  linkId: string,
  item: { page: string } | { deck: string }
): string {
  const url = new URL('/lti/embed', webappOrigin);
  url.searchParams.set('link', linkId);
  if ('page' in item) url.searchParams.set('page', item.page);
  else url.searchParams.set('deck', item.deck);
  url.searchParams.set('item', LTI_ITEM_PLACEHOLDER);
  return url.href;
}

export function courseraPluginManifest(webappOrigin: string, linkId: string) {
  return {
    short_name: 'Classmoji',
    name: 'Classmoji',
    description:
      'Shows a Classmoji page or slide deck of this course inside the item, for learners who opened Classmoji from the course.',
    maintainer: { name: 'Classmoji', email: 'hello@classmoji.io' },
    version: PLUGIN_VERSION,
    sandbox: COURSERA_PLUGIN_SANDBOX,
    authorizations: {},
    configurationExamples: [
      {
        name: 'A Classmoji page',
        description:
          'Set page= to the page’s slug and item= to one of this course’s Classmoji LTI items.',
        configuration: {
          url: courseraEmbedUrl(webappOrigin, linkId, { page: 'PAGE-SLUG' }),
          height: DEFAULT_HEIGHT,
        },
      },
      {
        name: 'A Classmoji slide deck',
        description:
          'Set deck= to the deck’s slug and item= to one of this course’s Classmoji LTI items.',
        configuration: {
          url: courseraEmbedUrl(webappOrigin, linkId, { deck: 'DECK-SLUG' }),
          height: DEFAULT_HEIGHT,
        },
      },
    ],
    actionTypes: ['GET_SESSION_CONFIGURATION', 'SET_HEIGHT'],
    macros: [],
    accessibility: {
      mobileCompatibility: { supportsTouch: true, minHeightPx: 0, minWidthPx: 0 },
    },
  };
}

/** JSON safe inside an inline script. */
const scriptJson = (value: unknown) => JSON.stringify(value).replace(/</g, '\\u003c');

export function courseraPluginIndexHtml(webappOrigin: string): string {
  const origin = new URL(webappOrigin).origin;
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>Classmoji</title>
<style>
  html, body { margin: 0; padding: 0; }
  #frame { display: block; width: 100%; border: 0; }
  #note { display: none; padding: 16px; font: 14px system-ui, sans-serif; color: #57606a; }
</style>
</head>
<body>
<iframe id="frame" title="Classmoji" allow="storage-access"></iframe>
<p id="note">This item's configuration needs a Classmoji page or deck URL.</p>
<script src="https://www.coursera.org/widget/coursera-widget-connect-v0.js"></script>
<script>
(function () {
  var ORIGIN = ${scriptJson(origin)};
  var frame = document.getElementById('frame');
  function refuse() {
    frame.style.display = 'none';
    document.getElementById('note').style.display = 'block';
  }
  function embedUrl(value) {
    try {
      var url = new URL(String(value));
      return url.origin === ORIGIN && url.pathname === '/lti/embed' ? url.href : null;
    } catch (e) {
      return null;
    }
  }
  if (!window.courseraApi) return refuse();
  window.courseraApi.callMethod({
    type: 'GET_SESSION_CONFIGURATION',
    onSuccess: function (config) {
      config = config || {};
      var src = embedUrl(config.url);
      if (!src) return refuse();
      var height = Math.min(Math.max(parseInt(config.height, 10) || ${DEFAULT_HEIGHT}, 200), 4000);
      frame.style.height = height + 'px';
      frame.src = src;
      window.courseraApi.callMethod({ type: 'SET_HEIGHT', data: { height: height } });
    },
    onError: refuse
  });
})();
</script>
</body>
</html>
`;
}

/** The plugin's zip for this course link. */
export async function courseraPluginZip(
  webappOrigin: string,
  linkId: string
): Promise<ArrayBuffer> {
  const zip = new JSZip();
  zip.file(
    'manifest.json',
    `${JSON.stringify(courseraPluginManifest(webappOrigin, linkId), null, 2)}\n`
  );
  zip.file('index.html', courseraPluginIndexHtml(webappOrigin));
  return zip.generateAsync({ type: 'arraybuffer', compression: 'DEFLATE' });
}
