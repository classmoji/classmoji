/**
 * Code exercises on slides, as the deck stores them:
 *
 *   <div class="sl-block" data-block-type="mojishell" data-cm-block-id="…">
 *     <div class="sl-block-content">
 *       <div class="mojishell-embed">
 *         <script type="application/json" data-mojishell-exercise>{…}</script>
 *
 * What is on screen is drawn into a `.mojishell-mount` beside the script
 * (components/blocks/CodeExerciseMounts.tsx), which is never saved.
 *
 * Pure DOM, no React — runs in Node-side unit tests too.
 */

import { BLOCK_ID_ATTR } from '@classmoji/services/slides/runtime-attrs';

import { keepOnly } from './sandpackBlocks.ts';

export const CODE_EXERCISE_BLOCK = 'mojishell';
export const CODE_EXERCISE_MOUNT_CLASS = 'mojishell-mount';
const EMBED = '.mojishell-embed';
const SCRIPT = 'script[data-mojishell-exercise]';

/** The stored exercise in an embed or block, as JSON; null when it holds none. */
export function exerciseOf(el: Element): string | null {
  return el.querySelector(SCRIPT)?.textContent ?? null;
}

/**
 * JSON as the text of a script tag. Every `<` is written as its JSON escape:
 * a file with `</script>` or `<!--` in it would otherwise end the tag early,
 * or keep it from ending, when the deck is next parsed.
 */
export const exerciseScriptText = (json: string): string => json.replace(/</g, '\\u003c');

/** Store another exercise in a block. */
export function setExercise(block: Element, json: string): void {
  const script = block.querySelector(SCRIPT);
  if (script) script.textContent = exerciseScriptText(json);
}

/** A new block holding `json`, placed like a new code playground. */
export function newExerciseBlock(doc: Document, id: string, json: string): HTMLElement {
  const block = doc.createElement('div');
  block.className = 'sl-block';
  block.dataset.blockType = CODE_EXERCISE_BLOCK;
  block.setAttribute(BLOCK_ID_ATTR, id);
  block.style.left = '30px';
  block.style.top = '100px';
  block.style.width = '900px';
  block.style.height = '500px';

  const content = doc.createElement('div');
  content.className = 'sl-block-content';
  const embed = doc.createElement('div');
  embed.className = 'mojishell-embed';
  const script = doc.createElement('script');
  script.type = 'application/json';
  script.setAttribute('data-mojishell-exercise', '');
  script.textContent = exerciseScriptText(json);

  embed.append(script);
  content.append(embed);
  block.append(content);
  return block;
}

/**
 * What a reader's own code is kept under: the deck, the slide and the block,
 * so a copied slide or block starts afresh. A block with no id of its own
 * (written by hand) goes by the exercise's.
 */
export function exerciseSaveId(deckId: string, embed: Element): string {
  const slide = embed.closest('section')?.getAttribute('data-cm-id') ?? '';
  let block = embed.closest('.sl-block')?.getAttribute(BLOCK_ID_ATTR);
  if (!block) {
    try {
      block = String(JSON.parse(exerciseOf(embed) ?? '').id ?? '');
    } catch {
      block = '';
    }
  }
  return `deck:${deckId}:${slide}:${block}`;
}

/**
 * Save-time cleanup, run by the shared editor cleanup (editorCleanup.ts): what
 * the editor drew and anything typed around an exercise goes, the stored
 * markup and its bytes stay. An embed with no exercise in it loses only what
 * was drawn. Idempotent.
 */
export function cleanCodeExerciseBlocks(container: ParentNode): void {
  container.querySelectorAll(EMBED).forEach(embed => {
    embed.querySelectorAll(`.${CODE_EXERCISE_MOUNT_CLASS}`).forEach(mount => mount.remove());
    const script = embed.querySelector(SCRIPT);
    if (script?.parentElement === embed) keepOnly(embed, script);
    const content = embed.parentElement;
    if (
      script &&
      content?.matches(`.sl-block[data-block-type="${CODE_EXERCISE_BLOCK}"] > .sl-block-content`)
    ) {
      keepOnly(content, embed);
    }
  });
}
