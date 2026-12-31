/**
 * Storing what the code exercise dialog saves. The slide may have changed, been
 * taken or been deleted since the dialog opened, and in a live deck its
 * elements may have been drawn again: the block is found by its ids at the time
 * of the save, and nothing is written over an exercise the author has not seen.
 *
 * Pure DOM, no React.
 */

import { BLOCK_ID_ATTR } from '@classmoji/services/slides/runtime-attrs';

import { slideHtmlLengthWith, slideHtmlOverCap } from '../components/blocks/slideBlocks.ts';
import { exerciseOf, exerciseScriptText, setExercise } from './codeExerciseBlocks.ts';

/** What came of a save; null when it is stored. The dialog stays open on any other. */
export type ExerciseSaved = null | { problem: string } | { changed: string };

/** Runs one edit on a slide of a live deck (DeckBridge.editSlide). */
export type EditLiveSlide = (
  slideId: string,
  edit: (section: HTMLElement) => void
) => Promise<string | null>;

/** Where a dialog's exercise is: by id, and the element it was opened on. */
export interface ExercisePlace {
  block: HTMLElement;
  slideId: string | null;
  blockId: string | null;
}

const slideIdOf = (block: Element) => block.closest('section')?.getAttribute('data-cm-id') ?? null;

export const exercisePlace = (block: HTMLElement): ExercisePlace => ({
  block,
  slideId: slideIdOf(block),
  blockId: block.getAttribute(BLOCK_ID_ATTR),
});

export const EXERCISE_GONE_MESSAGE = 'This exercise is no longer on the slide.';

function blockIn(section: Element, { block, blockId }: ExercisePlace): Element | null {
  if (block.isConnected && section.contains(block)) return block;
  if (!blockId) return null;
  return (
    [...section.querySelectorAll('.sl-block')].find(
      one => one.getAttribute(BLOCK_ID_ATTR) === blockId
    ) ?? null
  );
}

/** Puts `json` in the block, if it still holds `over`: the exercise `json` was made from. */
function storeOn(section: Element, place: ExercisePlace, json: string, over: string) {
  const block = blockIn(section, place);
  const current = block && exerciseOf(block);
  if (!block || current === null) return { problem: EXERCISE_GONE_MESSAGE };
  if (current !== over) return { changed: current };
  const tooLong = slideHtmlOverCap(slideHtmlLengthWith(block, current, exerciseScriptText(json)));
  if (tooLong) return { problem: tooLong };
  setExercise(block, json);
  return null;
}

/** `live`: null outside live editing, where only this editor changes the deck. */
export async function saveExercise(
  place: ExercisePlace,
  json: string,
  over: string,
  live: EditLiveSlide | null
): Promise<ExerciseSaved> {
  const slideId = slideIdOf(place.block) ?? place.slideId;
  if (live && slideId) {
    let saved: ExerciseSaved = null;
    const refused = await live(slideId, section => {
      saved = storeOn(section, place, json, over);
    });
    return refused ? { problem: refused } : saved;
  }
  const section = place.block.closest('section');
  if (!section?.isConnected) return { problem: EXERCISE_GONE_MESSAGE };
  return storeOn(section, place, json, over);
}
