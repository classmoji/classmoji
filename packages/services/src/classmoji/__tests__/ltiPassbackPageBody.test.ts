/**
 * The page body the LMS grade passback reads (`pageBlocks`): only a
 * `content.json` holding a block list is a body; no file, a legacy HTML page
 * or a body that is not a block list is none, and a read that fails rejects.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const loadPageContent = vi.hoisted(() => vi.fn());
vi.mock('../pageContent.service.ts', () => ({ loadPageContent }));

const { pageBlocks } = await import('../ltiPassback.service.ts');

const page = {} as Parameters<typeof pageBlocks>[0];

describe('pageBlocks', () => {
  beforeEach(() => {
    loadPageContent.mockReset();
  });

  it('a content.json block list is the body, read past the cache', async () => {
    const blocks = [{ id: 'p', type: 'paragraph' }];
    loadPageContent.mockResolvedValue({ format: 'json', blocks, coverImage: null, sha: 's' });
    expect(await pageBlocks(page)).toBe(blocks);
    expect(loadPageContent).toHaveBeenCalledWith(page, { skipCache: true });
  });

  it('an empty block list is a body (complete once opened)', async () => {
    loadPageContent.mockResolvedValue({ format: 'json', blocks: [], coverImage: null, sha: 's' });
    expect(await pageBlocks(page)).toEqual([]);
  });

  it.each([
    ['no file', { format: 'none', blocks: null, coverImage: null, sha: null }],
    ['a legacy HTML page', { format: 'html', blocks: '<p>hi</p>', coverImage: null, sha: 's' }],
    ['a body that is not a block list', { format: 'json', blocks: {}, coverImage: null, sha: 's' }],
  ])('%s is no body', async (_label, content) => {
    loadPageContent.mockResolvedValue(content);
    expect(await pageBlocks(page)).toBeNull();
  });

  it('a read that fails rejects', async () => {
    loadPageContent.mockRejectedValue(new Error('GitHub answered 502'));
    await expect(pageBlocks(page)).rejects.toThrow('502');
  });
});
