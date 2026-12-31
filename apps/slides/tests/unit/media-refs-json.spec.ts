/**
 * Turning signed media URLs back into references takes the URL and nothing
 * else. What follows one depends on where it sits: a quote or a backslash
 * escape in a code block's JSON, a backtick, a comma or a semicolon in the code
 * itself, a comma in a `srcset` or `data-background-video` list, `)` or
 * `&quot;` in an inline style.
 */

import { test, expect } from '@playwright/test';
import { canonicalMediaUrls } from '../../app/utils/mediaRefs.ts';

const HOST = 'content.test';
const CLASSROOM = '11111111-2222-4333-8444-555555555555';
const MEDIA_ID = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const OTHER_ID = 'bbbbbbbb-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const urlOf = (id: string, variant = 'orig.png') =>
  `https://${HOST}/c/${CLASSROOM}/media/${id}/${variant}?p=edit&v=1&exp=1790000000&sig=AbC_dE-f`;
const URL_SIGNED = urlOf(MEDIA_ID);
const URL_OTHER = urlOf(OTHER_ID, 'web-0123456789ab.mp4');
const REF = `media://${MEDIA_ID}`;
const REF_OTHER = `media://${OTHER_ID}`;
const scope = { host: HOST, classroomId: CLASSROOM };
const canonical = (html: string) => canonicalMediaUrls(html, scope);

/** The code with both URLs written as their references: what must be left. */
const asRefs = (code: string) => code.replaceAll(URL_SIGNED, REF).replaceAll(URL_OTHER, REF_OTHER);

const slideWith = (json: string) =>
  `<h2>Try it</h2><div class="sandpack-embed"><script type="application/json" data-sandpack-files="">${json}</script></div>`;
const jsonIn = (html: string) => /<script[^>]*>([\s\S]*)<\/script>/.exec(html)![1];

/** Code an author may write around a media URL. */
const CODE: Array<[string, string]> = [
  ['in double quotes', `const image = "${URL_SIGNED}";\nshow(image);`],
  ['in single quotes', `const image = '${URL_SIGNED}';show(image);`],
  ['in a template string', `const image=\`${URL_SIGNED}\`;show(image);`],
  ['before a placeholder', `\`${URL_SIGNED}\${more}\`;show();`],
  ['inside a placeholder', `\`\${"${URL_SIGNED}"}\`;show();`],
  ['before a semicolon', `${URL_SIGNED};show();`],
  ['before a square bracket', `[${URL_SIGNED}](text)`],
  ['before a round bracket', `[text](${URL_SIGNED}).`],
  ['before a brace', `{image:${URL_SIGNED}}`],
  ['before a comma', `${URL_SIGNED},show()`],
  ['before a space', `${URL_SIGNED} show()`],
  ['before a tab', `${URL_SIGNED}\tshow();`],
  ['before a line end', `// ${URL_SIGNED}\nshow();`],
  ['before a Windows line end', `// ${URL_SIGNED}\r\nshow();`],
  ['before a backslash', `${URL_SIGNED}\\n and more`],
  ['before a pipe', `| ${URL_SIGNED}| cell |`],
  ['before a star', `**${URL_SIGNED}** bold`],
  ['before a tilde', `~~${URL_SIGNED}~~`],
  ['at the end of a sentence', `See ${URL_SIGNED}. Then run it.`],
  ['before a question mark', `Is it ${URL_SIGNED}? Yes.`],
  ['before a colon', `${URL_SIGNED}: the picture`],
  ['before an exclamation mark', `${URL_SIGNED}! now`],
  ['before two ampersands', `${URL_SIGNED}&&show()`],
  ['before a tag', `<b>${URL_SIGNED}</b>`],
  ['on its own', URL_SIGNED],
  ['at the very start', `${URL_SIGNED}\nshow();`],
  ['at the very end', `show(); // ${URL_SIGNED}`],
  ['with a fragment', `const clip = "${URL_OTHER}#t=5";play(clip);`],
  ['with a fragment of two numbers', `play(\`${URL_OTHER}#t=5,10\`);`],
  ['twice on one line', `["${URL_SIGNED}","${URL_OTHER}"];show();`],
  ['twice with only a comma between', `${URL_SIGNED},${URL_OTHER};show()`],
  ['three times in a template string', `\`${URL_SIGNED}|${URL_OTHER}|${URL_SIGNED}\`;show()`],
  ['beside a reference', `const a=\`${REF_OTHER}\`,b=\`${URL_SIGNED}\`;show(a,b);`],
  ['in an html file', `<img src="${URL_SIGNED}"><p>after</p>`],
  ['in a css file', `a{background:url(${URL_SIGNED});color:red}`],
];

for (const [where, code] of CODE) {
  test(`a URL ${where} is replaced and the code around it stays`, () => {
    const json = JSON.stringify({ '/index.js': code, '/other.js': 'after()' });
    for (const stored of [
      json,
      json.replaceAll('<', '\\u003c'),
      json.replaceAll('\\"', '\\u0022').replaceAll("'", '\\u0027'),
    ]) {
      const files = JSON.parse(jsonIn(canonical(slideWith(stored))));
      expect(files).toEqual({ '/index.js': asRefs(code), '/other.js': 'after()' });
    }
    // The same code as plain text, and again: nothing more changes.
    const plain = `\n${code}\n`;
    expect(canonical(plain)).toBe(asRefs(plain));
    expect(canonical(canonical(plain))).toBe(canonical(plain));
  });
}

test('the ampersands of the query may be escaped', () => {
  for (const amp of ['&amp;', '&amp;amp;', '&#38;', '&#x26;', '\\u0026']) {
    const url = URL_SIGNED.replaceAll('&', amp);
    expect(canonical(`<b title="${url}">\`${url}\`;x</b>`)).toBe(
      `<b title="${REF}">\`${REF}\`;x</b>`
    );
  }
});

test('an HTML-escaped character after the URL is not part of it', () => {
  const url = URL_SIGNED.replaceAll('&', '&amp;');
  for (const after of ['&quot;', '&#34;', '&#39;', '&apos;', '&lt;', '&gt;', '&nbsp;', '&#x27;']) {
    expect(canonical(`${after}${url}${after}x=1`)).toBe(`${after}${REF}${after}x=1`);
  }
});

test('every URL of a list is replaced', () => {
  const a = URL_SIGNED.replaceAll('&', '&amp;');
  const b = URL_OTHER.replaceAll('&', '&amp;');
  expect(canonical(`<section data-background-video="${b},${a}"><p>x</p></section>`)).toBe(
    `<section data-background-video="${REF_OTHER},${REF}"><p>x</p></section>`
  );
  expect(canonical(`<img srcset="${a} 1x,${b} 2x, ${a} 3x">`)).toBe(
    `<img srcset="${REF} 1x,${REF_OTHER} 2x, ${REF} 3x">`
  );
  expect(canonical(`${URL_OTHER},${URL_SIGNED}`)).toBe(`${REF_OTHER},${REF}`);
});

test('an inline style keeps everything after its url()', () => {
  const url = URL_SIGNED.replaceAll('&', '&amp;');
  for (const quote of ['', '&quot;', '&#39;', "'"]) {
    expect(canonical(`<p style="background:url(${quote}${url}${quote});color:red">x</p>`)).toBe(
      `<p style="background:url(${quote}${REF}${quote});color:red">x</p>`
    );
  }
});

test('an attribute that is one URL with a fragment becomes the bare reference', () => {
  // A reference with a fragment has no URL when the deck is read.
  expect(canonical(`<video src="${URL_OTHER}#t=5"></video>`)).toBe(
    `<video src="${REF_OTHER}"></video>`
  );
  expect(canonical(`${URL_OTHER}#t=5`)).toBe(REF_OTHER);
});

test('a download link, a URL without a query and an uppercase id are replaced', () => {
  expect(canonical(`\`${URL_SIGNED}&dl=bm90ZXMucGRm\`;x`)).toBe(`\`${REF}\`;x`);
  expect(canonical(`\`${URL_SIGNED.split('?')[0]}\`;x`)).toBe(`\`${REF}\`;x`);
  expect(canonical(`See ${URL_SIGNED.split('?')[0]}.`)).toBe(`See ${REF}.`);
  expect(canonical(`\`${URL_SIGNED.replace(MEDIA_ID, MEDIA_ID.toUpperCase())}\`;x`)).toBe(
    `\`${REF}\`;x`
  );
});

test('references, other hosts, other classes and other paths are left alone', () => {
  for (const text of [
    `const a=\`${REF}\`;show(a);`,
    `\`${URL_SIGNED.replace(HOST, 'elsewhere.example')}\`;x`,
    `\`${URL_SIGNED.replace(HOST, `${HOST}.elsewhere.example`)}\`;x`,
    `\`${URL_SIGNED.replace(CLASSROOM, '99999999-2222-4333-8444-555555555555')}\`;x`,
    `\`${URL_SIGNED.replace('/media/', '/blob/')}\`;x`,
    `\`https://${HOST}/c/${CLASSROOM}/media/not-an-id/orig.png?sig=x\`;x`,
  ]) {
    expect(canonical(text)).toBe(text);
  }
});
