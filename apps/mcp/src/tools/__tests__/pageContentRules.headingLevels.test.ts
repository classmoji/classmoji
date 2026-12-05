/**
 * Heading levels in the page content check the write tools run
 * (`newContentProblems`, `assertWritablePageContent`): a write may store only
 * a number from 1 to 6, or no level; a heading already stored with another
 * value (pushed to the content repository) does not block an unrelated edit,
 * and does not hide what else a write gets wrong.
 */
import { describe, expect, it } from 'vitest';

import { assertWritablePageContent, newContentProblems } from '../pageContentRules.ts';

const run = (text: string, styles: Record<string, unknown> = {}) => ({
  type: 'text',
  text,
  styles,
});
const para = (id: string, text: string, styles: Record<string, unknown> = {}) => ({
  id,
  type: 'paragraph',
  props: {},
  content: [run(text, styles)],
  children: [],
});
const heading = (id: string, level: unknown) => ({
  id,
  type: 'heading',
  props: { level },
  content: [run('Setup')],
  children: [],
});

describe('heading levels in a write', () => {
  it('refuses a heading the write sets to a level that is not 1 to 6', async () => {
    const prior = [heading('h', 2), para('p', 'Body')];
    const next = [heading('h', '2 '), para('p', 'Body')];
    await expect(assertWritablePageContent(prior, next)).rejects.toMatchObject({
      code: 'INVALID_CONTENT',
      message: expect.stringContaining(
        `block 'h' (heading, "Setup"): heading level must be 1, 2, 3, 4, 5 or 6 (it is "2 ")`
      ),
    });
  });

  it('a stored heading the write does not touch does not block an unrelated edit', async () => {
    const prior = [heading('h', '2 '), para('p', 'Body')];
    const next = [heading('h', '2 '), para('p', 'Body, edited')];
    expect(await newContentProblems(prior, next)).toEqual([]);
    await expect(assertWritablePageContent(prior, next)).resolves.toBeUndefined();
  });

  it('nor hides a new problem the write brings, in a block or in the whole document', async () => {
    const prior = [heading('h', 'x'), para('p', 'Body')];
    // A run that is code AND bold: a problem of the block.
    const bold = [heading('h', 'x'), para('p', 'useFetcher', { bold: true, code: true })];
    expect(await newContentProblems(prior, bold)).toEqual([
      expect.objectContaining({ blockId: 'p', problem: "inline code can't also be bold" }),
    ]);
    // A column outside a column list: only the whole document's check finds it.
    const column = {
      id: 'col',
      type: 'column',
      props: {},
      children: [para('cp', 'x')],
    };
    expect(await newContentProblems(prior, [...prior, column])).toEqual([
      expect.objectContaining({
        blockId: null,
        problem: expect.stringContaining('Invalid content for node blockGroup'),
      }),
    ]);
  });
});
