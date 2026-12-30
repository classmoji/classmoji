/**
 * Saving from the code exercise dialog, which stays open whatever becomes of
 * its block or of the editor: it stores over the version it was given, or says
 * why not. Never a save that did not happen.
 */
import { expect, test } from '@playwright/test';

import { saveCodeExercise } from '../../app/components/editor/codeExerciseSave.ts';

const editorWith = (block?: { type: string; props: { exercise: string } }) => {
  const updates: unknown[] = [];
  return {
    updates,
    getBlock: (id: string) => (id === 'b1' ? block : undefined),
    updateBlock: (...args: unknown[]) => updates.push(args),
  };
};
const block = (exercise: string) => ({ type: 'codeExercise', props: { exercise } });

test('stores over the version it was opened with', () => {
  const editor = editorWith(block('opened'));
  expect(saveCodeExercise(editor, 'b1', 'mine', 'opened')).toBeNull();
  expect(editor.updates).toEqual([['b1', { props: { exercise: 'mine' } }]]);
});

test('answers with another author’s version instead of replacing it', () => {
  const editor = editorWith(block('theirs'));
  expect(saveCodeExercise(editor, 'b1', 'mine', 'opened')).toEqual({ changed: 'theirs' });
  expect(editor.updates).toEqual([]);
});

test('says so when the block is gone, or is something else now', () => {
  for (const editor of [editorWith(), editorWith({ ...block('opened'), type: 'paragraph' })]) {
    expect(saveCodeExercise(editor, 'b1', 'mine', 'opened')).toEqual({
      problem: 'This exercise is no longer on the page.',
    });
    expect(editor.updates).toEqual([]);
  }
});

test('says so when the page is not open for editing', () => {
  expect(saveCodeExercise(null, 'b1', 'mine', 'opened')).toEqual({
    problem: 'This page is not open for editing.',
  });
});
