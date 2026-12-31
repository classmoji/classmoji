/**
 * A page save that brings a code exercise readers could not run: refused with
 * the reason, unless the page holds that exercise already. The action needs a
 * content repo, so where it asks is pinned from source.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { expect, test } from '@playwright/test';
import { prepareCodeExercise } from '@classmoji/services/code-exercise-check';

import { blocksOfOps, exerciseRefusal } from '../../app/utils/codeExerciseSaveCheck.server.ts';

const fine = prepareCodeExercise({ starter: 'python' });
const broken = JSON.stringify({ ...JSON.parse(fine), entry: 'nope.py' });
const block = (exercise: string) => ({ id: 'e', type: 'codeExercise', props: { exercise } });
const page = (exercise: string) => [{ id: 'c', type: 'column', children: [block(exercise)] }];
const empty = async () => [];

test('a broken exercise is refused with the reason, and no code to retry on', async () => {
  const response = await exerciseRefusal(page(broken), empty);
  expect(response?.status).toBe(422);
  const body = await response?.json();
  expect(body).toEqual({ error: expect.stringContaining('nope.py'), badExercise: true });
});

test('one the page holds already, a good one and an empty one are let by', async () => {
  expect(await exerciseRefusal(page(broken), async () => [block(broken)])).toBeNull();
  for (const exercise of [fine, '']) {
    expect(
      await exerciseRefusal(page(exercise), async () => {
        throw new Error('nothing to look up');
      })
    ).toBeNull();
  }
});

test('an ops save is judged by the blocks it brings', async () => {
  const update = { op: 'update', id: 'e', block: block(broken) };
  const insert = { op: 'insert', blocks: page(broken), position: { at: 'end' } };
  for (const op of [update, insert]) {
    expect((await exerciseRefusal(blocksOfOps([op]), empty))?.status).toBe(422);
  }
  expect(await exerciseRefusal(blocksOfOps([{ op: 'delete', id: 'e' }]), empty)).toBeNull();
});

test('the action asks before either kind of save is made', () => {
  const action = readFileSync(
    fileURLToPath(
      new URL('../../app/routes/$classroomSlug.$pageId/route.server.ts', import.meta.url)
    ),
    'utf8'
  );
  const before = (check: string, save: string) => {
    expect(action.indexOf(check)).toBeGreaterThan(-1);
    expect(action.indexOf(check)).toBeLessThan(action.indexOf(save));
  };
  before('await exerciseRefusal(blocksOfOps(saveOps), storedBlocks)', 'savePageContentFromOps(');
  before('await exerciseRefusal(blocks, storedBlocks)', 'savePageContentWithMerge(');
  before('await exerciseRefusal(blocks, storedBlocks)', 'await savePageContent(actionPage, blocks');
});
