/**
 * Where a signed media URL ends, for the two passes that turn one back into a
 * reference inside a whole text: the class import (`rewriteMediaRefs`) and the
 * last resort of a deck save (`stripSignedMediaUrls`). Both take the URL and
 * leave everything around it.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@classmoji/database', () => ({
  default: () => {
    throw new Error('no database in this test');
  },
}));

const { collectMediaRefs, rewriteMediaRefs } = await import('../mediaImportCopy.ts');
const { stripSignedMediaUrls } = await import('../../classmoji/contentDelivery.service.ts');

const ORIGIN = 'https://content.test';
const CLASSROOM = '11111111-2222-4333-8444-555555555555';
const OTHER_CLASSROOM = '99999999-2222-4333-8444-555555555555';
const MEDIA_ID = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const OTHER_ID = 'bbbbbbbb-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const urlOf = (id: string, variant: string) =>
  `${ORIGIN}/c/${CLASSROOM}/media/${id}/${variant}?p=edit&v=1&exp=1790000000&sig=AbC_dE-f`;
const URL_SIGNED = urlOf(MEDIA_ID, 'orig.png');
const URL_OTHER = urlOf(OTHER_ID, 'web-0123456789ab.mp4');
const REF = `media://${MEDIA_ID}`;
const REF_OTHER = `media://${OTHER_ID}`;

const asRefs = (code: string) => code.replaceAll(URL_SIGNED, REF).replaceAll(URL_OTHER, REF_OTHER);

type StripContext = Parameters<typeof stripSignedMediaUrls>[0];
const ctx = {
  classroom: { id: CLASSROOM, content_delivery_enabled: true },
  tier: 'edit',
} as unknown as StripContext;

const passes: Array<[string, (text: string) => string]> = [
  ['rewriteMediaRefs', text => rewriteMediaRefs(text, CLASSROOM, new Map())],
  ['stripSignedMediaUrls', text => stripSignedMediaUrls(ctx, text)],
];

let savedOrigin: string | undefined;
beforeEach(() => {
  savedOrigin = process.env.CONTENT_DELIVERY_ORIGIN;
  process.env.CONTENT_DELIVERY_ORIGIN = ORIGIN;
});
afterEach(() => {
  if (savedOrigin === undefined) delete process.env.CONTENT_DELIVERY_ORIGIN;
  else process.env.CONTENT_DELIVERY_ORIGIN = savedOrigin;
});

const CODE: Array<[string, string]> = [
  ['in double quotes', `const image = "${URL_SIGNED}";\nshow(image);`],
  ['in single quotes', `const image = '${URL_SIGNED}';show(image);`],
  ['in a template string', `const image=\`${URL_SIGNED}\`;show(image);`],
  ['before a placeholder', `\`${URL_SIGNED}\${more}\`;show();`],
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
  ['at the end of a sentence', `See ${URL_SIGNED}. Then run it.`],
  ['before a question mark', `Is it ${URL_SIGNED}? Yes.`],
  ['before two ampersands', `${URL_SIGNED}&&show()`],
  ['before a tag', `<b>${URL_SIGNED}</b>`],
  ['on its own', URL_SIGNED],
  ['at the very start', `${URL_SIGNED}\nshow();`],
  ['at the very end', `show(); // ${URL_SIGNED}`],
  ['with a fragment', `const clip = "${URL_OTHER}#t=5";play(clip);`],
  ['with a fragment and no space before it', `clip="${URL_OTHER}#t=5";play(clip);`],
  ['with a fragment in an object', `play({clip:"${URL_OTHER}#t=5"});`],
  ['with a fragment in quoted JSON', `play({"clip":"${URL_OTHER}#t=5"});`],
  ['with a fragment after a comparison', `if (a<b) clip="${URL_OTHER}#t=5";`],
  ['with a fragment after a tag', `<video title="a > b" controls></video> clip="${URL_OTHER}#t=5"`],
  ['with a fragment of two numbers', `play(\`${URL_OTHER}#t=5,10\`);`],
  ['twice with only a comma between', `${URL_SIGNED},${URL_OTHER};show()`],
  ['three times in a template string', `\`${URL_SIGNED}|${URL_OTHER}|${URL_SIGNED}\`;show()`],
  ['beside a reference', `const a=\`${REF_OTHER}\`,b=\`${URL_SIGNED}\`;show(a,b);`],
  ['in a css file', `a{background:url(${URL_SIGNED});color:red}`],
];

describe.each(passes)('%s', (_name, pass) => {
  it.each(CODE)('a URL %s: the code around it stays', (_where, code) => {
    expect(pass(`\n${code}\n`)).toBe(asRefs(`\n${code}\n`));
    expect(pass(pass(code))).toBe(pass(code));
    // In a document's JSON, and in a code block's JSON inside a deck's JSON.
    const once = JSON.stringify({ files: { '/index.js': `\n${code}\n`, '/b.js': 'after()' } });
    expect(JSON.parse(pass(once)).files).toEqual({
      '/index.js': asRefs(`\n${code}\n`),
      '/b.js': 'after()',
    });
    const twice = JSON.stringify({ html: `<script type="application/json">${once}</script>` });
    expect(JSON.parse(pass(twice)).html).toBe(asRefs(JSON.parse(twice).html as string));
  });

  it('takes a query with escaped ampersands, and no escaped character after it', () => {
    for (const amp of ['&amp;', '&amp;amp;', '&#38;', '&#x26;', '\\u0026']) {
      const url = URL_SIGNED.replaceAll('&', amp);
      expect(pass(`<b title="${url}">\`${url}\`;x</b>`)).toBe(`<b title="${REF}">\`${REF}\`;x</b>`);
    }
    const url = URL_SIGNED.replaceAll('&', '&amp;');
    for (const after of ['&quot;', '&#34;', '&#39;', '&apos;', '&lt;', '&gt;', '&nbsp;']) {
      expect(pass(`${after}${url}${after}x=1`)).toBe(`${after}${REF}${after}x=1`);
    }
  });

  it('replaces every URL of a list and keeps the rest of an inline style', () => {
    const a = URL_SIGNED.replaceAll('&', '&amp;');
    const b = URL_OTHER.replaceAll('&', '&amp;');
    expect(pass(`<section data-background-video="${b},${a}">`)).toBe(
      `<section data-background-video="${REF_OTHER},${REF}">`
    );
    expect(pass(`<img srcset="${a} 1x,${b} 2x, ${a} 3x">`)).toBe(
      `<img srcset="${REF} 1x,${REF_OTHER} 2x, ${REF} 3x">`
    );
    for (const quote of ['', '&quot;', "'"]) {
      expect(pass(`<p style="background:url(${quote}${a}${quote});color:red">`)).toBe(
        `<p style="background:url(${quote}${REF}${quote});color:red">`
      );
    }
  });

  it('a value that is one URL with a fragment becomes the bare reference', () => {
    // A reference with a fragment has no URL when the document is read.
    const video = `<video src="${URL_OTHER}#t=5"></video>`;
    const block = { type: 'video', props: { url: `${URL_OTHER}#t=5` } };
    expect(pass(video)).toBe(`<video src="${REF_OTHER}"></video>`);
    expect(pass(JSON.stringify({ html: video }))).toBe(
      JSON.stringify({ html: `<video src="${REF_OTHER}"></video>` })
    );
    for (const space of [0, 2]) {
      expect(JSON.parse(pass(JSON.stringify(block, null, space))).props.url).toBe(REF_OTHER);
    }
  });

  it('leaves references, other classes and other paths alone', () => {
    for (const text of [
      `const a=\`${REF}\`;show(a);`,
      `\`${URL_SIGNED.replace(CLASSROOM, OTHER_CLASSROOM)}\`;x`,
      `"${URL_SIGNED.replace(CLASSROOM, OTHER_CLASSROOM)}#t=5"`,
      `\`${URL_SIGNED.replace('/media/', '/blob/')}\`;x`,
      `\`${ORIGIN}/c/${CLASSROOM}/media/not-an-id/orig.png?sig=x\`;x`,
    ]) {
      expect(pass(text)).toBe(text);
    }
  });
});

it('stripSignedMediaUrls leaves another host alone', () => {
  const text = `\`${URL_SIGNED.replace('content.test', 'elsewhere.example')}\`;x`;
  expect(stripSignedMediaUrls(ctx, text)).toBe(text);
});

it('collectMediaRefs finds every URL of a list', () => {
  expect([...collectMediaRefs(`"${URL_SIGNED},${URL_OTHER}"`, CLASSROOM).ids]).toEqual([
    MEDIA_ID,
    OTHER_ID,
  ]);
  expect([...collectMediaRefs(`\`${URL_SIGNED}|${URL_OTHER}\``, CLASSROOM).ids]).toEqual([
    MEDIA_ID,
    OTHER_ID,
  ]);
});
