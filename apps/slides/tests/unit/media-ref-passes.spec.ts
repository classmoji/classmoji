/**
 * One table of slides through every pass that turns a signed media URL back
 * into its reference. The editor and the server each hold a copy of the
 * pattern (`mediaRefs.ts` in this app imports nothing); this keeps the two
 * giving the same answer.
 */

import { test, expect } from '@playwright/test';
import { rewriteMediaRefs } from '../../../../packages/services/src/media/mediaImportCopy.ts';
import { stripSignedMediaUrls } from '../../../../packages/services/src/classmoji/contentDelivery.service.ts';
import { canonicalMediaUrls } from '../../app/utils/mediaRefs.ts';

const HOST = 'content.test';
const CLASSROOM = '11111111-2222-4333-8444-555555555555';
const MEDIA_ID = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const OTHER_ID = 'bbbbbbbb-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const urlOf = (id: string, variant: string) =>
  `https://${HOST}/c/${CLASSROOM}/media/${id}/${variant}?p=edit&v=1&exp=1790000000&sig=AbC_dE-f`;
const URL_A = urlOf(MEDIA_ID, 'orig.png');
const URL_B = urlOf(OTHER_ID, 'web-0123456789ab.mp4');
const REF_A = `media://${MEDIA_ID}`;
const REF_B = `media://${OTHER_ID}`;
const ELSEWHERE = URL_A.replace(HOST, 'elsewhere.example').replace(CLASSROOM, OTHER_ID);

const ctx = {
  classroom: { id: CLASSROOM, content_delivery_enabled: true },
  tier: 'edit',
} as unknown as Parameters<typeof stripSignedMediaUrls>[0];

const PASSES: Array<[string, (html: string) => string]> = [
  ['the editor', html => canonicalMediaUrls(html, { host: HOST, classroomId: CLASSROOM })],
  ['the class import', html => rewriteMediaRefs(html, CLASSROOM, new Map())],
  ['the last resort of a deck save', html => stripSignedMediaUrls(ctx, html)],
];

let savedOrigin: string | undefined;
test.beforeEach(() => {
  savedOrigin = process.env.CONTENT_DELIVERY_ORIGIN;
  process.env.CONTENT_DELIVERY_ORIGIN = `https://${HOST}`;
});
test.afterEach(() => {
  if (savedOrigin === undefined) delete process.env.CONTENT_DELIVERY_ORIGIN;
  else process.env.CONTENT_DELIVERY_ORIGIN = savedOrigin;
});

/** Each URL written as its reference; everything around it as it was. */
const asRefs = (text: string) => text.replaceAll(URL_A, REF_A).replaceAll(URL_B, REF_B);

/** What an author may write around a URL. */
const CODE = [
  `const image = "${URL_A}";show(image);`,
  `const image = '${URL_A}';show(image);`,
  `const image=\`${URL_A}\`;show(image);`,
  `\`${URL_A}\${more}\`;show();`,
  `[${URL_A}](text) and [text](${URL_A}).`,
  `{image:${URL_A}};${URL_B};`,
  `${URL_A},${URL_B},show()`,
  `| ${URL_A}| cell |`,
  `**${URL_A}** and ~~${URL_B}~~`,
  `See ${URL_A}. Is it ${URL_B}? Yes: ${URL_A}!`,
  `${URL_A}&&show()`,
  `// ${URL_A}\r\nshow();\t// ${URL_B}\n`,
  `const a=\`${REF_B}\`,b=\`${URL_A}\`;show(a,b);`,
  `a{background:url(${URL_A});color:red}`,
  `clip="${URL_B}#t=5";play(clip);`,
  `clip = "${URL_B}#t=5";play(clip);`,
  `clip='${URL_B}#t=5';play(clip);`,
  `play({clip:"${URL_B}#t=5"});`,
  `play({"clip":"${URL_B}#t=5,10"});`,
  `play(\`${URL_B}#t=5,10\`);`,
  `if (a < b) clip="${URL_B}#t=5";`,
  `if (a<b) clip="${URL_B}#t=5";`,
  `const other=\`${ELSEWHERE}\`;show(other);`,
];

const titleOf = (code: string) =>
  JSON.stringify(
    code.replaceAll(URL_A, 'URL').replaceAll(URL_B, 'URL').replaceAll(ELSEWHERE, 'ELSEWHERE')
  );

const embed = (json: string) =>
  `<h2>Try it</h2><div class="sandpack-embed"><script type="application/json" data-sandpack-files="">${json}</script></div>`;

/** Whole slides, and what must be stored for each. */
const SLIDES: Array<[string, string, string]> = [
  ...CODE.map((code): [string, string, string] => {
    const html = `<pre><code>${code}</code></pre>`;
    return [`shown code: ${titleOf(code)}`, html, asRefs(html)];
  }),
  ...[...CODE, `<video src="${URL_B}#t=5"></video>`].map((code): [string, string, string] => {
    const html = embed(JSON.stringify({ '/index.js': code, '/other.js': 'after()' }));
    return [`a playground: ${titleOf(code)}`, html, asRefs(html)];
  }),
  [
    'a video that starts later',
    `<video controls="" title="a > b" src="${URL_B}#t=5"></video><p>after</p>`,
    `<video controls="" title="a > b" src="${REF_B}"></video><p>after</p>`,
  ],
  [
    'an attribute with escaped ampersands',
    `<img src="${URL_A.replaceAll('&', '&amp;')}"><p>after</p>`,
    `<img src="${REF_A}"><p>after</p>`,
  ],
  [
    'a list of background videos',
    `<section data-background-video="${URL_B},${URL_A}"><p>after</p></section>`,
    `<section data-background-video="${REF_B},${REF_A}"><p>after</p></section>`,
  ],
  [
    'a srcset',
    `<img srcset="${URL_A} 1x,${URL_B} 2x, ${URL_A} 3x">`,
    `<img srcset="${REF_A} 1x,${REF_B} 2x, ${REF_A} 3x">`,
  ],
  [
    'an inline style',
    `<p style="background:url(&quot;${URL_A.replaceAll('&', '&amp;')}&quot;);color:red">x</p>`,
    `<p style="background:url(&quot;${REF_A}&quot;);color:red">x</p>`,
  ],
  ['a section attribute on its own', `${URL_B}#t=5`, REF_B],
];

for (const [what, html, stored] of SLIDES) {
  test(`every pass stores the same for ${what}`, () => {
    for (const [name, pass] of PASSES) {
      expect(pass(html), name).toBe(stored);
      expect(pass(stored), `${name}, again`).toBe(stored);
    }
  });
}
