/**
 * The shared page save paths refuse a document that brings a lexicon term
 * mark (a `term` text style, whatever its value): `PageTermsNotWritableError`
 * (`TERMS_NOT_WRITABLE`, status 422), before anything is read or written.
 *
 *   - `savePageContent`: the document it is handed;
 *   - `savePageContentWithMerge`: the posted document (theirs);
 *   - `savePageContentFromOps`: the blocks the ops bring in (an update's
 *     block, an insert's or a replace_all's blocks).
 *
 * What a merge folds in from main is not the save's own: a mark main already
 * holds (a git push, live editing) does not stop a save that adds none.
 *
 * ContentService is mocked, as in pageContent.saveMerge.test.ts.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

const getContentMock = vi.fn();
const getBlobContentMock = vi.fn();
const putMock = vi.fn();

vi.mock('../../content/ContentService.ts', () => ({
  ContentService: {
    getContent: (...args: unknown[]) => getContentMock(...args),
    getBlobContent: (...args: unknown[]) => getBlobContentMock(...args),
    put: (...args: unknown[]) => putMock(...args),
  },
}));

const {
  savePageContent,
  savePageContentWithMerge,
  savePageContentFromOps,
  PageTermsNotWritableError,
} = await import('../pageContent.service.ts');

const page = {
  title: 'Syllabus',
  content_path: 'pages/syllabus',
  classroom: {
    content_repo: 'content-test-org-cs101',
    git_organization: { provider: 'GITHUB', login: 'test-org' },
  },
};

const TERM = '11111111-1111-4111-8111-111111111111';
const BASE_SHA = 'base-sha';

const block = (id: string, text: string) => ({
  id,
  type: 'paragraph',
  content: [{ type: 'text', text, styles: {} }],
});
const termBlock = (id: string, value: unknown = TERM) => ({
  id,
  type: 'paragraph',
  content: [{ type: 'text', text: 'closure', styles: { term: value } }],
});
/** A mark nested where only a full walk finds it: a link inside a table cell inside a child. */
const nestedTermBlock = (id: string) => ({
  id,
  type: 'paragraph',
  content: [],
  children: [
    {
      id: `${id}-t`,
      type: 'table',
      content: {
        type: 'tableContent',
        rows: [
          {
            cells: [
              {
                type: 'tableCell',
                content: [
                  {
                    type: 'link',
                    href: 'https://example.com',
                    content: [{ type: 'text', text: 'x', styles: { term: TERM } }],
                  },
                ],
              },
            ],
          },
        ],
      },
    },
  ],
});

const wrapper = (blocks: unknown[]) => JSON.stringify({ blocks });

function primeSave({ base, ours }: { base: unknown[]; ours: unknown[] }) {
  getBlobContentMock.mockImplementation(async (arg: unknown) =>
    (arg as { sha: string }).sha === BASE_SHA ? { content: wrapper(base), sha: BASE_SHA } : null
  );
  getContentMock.mockResolvedValue({ content: wrapper(ours), sha: 'ours-sha' });
}

const refusalOf = async (promise: Promise<unknown>) => {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error('expected a refusal');
};

const expectNothingTouched = () => {
  expect(getContentMock).not.toHaveBeenCalled();
  expect(getBlobContentMock).not.toHaveBeenCalled();
  expect(putMock).not.toHaveBeenCalled();
};

beforeEach(() => {
  for (const mock of [getContentMock, getBlobContentMock, putMock]) mock.mockReset();
  putMock.mockResolvedValue({ sha: 'new-sha', commit: 'commit-1' });
});

describe('PageTermsNotWritableError', () => {
  it('carries a stable code and a 4xx status that is not a stale-save 409', () => {
    const error = new PageTermsNotWritableError();
    expect(error).toMatchObject({
      name: 'PageTermsNotWritableError',
      code: 'TERMS_NOT_WRITABLE',
      status: 422,
    });
  });
});

describe('savePageContent', () => {
  it('refuses a marked document, whatever the value or nesting, before any read or write', async () => {
    for (const blocks of [
      [block('a', 'one'), termBlock('b')],
      [termBlock('a', 42)],
      [termBlock('a', '')],
      [nestedTermBlock('a')],
    ]) {
      const error = await refusalOf(savePageContent(page, blocks));
      expect(error).toBeInstanceOf(PageTermsNotWritableError);
    }
    // The same refusal on a preview branch.
    expect(
      await refusalOf(savePageContent(page, [termBlock('a')], { branch: 'preview/pages/syllabus' }))
    ).toBeInstanceOf(PageTermsNotWritableError);
    expectNothingTouched();
  });

  it('saves a document without marks', async () => {
    getContentMock.mockResolvedValue(null);
    await expect(savePageContent(page, [block('a', 'one')])).resolves.toMatchObject({
      sha: 'new-sha',
    });
    expect(putMock).toHaveBeenCalledTimes(1);
  });
});

describe('savePageContentWithMerge', () => {
  it('refuses a marked posted document before reading the base or main', async () => {
    const error = await refusalOf(
      savePageContentWithMerge(page, [block('a', 'one'), termBlock('b')], { baseSha: BASE_SHA })
    );
    expect(error).toBeInstanceOf(PageTermsNotWritableError);
    expectNothingTouched();
  });

  it('commits a plain posted document even when main already holds a mark', async () => {
    primeSave({
      base: [block('a', 'one'), block('b', 'two')],
      ours: [block('a', 'one'), termBlock('b')],
    });
    const result = await savePageContentWithMerge(
      page,
      [block('a', 'one MINE'), block('b', 'two')],
      { baseSha: BASE_SHA }
    );
    expect(result).toMatchObject({ merged: true, sha: 'new-sha' });
    expect(putMock).toHaveBeenCalledTimes(1);
  });
});

describe('savePageContentFromOps', () => {
  it('refuses ops whose update, insert or replace_all blocks carry a mark, before any read', async () => {
    const opsSets = [
      [{ op: 'update', id: 'a', block: termBlock('a') }],
      [{ op: 'insert', blocks: [block('n', 'new'), termBlock('m')], position: { at: 'end' } }],
      [{ op: 'replace_all', blocks: [nestedTermBlock('r')] }],
    ] as const;
    for (const ops of opsSets) {
      const error = await refusalOf(
        savePageContentFromOps(page, { baseSha: BASE_SHA, ops: [...ops] as never })
      );
      expect(error).toBeInstanceOf(PageTermsNotWritableError);
    }
    expectNothingTouched();
  });

  it('passes a malformed op through to the ops checks rather than failing on it', async () => {
    primeSave({ base: [block('a', 'one')], ours: [block('a', 'one')] });
    for (const op of [null, 7, 'x', { op: 'update', id: 'a', block: 'not a block' }]) {
      getBlobContentMock.mockClear();
      const error = await refusalOf(
        savePageContentFromOps(page, { baseSha: BASE_SHA, ops: [op] as never })
      );
      expect(error).not.toBeInstanceOf(PageTermsNotWritableError);
      // Past the term check: the base was read.
      expect(getBlobContentMock).toHaveBeenCalledTimes(1);
    }
    expect(putMock).not.toHaveBeenCalled();
  });

  it('saves ops that bring no mark, even when the base and main already hold one', async () => {
    const base = [block('a', 'one'), termBlock('b')];
    primeSave({ base, ours: base });
    const result = await savePageContentFromOps(page, {
      baseSha: BASE_SHA,
      ops: [
        { op: 'update', id: 'a', block: block('a', 'one MINE') },
        { op: 'move', id: 'b', position: { at: 'start' } },
      ],
    });
    expect(result).toMatchObject({ merged: true, sha: 'new-sha' });
    expect(putMock).toHaveBeenCalledTimes(1);
  });
});
