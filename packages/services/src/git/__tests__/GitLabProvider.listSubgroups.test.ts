import { afterEach, describe, expect, it, vi } from 'vitest';
import { GitLabProvider } from '../GitLabProvider.ts';

/**
 * `listSubgroups`: a GET of the group's direct subgroups the caller can
 * access (`all_available`), 100 a page, page after page up to a cap, saying
 * whether it read them all.
 */

const page = (status: number, body: unknown, next?: string) => ({
  ok: status >= 200 && status < 300,
  status,
  json: async () => body,
  text: async () => JSON.stringify(body),
  headers: new Headers(next ? { link: `<${next}>; rel="next"` } : {}),
});

afterEach(() => vi.unstubAllGlobals());

describe('GitLabProvider.listSubgroups', () => {
  it('GETs every accessible direct subgroup, follows pages, and maps each', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        page(200, [{ id: 1, path: 'cs52-fall', name: 'CS 52', web_url: 'x' }], 'https://g/next')
      )
      .mockResolvedValueOnce(page(200, [{ id: 2, path: 'cs52', name: 'CS 52 lab' }]));
    vi.stubGlobal('fetch', fetchMock);

    const provider = new GitLabProvider('', '', 'tok');
    expect(await provider.listSubgroups('school/cs')).toEqual({
      subgroups: [
        { id: 1, path: 'cs52-fall', name: 'CS 52' },
        { id: 2, path: 'cs52', name: 'CS 52 lab' },
      ],
      complete: true,
    });

    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toContain('/api/v4/groups/school%2Fcs/subgroups?all_available=true&per_page=100');
    expect(url).not.toContain('search=');
    expect((init as { method?: string } | undefined)?.method ?? 'GET').toBe('GET');
    expect(fetchMock.mock.calls[1][0]).toBe('https://g/next');
  });

  it('stops at the page cap and says the list is not complete', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(page(200, [{ id: 1, path: 'a', name: 'A' }], 'https://g/more'));
    vi.stubGlobal('fetch', fetchMock);

    const provider = new GitLabProvider('', '', 'tok');
    const listed = await provider.listSubgroups('school/cs', { maxPages: 3 });
    expect(listed.complete).toBe(false);
    expect(listed.subgroups).toHaveLength(3);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('throws with the status Gitlab answered', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(page(403, { message: 'no' })));
    const provider = new GitLabProvider('', '', 'tok');
    await expect(provider.listSubgroups('school/cs')).rejects.toMatchObject({ status: 403 });
  });
});
