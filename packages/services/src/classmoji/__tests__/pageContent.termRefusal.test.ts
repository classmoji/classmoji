/**
 * The shared page save paths refuse a lexicon term mark (a `term` text style)
 * that the stored document the save builds on does not hold:
 * `PageTermsNotWritableError` (`TERMS_NOT_WRITABLE`, status 422), with nothing
 * written. A mark that document already holds (a git push, live editing, an
 * import's copy) saves like any other text.
 *
 *   - `savePageContent`: the document it is handed, against the content.json
 *     it replaces (on the branch it writes), read once and only when the
 *     document carries a mark; a save whose `expectedSha` (or create-only
 *     precondition) that file no longer matches answers the write's 409
 *     instead, so callers take their conflict path;
 *   - `savePageContentWithMerge` and `savePageContentFromOps`: the merged
 *     document they commit (resolutions applied), against main as read for
 *     the write, never the base, whose sha the client names. A conflict is
 *     reported before anything is refused.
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
const OTHER_TERM = '22222222-2222-4222-8222-222222222222';
const BASE_SHA = 'base-sha';
const PREVIEW = 'preview/pages/syllabus';
const COVER = { url: 'pages/syllabus/assets/hero.png', position: 40 };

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
const nestedTermBlock = (id: string, value: unknown = TERM) => ({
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
                    content: [{ type: 'text', text: 'x', styles: { term: value } }],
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

const wrapper = (blocks: unknown[], coverImage?: unknown) =>
  JSON.stringify(coverImage ? { blocks, coverImage } : { blocks });

/** The stored content.json `savePageContent` replaces. */
function primeStored(blocks: unknown[] | null, coverImage?: unknown) {
  getContentMock.mockResolvedValue(
    blocks ? { content: wrapper(blocks, coverImage), sha: 'stored-sha' } : null
  );
}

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

/** What the one put committed, parsed. */
const committed = () => JSON.parse((putMock.mock.calls[0][0] as { content: string }).content);

beforeEach(() => {
  for (const mock of [getContentMock, getBlobContentMock, putMock]) mock.mockReset();
  putMock.mockResolvedValue({ sha: 'new-sha', commit: 'commit-1' });
});

describe('PageTermsNotWritableError', () => {
  it('carries a stable code, a 4xx status that is not a stale-save 409, and a plain sentence', () => {
    const error = new PageTermsNotWritableError();
    expect(error).toMatchObject({
      name: 'PageTermsNotWritableError',
      code: 'TERMS_NOT_WRITABLE',
      status: 422,
      message: "Nothing was saved: term marks can't be added to pages yet.",
    });
  });
});

describe('savePageContent', () => {
  it('refuses a mark the stored file does not hold, whatever the value or nesting', async () => {
    primeStored([block('a', 'one')]);
    for (const blocks of [
      [block('a', 'one'), termBlock('b')],
      [termBlock('a', 42)],
      [termBlock('a', '')],
      [nestedTermBlock('a')],
    ]) {
      const error = await refusalOf(savePageContent(page, blocks));
      expect(error).toBeInstanceOf(PageTermsNotWritableError);
    }
    expect(putMock).not.toHaveBeenCalled();
  });

  it('reads the file it replaces, once, fresh, on the branch it writes', async () => {
    primeStored([block('a', 'one')]);
    expect(
      await refusalOf(savePageContent(page, [termBlock('a')], { branch: PREVIEW }))
    ).toBeInstanceOf(PageTermsNotWritableError);
    expect(getContentMock).toHaveBeenCalledTimes(1);
    expect(getContentMock).toHaveBeenCalledWith(
      expect.objectContaining({
        path: 'pages/syllabus/content.json',
        ref: PREVIEW,
        skipCache: true,
      })
    );
    expect(putMock).not.toHaveBeenCalled();
  });

  it('refuses any mark when there is no stored file', async () => {
    primeStored(null);
    expect(await refusalOf(savePageContent(page, [termBlock('a')]))).toBeInstanceOf(
      PageTermsNotWritableError
    );
    expect(putMock).not.toHaveBeenCalled();
  });

  it('stops on a failed read, writing nothing', async () => {
    getContentMock.mockRejectedValue(Object.assign(new Error('Server Error'), { status: 503 }));
    await expect(savePageContent(page, [termBlock('a')])).rejects.toMatchObject({ status: 503 });
    expect(putMock).not.toHaveBeenCalled();
  });

  it('saves a cover change on a page whose stored file marks a term', async () => {
    const stored = [block('a', 'one'), nestedTermBlock('b'), termBlock('c', 'garbage')];
    primeStored(stored);
    await expect(
      savePageContent(page, stored, { coverImage: COVER, expectedSha: 'stored-sha' })
    ).resolves.toMatchObject({ sha: 'new-sha', coverImage: COVER });
    expect(putMock).toHaveBeenCalledTimes(1);
    expect(committed()).toMatchObject({ coverImage: COVER });
  });

  it('refuses a new id or malformed value beside marks the stored file holds', async () => {
    primeStored([termBlock('a')]);
    for (const extra of [termBlock('b', OTHER_TERM), termBlock('b', 'garbage')]) {
      expect(await refusalOf(savePageContent(page, [termBlock('a'), extra]))).toBeInstanceOf(
        PageTermsNotWritableError
      );
    }
    expect(putMock).not.toHaveBeenCalled();
  });

  it('keeps the stored cover from its one read when the caller omits the cover', async () => {
    primeStored([termBlock('a')], COVER);
    await expect(savePageContent(page, [termBlock('a'), block('b', 'new')])).resolves.toMatchObject(
      { coverImage: COVER }
    );
    expect(getContentMock).toHaveBeenCalledTimes(1);
    expect(committed()).toMatchObject({ coverImage: COVER });
  });

  it('answers a stale save 409, not a term refusal, even for a mark main dropped', async () => {
    // Main dropped the mark since the caller read it: the save is stale.
    primeStored([block('a', 'closure')]);
    const stale = await refusalOf(
      savePageContent(page, [termBlock('a')], { expectedSha: 'older-sha' })
    );
    expect(stale).not.toBeInstanceOf(PageTermsNotWritableError);
    expect(stale).toMatchObject({ status: 409, message: 'File was modified by someone else' });

    // Deleted since it was read, and a create-only write that finds a file.
    primeStored(null);
    expect(
      await refusalOf(savePageContent(page, [termBlock('a')], { expectedSha: 'older-sha' }))
    ).toMatchObject({ status: 409, message: 'File was deleted since it was read' });
    primeStored([block('a', 'closure')]);
    expect(
      await refusalOf(savePageContent(page, [termBlock('a')], { createOnly: true }))
    ).toMatchObject({
      status: 409,
      message: 'File already exists: pages/syllabus/content.json (create-only write refused)',
    });
    expect(putMock).not.toHaveBeenCalled();
  });

  it('refuses a new mark on a current save (its expectedSha matches)', async () => {
    primeStored([block('a', 'closure')]);
    const error = await refusalOf(
      savePageContent(page, [termBlock('a')], { expectedSha: 'stored-sha' })
    );
    expect(error).toBeInstanceOf(PageTermsNotWritableError);
    expect(error).toMatchObject({ status: 422 });
    expect(putMock).not.toHaveBeenCalled();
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
  it('refuses a posted mark main does not hold, writing nothing', async () => {
    primeSave({ base: [block('a', 'one')], ours: [block('a', 'one')] });
    const error = await refusalOf(
      savePageContentWithMerge(page, [block('a', 'one'), termBlock('b')], { baseSha: BASE_SHA })
    );
    expect(error).toBeInstanceOf(PageTermsNotWritableError);
    expect(putMock).not.toHaveBeenCalled();
  });

  it("commits main's delete of a marked block the posted document carries unchanged", async () => {
    primeSave({ base: [block('a', 'one'), termBlock('b')], ours: [block('a', 'one')] });
    const result = await savePageContentWithMerge(page, [block('a', 'one MINE'), termBlock('b')], {
      baseSha: BASE_SHA,
    });
    expect(result).toMatchObject({ merged: true, sha: 'new-sha' });
    expect(putMock).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(committed())).not.toContain('"term"');
  });

  it("commits main's copy of a block whose mark main dropped", async () => {
    primeSave({
      base: [block('a', 'one'), termBlock('b')],
      ours: [block('a', 'one'), block('b', 'closure')],
    });
    const result = await savePageContentWithMerge(page, [block('a', 'one MINE'), termBlock('b')], {
      baseSha: BASE_SHA,
    });
    expect(result).toMatchObject({ merged: true, sha: 'new-sha' });
    expect(committed().blocks).toEqual([block('a', 'one MINE'), block('b', 'closure')]);
  });

  it('reports a conflict whose posted side adds a mark, then lets the choice decide', async () => {
    const base = [block('a', 'one')];
    const ours = [block('a', 'one MAIN')];
    const posted = [
      { ...termBlock('a'), content: [{ type: 'text', text: 'one', styles: { term: TERM } }] },
    ];
    primeSave({ base, ours });
    const report = await savePageContentWithMerge(page, posted, { baseSha: BASE_SHA });
    expect(report).toMatchObject({ merged: false, conflict: true, ours_sha: 'ours-sha' });
    const units = (report as { units: { id: string }[] }).units;
    expect(units.map(unit => unit.id)).toEqual(['a']);
    expect(putMock).not.toHaveBeenCalled();

    const theirs = await refusalOf(
      savePageContentWithMerge(page, posted, {
        baseSha: BASE_SHA,
        resolutions: [{ id: 'a', choose: 'theirs' }] as never,
        expectedOursSha: 'ours-sha',
      })
    );
    expect(theirs).toBeInstanceOf(PageTermsNotWritableError);
    expect(putMock).not.toHaveBeenCalled();

    const kept = await savePageContentWithMerge(page, posted, {
      baseSha: BASE_SHA,
      resolutions: [{ id: 'a', choose: 'ours' }] as never,
      expectedOursSha: 'ours-sha',
    });
    expect(kept).toMatchObject({ merged: true, sha: 'new-sha' });
    expect(JSON.stringify(committed())).not.toContain('"term"');
  });

  it('commits a posted document keeping a mark main holds, whatever the base holds', async () => {
    primeSave({
      base: [block('a', 'one'), block('b', 'two')],
      ours: [block('a', 'one'), termBlock('b')],
    });
    const result = await savePageContentWithMerge(page, [block('a', 'one MINE'), termBlock('b')], {
      baseSha: BASE_SHA,
    });
    expect(result).toMatchObject({ merged: true, sha: 'new-sha' });
    expect(putMock).toHaveBeenCalledTimes(1);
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
  it('refuses ops whose update, insert or replace_all blocks bring a mark main does not hold', async () => {
    primeSave({ base: [block('a', 'one')], ours: [block('a', 'one')] });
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
    expect(putMock).not.toHaveBeenCalled();
  });

  it('refuses an op bringing a mark the named base holds when main does not', async () => {
    primeSave({ base: [block('a', 'one'), termBlock('b')], ours: [block('a', 'one')] });
    const error = await refusalOf(
      savePageContentFromOps(page, {
        baseSha: BASE_SHA,
        ops: [{ op: 'insert', blocks: [termBlock('b')], position: { at: 'end' } }],
      })
    );
    expect(error).toBeInstanceOf(PageTermsNotWritableError);
    expect(putMock).not.toHaveBeenCalled();
  });

  it('never commits a base mark main dropped, through an op that carries no block', async () => {
    const parent = (text: string, children: unknown[]) => ({ ...block('p', text), children });
    const cases = [
      ...[
        [{ op: 'move', id: 'b', position: { at: 'start' } }],
        [{ op: 'move', id: 'a', position: { after: 'b' } }],
        [{ op: 'update', id: 'a', block: block('a', 'one MINE') }],
      ].map(ops => ({
        base: [block('a', 'one'), termBlock('b')],
        ours: [block('a', 'one')],
        ops,
      })),
      // A parent updated by an op that names no children, over a marked child
      // the base holds and main dropped (or a parent main dropped whole).
      ...[[parent('p', [])], []].map(ours => ({
        base: [parent('p', [termBlock('c')])],
        ours,
        ops: [{ op: 'update', id: 'p', block: block('p', 'p MINE') }],
      })),
    ];
    for (const { base, ours, ops } of cases) {
      for (const resolutions of [undefined, 'theirs'] as const) {
        putMock.mockClear();
        primeSave({ base, ours });
        let outcome: unknown;
        try {
          outcome = await savePageContentFromOps(page, { baseSha: BASE_SHA, ops: ops as never });
          const units = (outcome as { units?: { id: string }[] }).units;
          if (resolutions && units?.length) {
            outcome = await savePageContentFromOps(page, {
              baseSha: BASE_SHA,
              ops: ops as never,
              resolutions: units.map(unit => ({ id: unit.id, choose: 'theirs' })) as never,
            });
          }
        } catch (error) {
          outcome = error;
        }
        if (putMock.mock.calls.length > 0) {
          expect(JSON.stringify(committed())).not.toContain('"term"');
        } else {
          expect(outcome).toSatisfy(
            (value: unknown) =>
              value instanceof PageTermsNotWritableError ||
              (value as { conflict?: boolean }).conflict === true
          );
        }
      }
    }
  });

  it("reports a conflict whose op adds a mark, and commits main's side when chosen", async () => {
    primeSave({ base: [block('a', 'one')], ours: [block('a', 'one MAIN')] });
    const ops = [{ op: 'update', id: 'a', block: termBlock('a') }] as never;
    const report = await savePageContentFromOps(page, { baseSha: BASE_SHA, ops });
    expect(report).toMatchObject({ merged: false, conflict: true, ours_sha: 'ours-sha' });
    expect(putMock).not.toHaveBeenCalled();

    const kept = await savePageContentFromOps(page, {
      baseSha: BASE_SHA,
      ops,
      resolutions: [{ id: 'a', choose: 'ours' }] as never,
      expectedOursSha: 'ours-sha',
    });
    expect(kept).toMatchObject({ merged: true, sha: 'new-sha' });
    expect(committed().blocks).toEqual([block('a', 'one MAIN')]);
  });

  it('saves an op that keeps a mark main holds, and refuses a new id beside it', async () => {
    const base = [block('a', 'one'), termBlock('b')];
    primeSave({ base, ours: base });
    const result = await savePageContentFromOps(page, {
      baseSha: BASE_SHA,
      ops: [{ op: 'update', id: 'b', block: { ...termBlock('b'), props: { textColor: 'red' } } }],
    });
    expect(result).toMatchObject({ merged: true, sha: 'new-sha' });
    expect(putMock).toHaveBeenCalledTimes(1);

    putMock.mockClear();
    const error = await refusalOf(
      savePageContentFromOps(page, {
        baseSha: BASE_SHA,
        ops: [{ op: 'insert', blocks: [termBlock('n', OTHER_TERM)], position: { at: 'end' } }],
      })
    );
    expect(error).toBeInstanceOf(PageTermsNotWritableError);
    expect(putMock).not.toHaveBeenCalled();
  });

  it('passes a malformed op through to the ops checks rather than failing on it', async () => {
    primeSave({ base: [block('a', 'one')], ours: [block('a', 'one')] });
    for (const op of [null, 7, 'x', { op: 'update', id: 'a', block: 'not a block' }]) {
      const error = await refusalOf(
        savePageContentFromOps(page, { baseSha: BASE_SHA, ops: [op] as never })
      );
      expect(error).not.toBeInstanceOf(PageTermsNotWritableError);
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
