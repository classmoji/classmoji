import { afterEach, describe, expect, it, vi } from 'vitest';
import { GitLabProvider } from '../GitLabProvider.ts';

/** `searchSubgroups`: a GET of the group's subgroups with Gitlab's search, every page. */

const page = (status: number, body: unknown, next?: string) => ({
  ok: status >= 200 && status < 300,
  status,
  json: async () => body,
  text: async () => JSON.stringify(body),
  headers: new Headers(next ? { link: `<${next}>; rel="next"` } : {}),
});

afterEach(() => vi.unstubAllGlobals());

describe('GitLabProvider.searchSubgroups', () => {
  it("GETs the group's subgroups with the search, follows pages, and maps each", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        page(200, [{ id: 1, path: 'cs52-fall', name: 'CS 52', web_url: 'x' }], 'https://g/next')
      )
      .mockResolvedValueOnce(page(200, [{ id: 2, path: 'cs52', name: 'CS 52 lab' }]));
    vi.stubGlobal('fetch', fetchMock);

    const provider = new GitLabProvider('', '', 'tok');
    expect(await provider.searchSubgroups('school/cs', 'CS 52')).toEqual([
      { id: 1, path: 'cs52-fall', name: 'CS 52' },
      { id: 2, path: 'cs52', name: 'CS 52 lab' },
    ]);

    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toContain('/api/v4/groups/school%2Fcs/subgroups?search=CS%2052');
    expect((init as { method?: string } | undefined)?.method ?? 'GET').toBe('GET');
    expect(fetchMock.mock.calls[1][0]).toBe('https://g/next');
  });

  it('throws with the status Gitlab answered', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(page(403, { message: 'no' })));
    const provider = new GitLabProvider('', '', 'tok');
    await expect(provider.searchSubgroups('school/cs', 'x')).rejects.toMatchObject({
      status: 403,
    });
  });
});
