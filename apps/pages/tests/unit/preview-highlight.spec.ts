/**
 * The rendered preview marks the blocks a pending preview adds or edits
 * against the live page (previewHighlight.ts). Never a diff: removed blocks
 * are only counted.
 */

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { test, expect } from '@playwright/test';

import { previewReviewedAsPage } from '../../app/utils/liveGates.ts';
import {
  coverDiffers,
  cssAttrValue,
  hasPreviewChanges,
  previewBlockChanges,
  previewChangesSummary,
  previewHighlightCss,
} from '../../app/components/preview/previewHighlight.ts';

const p = (id: string, text: string, children: unknown[] = []) => ({
  id,
  type: 'paragraph',
  props: { textColor: 'default' },
  content: [{ type: 'text', text, styles: {} }],
  children,
});

test.describe('previewBlockChanges', () => {
  test('edited, added and removed blocks', () => {
    const live = [p('a', 'one'), p('b', 'two'), p('c', 'three')];
    const preview = [p('a', 'one'), p('b', 'TWO'), p('d', 'new')];
    expect(previewBlockChanges(live, preview)).toEqual({
      changed: ['b'],
      added: ['d'],
      removed: 1,
    });
  });

  test('key order and a reorder are not changes', () => {
    const live = [p('a', 'one'), p('b', 'two')];
    const reordered = [
      { children: [], content: live[1].content, props: live[1].props, type: 'paragraph', id: 'b' },
      p('a', 'one'),
    ];
    expect(previewBlockChanges(live, reordered)).toEqual({ changed: [], added: [], removed: 0 });
  });

  test('a nested edit marks the nested block only, not its parent', () => {
    const live = [p('parent', 'list', [p('child', 'old')])];
    const preview = [p('parent', 'list', [p('child', 'new'), p('child2', 'added')])];
    expect(previewBlockChanges(live, preview)).toEqual({
      changed: ['child'],
      added: ['child2'],
      removed: 0,
    });
  });

  test('non-arrays read as empty documents', () => {
    expect(previewBlockChanges(null, [p('a', 'x')])).toEqual({
      changed: [],
      added: ['a'],
      removed: 0,
    });
    expect(previewBlockChanges([p('a', 'x')], undefined).removed).toBe(1);
  });

  test('hasPreviewChanges', () => {
    expect(hasPreviewChanges({ changed: [], added: [], removed: 0 })).toBe(false);
    expect(hasPreviewChanges({ changed: [], added: [], removed: 2 })).toBe(true);
    expect(hasPreviewChanges(null)).toBe(false);
  });
});

test.describe('the highlight stylesheet', () => {
  test('marks each block’s own content row, scoped, light and dark', () => {
    const css = previewHighlightCss({ changed: ['b'], added: ['d'], removed: 0 }, 'scope');
    expect(css).toContain('.scope .bn-block[data-id="b"] > .bn-block-content');
    expect(css).toContain('.scope .bn-block[data-id="d"] > .bn-block-content');
    expect(css).toContain('.dark .scope .bn-block[data-id="b"]');
    expect(css).toContain('.dark .scope .bn-block[data-id="d"]');
  });

  test('nothing to mark is an empty stylesheet', () => {
    expect(previewHighlightCss({ changed: [], added: [], removed: 3 }, 'scope')).toBe('');
  });

  test('an id cannot break out of its selector', () => {
    expect(cssAttrValue('a"] body { x')).toBe('"a\\"] body { x"');
    expect(cssAttrValue('a\\b')).toBe('"a\\\\b"');
    // A line break is escaped, never left raw (it would end the string).
    expect(cssAttrValue('a\nb\rc\fd')).toBe('"a\\a b\\d c\\c d"');
    const css = previewHighlightCss(
      { changed: ['x"]}*{display:none}'], added: [], removed: 0 },
      's'
    );
    expect(css).toContain('[data-id="x\\"]}*{display:none}"]');
  });
});

test.describe('the preview bar summary', () => {
  test('counts from the data', () => {
    expect(previewChangesSummary({ changed: ['a', 'b'], added: ['c'], removed: 1 })).toBe(
      '2 blocks edited · 1 block added · 1 block removed'
    );
    expect(previewChangesSummary({ changed: [], added: [], removed: 0 })).toBeNull();
  });

  test('the viewer is wrapped and styled only for a preview with changes', () => {
    const route = readFileSync(
      fileURLToPath(new URL('../../app/routes/$classroomSlug.$pageId/route.tsx', import.meta.url)),
      'utf8'
    );
    expect(route).toContain("previewHighlightCss(previewChanges, 'preview-highlight')");
    expect(route).toContain('css: previewHighlightStyle,');
    expect(route).toContain('changesSummary={previewSummary}');
    // The shared reader draws the preview the route hands it.
    const reader = readFileSync(
      fileURLToPath(new URL('../../app/components/reader/PageReader.tsx', import.meta.url)),
      'utf8'
    );
    expect(reader).toContain("className={preview?.css ? 'preview-highlight' : undefined}");
    expect(reader).toContain('{preview?.css && <style>{preview.css}</style>}');
  });
});

test('an id cannot close the style element', () => {
  expect(cssAttrValue('</style><script>')).not.toContain('<');
});

test('the mark sits in the gutter, so the first letter is not covered', () => {
  const css = previewHighlightCss({ changed: ['b'], added: ['d'], removed: 0 }, 'scope');
  const rules = css.split('\n').filter(line => line.includes('box-shadow: inset 3px'));
  // Per kind: a plain block, a toggle list item and a toggle heading (light),
  // and one dark rule.
  expect(rules.length).toBe(8);
  // Light rules carry the offset; dark rules only recolour (they inherit it).
  expect(css.match(/padding-left: 0\.75rem; margin-left: -0\.75rem;/g)).toHaveLength(2);
  // A toggle's mark reaches back over its chevron (in the frame since
  // BlockNote 0.56), which is drawn above it; a toggle heading keeps its own
  // room for the chevron.
  // A toggle list item's text starts 32px in (the 24px chevron and an 8px gap).
  expect(css.match(/margin-left: calc\(-32px - 0\.75rem\);/g)).toHaveLength(2);
  expect(css.match(/\+ 24px \+ 0\.75rem\) !important; margin-left: -0\.75rem;/g)).toHaveLength(2);
  expect(css).toContain(
    '.scope .bn-block-outer > .bn-block[data-id="b"] > .bn-toggle-frame > .bn-toggle-button { position: relative; z-index: 1; }'
  );
});

test.describe('a cover change is part of the preview', () => {
  test('coverDiffers', () => {
    const a = { url: 'pages/p/a.png', position: 50 };
    expect(coverDiffers(a, { ...a })).toBe(false);
    expect(coverDiffers(a, { url: 'pages/p/b.png', position: 50 })).toBe(true);
    expect(coverDiffers(a, { ...a, position: 20 })).toBe(true);
    expect(coverDiffers(a, null)).toBe(true);
    expect(coverDiffers(null, a)).toBe(true);
    expect(coverDiffers(null, undefined)).toBe(false);
    expect(coverDiffers({ url: 'x' }, { url: 'x', position: 50 })).toBe(false);
  });

  test('counts as a change and reads in the summary', () => {
    const coverOnly = { changed: [], added: [], removed: 0, coverChanged: true };
    expect(hasPreviewChanges(coverOnly)).toBe(true);
    expect(previewChangesSummary(coverOnly)).toBe('Cover changed');
    expect(previewChangesSummary({ ...coverOnly, changed: ['a'] })).toBe(
      '1 block edited · cover changed'
    );
  });

  test('the preview marks the cover it changes', () => {
    const route = readFileSync(
      fileURLToPath(new URL('../../app/routes/$classroomSlug.$pageId/route.tsx', import.meta.url)),
      'utf8'
    );
    expect(route).toContain('highlighted={isPreview && Boolean(previewChanges?.coverChanged)}');
  });
});

test.describe('one predicate for reviewing a preview as the page', () => {
  test('previewReviewedAsPage is the classroom flag', () => {
    expect(previewReviewedAsPage({ collab_enabled: true })).toBe(true);
    expect(previewReviewedAsPage({ collab_enabled: false })).toBe(false);
    expect(previewReviewedAsPage({})).toBe(false);
    expect(previewReviewedAsPage(null)).toBe(false);
  });

  test('the highlight and the diff link both read it', () => {
    const loader = readFileSync(
      fileURLToPath(
        new URL('../../app/routes/$classroomSlug.$pageId/route.server.ts', import.meta.url)
      ),
      'utf8'
    );
    expect(loader).toContain('const reviewPreviewAsPage = previewReviewedAsPage(page.classroom);');
    expect(loader).toContain('&& reviewPreviewAsPage) {');
    expect(loader).toContain('!reviewPreviewAsPage && gitOrg?.login && repoName');
  });
});
