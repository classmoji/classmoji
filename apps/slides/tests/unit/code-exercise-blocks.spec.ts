/**
 * Code exercises in a deck: saving carries the stored exercise through byte
 * for byte, and nothing the editor draws beside it reaches the saved deck.
 */

import { test, expect } from '@playwright/test';
// @ts-expect-error -- jsdom ships no type declarations; only the constructor is used.
import { JSDOM } from 'jsdom';
import { extractDeckSnapshot } from '../../app/utils/deckOpsDiff.ts';
import { cleanupEditorContainer } from '../../app/utils/editorCleanup.ts';
import {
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

test('a reader’s work belongs to the deck, the slide and the block', () => {
  const doc = parse(deckHtml());
  const embed = doc.querySelector('.mojishell-embed')!;
  expect(exerciseSaveId('deck1', embed)).toBe('deck:deck1:slide001:blk00001');
  embed.closest('section')!.setAttribute('data-cm-id', 'slide002');
  expect(exerciseSaveId('deck1', embed)).toBe('deck:deck1:slide002:blk00001');
  embed.closest('.sl-block')!.removeAttribute('data-cm-block-id');
  expect(exerciseSaveId('deck1', embed)).toBe('deck:deck1:slide002:ex-1');
});
