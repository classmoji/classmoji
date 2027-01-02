/**
 * Code exercises in a deck: saving carries the stored exercise through byte
 * for byte, and nothing the editor draws beside it reaches the saved deck.
 */

import { test, expect } from '@playwright/test';
// @ts-expect-error -- jsdom ships no type declarations; only the constructor is used.
import { JSDOM } from 'jsdom';
import { watchSlideInput } from '../../app/components/blocks/useBlockRemovalWatch.ts';
import { clipboardHtml } from '../../app/utils/slideMarkup.ts';
import { extractDeckSnapshot } from '../../app/utils/deckOpsDiff.ts';
import { cleanupEditorContainer } from '../../app/utils/editorCleanup.ts';
import {
  exerciseEmbeds,
  exerciseOf,
  exerciseSaveId,
  newExerciseBlock,
  setExercise,
} from '../../app/utils/codeExerciseBlocks.ts';

const parse = (html: string): Document => new JSDOM(html).window.document;

/** Code with everything in it that could end or upset a script tag. */
const CODE = "log('</script>');\n// <!-- <script> --> &lt; &amp;\n";
const exercise = (title: string) =>
  JSON.stringify({
    format: 'mojishell.exercise',
    formatVersion: 1,
    id: 'ex-1',
    title,
    files: [{ path: 'main.js', content: CODE, role: 'starter' }],
  });

/** A deck of one slide, its block as the toolbar makes it. */
function deckHtml(json = exercise('Greet')): string {
  const block = newExerciseBlock(parse(''), 'blk00001', json);
  return `<!DOCTYPE html><html><head></head><body><div class="reveal" data-theme="white" data-code-theme="github"><div class="slides">
<section data-cm-id="slide001"><h2>Try it</h2>${block.outerHTML}</section>
</div></div></body></html>`;
}

const storedSection = (html: string) => parse(html).querySelector('section')!.innerHTML;

test('a new block survives being parsed again, whatever its code holds', () => {
  const doc = parse(deckHtml());
  expect(doc.querySelectorAll('.sl-block')).toHaveLength(1);
  expect(JSON.parse(exerciseOf(doc.querySelector('.sl-block')!)!).files[0].content).toBe(CODE);
});

test('storing another exercise keeps the block and is as safe', () => {
  const doc = parse(deckHtml());
  const block = doc.querySelector('.sl-block')!;
  setExercise(block, exercise('Second'));
  const again = parse(`<div>${block.outerHTML}</div>`).querySelector('.sl-block')!;
  expect(again.getAttribute('data-cm-block-id')).toBe('blk00001');
  expect(JSON.parse(exerciseOf(again)!).title).toBe('Second');
  expect(JSON.parse(exerciseOf(again)!).files[0].content).toBe(CODE);
});

test('an untouched block is byte-identical after the save cleanup', () => {
  const html = deckHtml();
  expect(extractDeckSnapshot(html, parse)!.sections[0].html).toBe(storedSection(html));
});

test('what the editor drew and typed text go; the stored block stays', () => {
  const html = deckHtml();
  const doc = parse(html);
  const embed = doc.querySelector('.mojishell-embed')!;
  const mount = doc.createElement('div');
  mount.className = 'mojishell-mount';
  mount.innerHTML = '<div class="code-exercise"><pre><code>drawn</code></pre></div>';
  embed.append(mount, 'typed in');
  const content = doc.querySelector('.sl-block-content')!;
  content.setAttribute('contenteditable', 'false');
  content.append('typed beside');
  const slides = doc.querySelector('.slides')!;
  cleanupEditorContainer(slides);
  expect(slides.querySelector('section')!.innerHTML).toBe(storedSection(html));
  cleanupEditorContainer(slides);
  expect(slides.querySelector('section')!.innerHTML).toBe(storedSection(html));
});

test('a block whose exercise is unreadable is kept as it is', () => {
  const html = deckHtml('not json');
  expect(extractDeckSnapshot(html, parse)!.sections[0].html).toBe(storedSection(html));
});

test.describe('copy and paste', () => {
  /** An editor with one exercise drawn on it, and a paste as browsers do it: without scripts. */
  function editor() {
    const doc = parse(deckHtml());
    const view = doc.defaultView!;
    const section = doc.querySelector('section')!;
    const mount = doc.createElement('div');
    mount.className = 'mojishell-mount';
    mount.textContent = 'drawn';
    section.querySelector('.mojishell-embed')!.append(mount);
    const stop = watchSlideInput(doc, { onRemoved: () => {}, frames: () => null });
    const input = (type: string) =>
      section.dispatchEvent(
        new view.InputEvent(type, { inputType: 'insertFromPaste', bubbles: true })
      );
    return {
      doc,
      section,
      stop,
      copy() {
        const range = doc.createRange();
        range.selectNodeContents(section);
        return clipboardHtml(range.cloneContents(), doc);
      },
      paste(html: string) {
        input('beforeinput');
        const template = doc.createElement('template');
        template.innerHTML = html;
        template.content.querySelectorAll('script').forEach(script => script.remove());
        section.append(template.content);
        input('input');
        cleanupEditorContainer(doc.querySelector('.slides')!);
      },
    };
  }

  test('a pasted block carries the exercise', () => {
    const e = editor();
    e.paste(e.copy());
    const blocks = [...e.section.querySelectorAll('.sl-block')];
    expect(blocks).toHaveLength(2);
    expect(blocks[1].outerHTML).toBe(blocks[0].outerHTML);
    expect(JSON.parse(exerciseOf(blocks[1])!).files[0].content).toBe(CODE);
    e.stop();
  });

  test('so does one that is cut and put back', () => {
    const e = editor();
    const before = e.section.querySelector('script')!.textContent;
    const cut = e.copy();
    e.section.querySelector('.sl-block')!.remove();
    e.paste(cut);
    expect(e.section.querySelector('script')!.textContent).toBe(before);
    e.stop();
  });

  /**
   * A cut of what `select` puts in the range, where the browser's own delete
   * leaves the exercise where it is (its content is not editable). Returns how
   * often it was asked to delete, and what went on the clipboard.
   */
  function cut(e: ReturnType<typeof editor>, select: (range: Range) => void, type = 'cut') {
    const range = e.doc.createRange();
    select(range);
    const selection = e.doc.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
    let deletes = 0;
    e.doc.execCommand = () => {
      deletes += 1;
      return false;
    };
    const event = new e.doc.defaultView!.Event(type, { bubbles: true, cancelable: true });
    const held: Record<string, string> = {};
    Object.assign(event, {
      clipboardData: { setData: (format: string, data: string) => (held[format] = data) },
    });
    e.section.dispatchEvent(event);
    return { deletes, html: held['text/html'] };
  }
  const exercisesOn = (e: ReturnType<typeof editor>) =>
    e.section.querySelectorAll('.sl-block').length;

  test('a cut takes the exercise the browser leaves, and says the slide changed', () => {
    const drawnText = (e: ReturnType<typeof editor>) =>
      e.section.querySelector('.mojishell-mount')!.firstChild!;
    for (const select of [
      (e: ReturnType<typeof editor>) => (range: Range) => range.selectNodeContents(e.section),
      (e: ReturnType<typeof editor>) => (range: Range) =>
        range.selectNode(e.section.querySelector('.sl-block')!),
      // As "select all" leaves it: ending in what is drawn.
      (e: ReturnType<typeof editor>) => (range: Range) => {
        range.setStart(e.section.querySelector('h2')!.firstChild!, 0);
        range.setEnd(drawnText(e), 0);
      },
    ]) {
      const e = editor();
      e.section.setAttribute('contenteditable', 'true');
      const inputs: string[] = [];
      e.doc.addEventListener('input', event => inputs.push((event as InputEvent).inputType));
      const { html } = cut(e, select(e));
      expect(html).toContain('data-cm-copied-exercise');
      expect(exercisesOn(e)).toBe(0);
      expect(inputs).toEqual(['deleteByCut']);
      e.stop();
    }
  });

  test('a cut leaves an exercise it did not take, and a copy leaves all', () => {
    const contents = (e: ReturnType<typeof editor>) => (range: Range) =>
      range.selectNodeContents(e.section);
    const kept = (
      select: (e: ReturnType<typeof editor>) => (range: Range) => void,
      type = 'cut',
      editable = 'true'
    ) => {
      const e = editor();
      e.section.setAttribute('contenteditable', editable);
      cut(e, select(e), type);
      e.stop();
      return exercisesOn(e);
    };
    expect(kept(e => range => range.selectNodeContents(e.section.querySelector('h2')!))).toBe(1);
    expect(
      kept(e => range => range.selectNodeContents(e.section.querySelector('.mojishell-mount')!))
    ).toBe(1);
    expect(kept(contents, 'copy')).toBe(1);
    // A slide someone else is editing.
    expect(kept(contents, 'cut', 'false')).toBe(1);
  });

  test('a drawn block copied from elsewhere, with no exercise in it, is not kept', () => {
    const e = editor();
    e.paste(
      '<p>beside</p><div class="sl-block" data-block-type="mojishell"><div class="sl-block-content">' +
        '<div class="mojishell-embed"><div class="mojishell-mount">drawn</div></div></div></div>'
    );
    expect(e.section.querySelectorAll('.sl-block')).toHaveLength(1);
    expect(e.section.textContent).toContain('beside');
    e.stop();
  });

  test('a save before the paste was put right still stores it', () => {
    const e = editor();
    const stored = storedSection(deckHtml());
    const template = e.doc.createElement('template');
    template.innerHTML = e.copy();
    template.content.querySelectorAll('script').forEach(script => script.remove());
    e.section.replaceChildren(template.content);
    cleanupEditorContainer(e.doc.querySelector('.slides')!);
    expect(e.section.innerHTML).toBe(stored);
    e.stop();
  });
});

test('an exercise in speaker notes is not one the deck runs', () => {
  const doc = parse(deckHtml());
  const deck = doc.querySelector('.reveal')!;
  const [onSlide] = deck.querySelectorAll('.mojishell-embed');
  const notes = doc.createElement('aside');
  notes.className = 'notes';
  notes.innerHTML = deck.querySelector('.sl-block')!.outerHTML;
  deck.querySelector('section')!.append(notes);
  expect(deck.querySelectorAll('.mojishell-embed')).toHaveLength(2);
  expect(exerciseEmbeds(deck)).toEqual([onSlide]);
});

test('a reader’s work belongs to the deck, the slide and the block', () => {
  const doc = parse(deckHtml());
  const embed = doc.querySelector('.mojishell-embed')!;
  expect(exerciseSaveId('deck1', embed)).toBe('deck:deck1:slide001:blk00001');
  embed.closest('section')!.setAttribute('data-cm-id', 'slide002');
  expect(exerciseSaveId('deck1', embed)).toBe('deck:deck1:slide002:blk00001');
  embed.closest('.sl-block')!.removeAttribute('data-cm-block-id');
  expect(exerciseSaveId('deck1', embed)).toBe('deck:deck1:slide002:ex-1');
});
