import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

// The deck engine's own fixture library, driven rather than re-invented.
import {
  CANONICAL_FIXTURE,
  CRUFT_FIXTURE,
  MULTI_ASIDE_FIXTURE,
  SANDPACK_FIXTURE,
  SANDPACK_JSON,
  STACKS_FIXTURE,
  ZERO_SECTIONS_FIXTURE,
} from '../../../slides/__tests__/fixtures.ts';
import { extractText } from '../index.ts';

const fixture = (name: string) =>
  readFileSync(fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url)), 'utf8');

const deck = (html: string | null | undefined, title?: string) =>
  extractText({ kind: 'deck-html', html }, title ? { title } : {});

describe('extractText — deck-html', () => {
  it('keeps slide bodies in text and speaker notes out of it', () => {
    const { ok, text, notes } = deck(CANONICAL_FIXTURE);

    expect(ok).toBe(true);
    expect(text).toContain('First');
    expect(text).toContain('Hello world');
    expect(text).toContain('Second');
    // Notes are instructor-facing; a student search must not be able to match
    // them through the embedded text.
    expect(text).not.toContain('Remember to pause');
    expect(notes).toBe('Remember to pause');
  });

  it('descends vertical stacks and separates stack-level notes too', () => {
    const { text, notes } = deck(STACKS_FIXTURE);

    expect(text).toContain('Flat');
    expect(text).toContain('Vertical 1');
    expect(text).toContain('Vertical 2');
    expect(notes).toContain('stack-level note');
    expect(notes).toContain('child note');
    expect(text).not.toContain('stack-level note');
    expect(text).not.toContain('child note');
  });

  it('gives a nested section its own line, without repeating it on the stack', () => {
    const { text } = deck(CRUFT_FIXTURE);
    const lines = text.split('\n');

    expect(lines).toContain('Painted');
    expect(lines).toContain('child one');
    expect(lines).toContain('child two');
    // The stack container has no text of its own, so it contributes no line,
    // and its children are not counted twice.
    expect(lines.filter(line => line === 'child one')).toHaveLength(1);
  });

  it('leaves hidden slides out of text and notes (#436)', () => {
    // A hidden slide is shown to no viewer, so a search must not find it —
    // and its notes go with it.
    const html = (slides: string) =>
      `<html><body><div class="reveal"><div class="slides">${slides}</div></div></body></html>`;
    const { ok, text, notes } = deck(
      html(`
<section><h2>Shown</h2><aside class="notes">shown note</aside></section>
<section data-hidden="true"><h2>Retired</h2><aside class="notes">retired note</aside></section>
<section><section><p>kept child</p></section><section data-hidden="true"><p>hidden child</p></section></section>
<section data-hidden="true"><section><p>inside hidden stack</p></section></section>`)
    );

    expect(ok).toBe(true);
    expect(text.split('\n')).toEqual(['Shown', 'kept child']);
    expect(notes).toBe('shown note');

    // The stored fixture's hidden slide (data-hidden plus editor paint) too.
    expect(deck(CRUFT_FIXTURE).text).not.toContain('Hidden slide');
  });

  it('reads a deck whose every slide is hidden as empty, not unparseable', () => {
    const result = deck(
      `<html><body><div class="reveal"><div class="slides"><section data-hidden="true"><h2>Gone</h2></section></div></div></body></html>`
    );
    expect(result).toMatchObject({ ok: true, text: '' });
  });

  it("catches an <ASIDE class='notes extra'> that a naive regex misses", () => {
    // The regex at apps/slides/app/routes/$slideId/route.tsx:385 is
    // case-sensitive on a double-quoted class and only looks at the last
    // aside — this fixture defeats all three assumptions.
    const { text, notes } = deck(MULTI_ASIDE_FIXTURE);

    expect(text).toContain('Talk');
    expect(text).toContain('Body between asides');
    expect(text).not.toContain('First note');
    expect(text).not.toContain('Second note');
    expect(notes).toContain('First note');
    expect(notes).toContain('Second note');
  });

  it('never lets a Sandpack JSON payload into the text', () => {
    const { text } = deck(SANDPACK_FIXTURE);

    expect(text).toContain('Playground');
    expect(text).not.toContain(SANDPACK_JSON);
    expect(text).not.toContain('/App.js');
    expect(text).not.toContain('export default function App');
    expect(text).not.toContain('body { margin: 0; }');
  });

  describe('code exercises', () => {
    const block = (json: string) =>
      `<div class="sl-block" data-block-type="mojishell"><div class="sl-block-content"><div class="mojishell-embed"><script type="application/json" data-mojishell-exercise="">${json}</script></div></div></div>`;
    const slides = (inner: string) =>
      `<html><body><div class="reveal"><div class="slides">${inner}</div></div></body></html>`;
    const json = JSON.stringify({
      format: 'mojishell-exercise',
      formatVersion: 1,
      title: 'Ten squares',
      language: 'python',
      files: [{ path: 'main.py', role: 'editable', content: 'print("squarewave")' }],
    });

    it('are read as their title and code, never as JSON', () => {
      const { text } = deck(slides(`<section><h2>Try it</h2>${block(json)}</section>`));
      expect(text.split('\n')).toEqual(['Try it', 'Ten squares', 'print("squarewave")']);
    });

    it('on a hidden slide or in the notes stay out of the text', () => {
      const { text } = deck(
        slides(
          `<section><p>Shown</p><aside class="notes">${block(json)}</aside></section>` +
            `<section data-hidden="true">${block(json)}</section>`
        )
      );
      expect(text).toBe('Shown');
    });

    it('that cannot be read add nothing, not even what their JSON left behind', () => {
      const cut = block('{"files":[{"content":"</script>leftover"}]}');
      expect(deck(slides(`<section><p>Shown</p>${cut}</section>`)).text).toBe('Shown');
    });
  });

  it('reports a failure — not an innocent empty result — when a deck has no sections', () => {
    expect(() => deck(ZERO_SECTIONS_FIXTURE)).not.toThrow();

    const result = deck(ZERO_SECTIONS_FIXTURE, 'Empty');
    expect(result.ok).toBe(false);
    expect(result.text).toBe('');
    expect(result.error).toMatch(/could not be parsed/);
    // Not even the title rides out of a failed extraction — `ok: false` means
    // "do not index this", and a title-only row would look like a real one.
    expect(result.text).not.toContain('Empty');
  });

  it('returns a failure, never the notes, for a malformed notes-only deck', () => {
    // The reproduction that motivated the rule: the document does not parse as
    // a deck, and everything in it is staff-only.
    const notesOnly = `<!DOCTYPE html><html><head><title>Week 9</title></head><body>
      <div class="reveal"><div class="slides">
        <ASIDE class='notes extra'>SOLUTION KEY: the answer is 42</ASIDE>
      </div></div>
    </body></html>`;

    const { ok, text, notes, error } = deck(notesOnly);

    expect(ok).toBe(false);
    expect(text).toBe('');
    expect(text).not.toContain('SOLUTION KEY');
    expect(error).toMatch(/could not be parsed/);
    // The notes were still separated out structurally, in their own field.
    expect(notes).toContain('SOLUTION KEY: the answer is 42');
  });

  it('strips notes before the fallback, so a degraded parse still cannot leak them', () => {
    // No <section>, so the deck does not parse — but the body has real text,
    // which is worth keeping. What must not come with it is the aside.
    const broken = `<!DOCTYPE html><html><head><title>T</title></head><body>
      <div class="reveal"><div class="slides">
        <div>VISIBLE BODY</div>
        <ASIDE class='notes extra'>PRIVATE NOTE</ASIDE>
      </div></div>
    </body></html>`;
    const { ok, text, notes } = deck(broken);

    expect(ok).toBe(true);
    expect(text).toContain('VISIBLE BODY');
    expect(text).not.toContain('PRIVATE NOTE');
    expect(notes).toBe('PRIVATE NOTE');
  });

  it('treats an absent deck as empty, and never throws', () => {
    for (const absent of ['', null, undefined]) {
      expect(() => deck(absent)).not.toThrow();
      expect(deck(absent)).toEqual({ ok: true, text: '', notes: '', references: [] });
    }
  });
});

/**
 * A whole generated `slides/<slug>/index.html`: the slides.com block markup, a
 * `<style>` override in the head, the Reveal bootstrap at the foot, and two
 * asides — one of them the uppercase, single-quoted, mid-deck `notes extra`
 * shape. Invented course, real file shape. The fixtures above isolate each of
 * those hazards; this one has them all at once, the way a saved deck does.
 */
describe('extractText — deck-html, a whole generated deck', () => {
  it('separates the instructor notes from the slide bodies', () => {
    const { ok, text, notes } = deck(fixture('sample-deck.index.html'), 'Intro to Widget Testing');

    expect(ok).toBe(true);
    expect(text.split('\n')[0]).toBe('Intro to Widget Testing');
    expect(text).toContain('your host for this adventure is Ada Lamplight');
    // Body text of a snippet block, distinct from the title, so the assertion
    // cannot be satisfied by the prepended title alone.
    expect(text).toContain('The Widget Bench');
    expect(text).toContain('survey results');

    // Both asides come out — the trailing `class="notes"` one AND the
    // `<ASIDE class='notes extra'>` sitting mid-deck in the first section.
    expect(notes).toContain('a good mix of backgrounds and goals');
    expect(notes).toContain('these two slides ship together');
    expect(text).not.toContain('a good mix of backgrounds and goals');
    expect(text).not.toContain('these two slides ship together');

    // The head's <style> override block and the Reveal bootstrap are not prose.
    expect(text).not.toContain('pointer-events');
    expect(text).not.toContain('Reveal.initialize');
  });
});
