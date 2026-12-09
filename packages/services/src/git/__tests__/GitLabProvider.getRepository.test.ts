/**
 * The import's "template repository no longer exists" branch rests on this:
 * a missing Gitlab project is rejected with `status: 404`, as Octokit does on
 * Github. The HTTP layer is stubbed, not the provider.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { GitLabProvider } from '../GitLabProvider.ts';

function res(status: number, body?: unknown) {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => (body === undefined ? '' : JSON.stringify(body)),
    headers: new Headers(),
  };
}

afterEach(() => vi.unstubAllGlobals());

describe('GitLabProvider.getRepository', () => {
  it('rejects a missing project with status 404', async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(res(404, { message: '404 Project Not Found' }));
    vi.stubGlobal('fetch', fetchMock);

    const provider = new GitLabProvider('g', 'g', 'tok');

    await expect(provider.getRepository('grp/templates', 'lab1')).rejects.toMatchObject({
      status: 404,
    });
    expect(fetchMock.mock.calls[0][0]).toContain(
      `/api/v4/projects/${encodeURIComponent('grp/templates/lab1')}`
    );
  });

  it('returns a found project, with no template mark', async () => {
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(
          res(200, { id: 9, path: 'lab1', web_url: 'https://gitlab.com/grp/templates/lab1' })
        )
    );

    const repo = await new GitLabProvider('g', 'g', 'tok').getRepository('grp/templates', 'lab1');

    expect(repo).toEqual({ id: '9', name: 'lab1', url: 'https://gitlab.com/grp/templates/lab1' });
  });
});
