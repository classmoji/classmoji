/**
 * Turning signed media URLs back into references inside a block's stored JSON
 * (a code block's files): a URL there is followed by a JSON escape, `\"` or
 * `\n`, which is not part of it.
 */

import { test, expect } from '@playwright/test';
import { canonicalMediaUrls } from '../../app/utils/mediaRefs.ts';

const HOST = 'content.test';
const CLASSROOM = '11111111-2222-4333-8444-555555555555';
const MEDIA_ID = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const URL_SIGNED = `https://${HOST}/c/${CLASSROOM}/media/${MEDIA_ID}/orig.png?e=1&s=aaa`;
const scope = { host: HOST, classroomId: CLASSROOM };

const slideWith = (json: string) =>
  `<h2>Try it</h2><div class="sandpack-embed"><script type="application/json" data-sandpack-files="">${json}</script></div>`;
const jsonIn = (html: string) => /<script[^>]*>([\s\S]*)<\/script>/.exec(html)![1];

for (const [where, code] of [
  ['in double quotes', `const image = "${URL_SIGNED}";\nshow(image);`],
  ['at the end of a line', `// ${URL_SIGNED}\nshow();`],
  ['before a tab', `${URL_SIGNED}\tshow();`],
  ['in single quotes', `const image = '${URL_SIGNED}';`],
]) {
  test(`a URL ${where} is replaced and the JSON stays whole`, () => {
    const html = slideWith(JSON.stringify({ '/index.js': code }));
    const files = JSON.parse(jsonIn(canonicalMediaUrls(html, scope)));
    expect(files['/index.js']).toBe(code.replace(URL_SIGNED, `media://${MEDIA_ID}`));
  });
}
