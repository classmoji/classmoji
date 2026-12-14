/**
 * The lookups the repo create stands on, on Gitlab: a project found by the id
 * Classmoji stored (null for a 404, waiting to be deleted when Gitlab marked
 * it so), and closing an issue a concurrent run opened twice. The HTTP layer
 * is stubbed, not the provider.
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

const project = (extra: Record<string, unknown> = {}) => ({
  id: 55,
  path: 'lab-1-ada',
  namespace: { full_path: 'cs52/26f/projects', id: 77 },
  ...extra,
});

describe('GitLabProvider.getRepositoryById', () => {
  it('answers the path and namespace of the project with that id', async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(res(200, project()));
    vi.stubGlobal('fetch', fetchMock);

    await expect(new GitLabProvider('g', 'g', 'tok').getRepositoryById('55')).resolves.toEqual({
      name: 'lab-1-ada',
      namespace: 'cs52/26f/projects',
      namespaceId: '77',
      pendingDeletion: false,
    });
    expect(fetchMock.mock.calls[0][0]).toMatch(/\/api\/v4\/projects\/55$/);
  });

  it.each([
    ['marked_for_deletion_on', { marked_for_deletion_on: '2026-12-20' }],
    ['marked_for_deletion_at (older Gitlab)', { marked_for_deletion_at: '2026-12-20' }],
  ])('says a project with %s is waiting to be deleted', async (_field, extra) => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(res(200, project(extra))));

    await expect(
      new GitLabProvider('g', 'g', 'tok').getRepositoryById('55')
    ).resolves.toMatchObject({ pendingDeletion: true });
  });

  it('answers null for a project Gitlab does not find', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValueOnce(res(404, { message: '404 Project Not Found' }))
    );

    await expect(new GitLabProvider('g', 'g', 'tok').getRepositoryById('55')).resolves.toBeNull();
  });

  it('throws any other failure, with its status', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(res(503, { message: 'down' })));

    await expect(new GitLabProvider('g', 'g', 'tok').getRepositoryById('55')).rejects.toMatchObject(
      { status: 503 }
    );
  });
});

describe('GitLabProvider.deleteRepositoryById', () => {
  it('deletes the project by the id Gitlab gave it, not by its path', async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(res(202, { message: '202 Accepted' }));
    vi.stubGlobal('fetch', fetchMock);

    await new GitLabProvider('g', 'g', 'tok').deleteRepositoryById('55');

    expect(fetchMock.mock.calls[0][0]).toMatch(/\/api\/v4\/projects\/55$/);
    expect(fetchMock.mock.calls[0][1]).toMatchObject({ method: 'DELETE' });
  });

  it('throws a 404 with its status', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(res(404, { message: 'gone' })));

    await expect(
      new GitLabProvider('g', 'g', 'tok').deleteRepositoryById('55')
    ).rejects.toMatchObject({ status: 404 });
  });
});

describe('GitLabProvider.closeIssue', () => {
  it('closes the issue by its iid with state_event close', async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(res(200, { iid: 7, state: 'closed' }));
    vi.stubGlobal('fetch', fetchMock);

    await new GitLabProvider('g', 'g', 'tok').closeIssue('cs52/26f/projects', 'lab-1-ada', 7);

    const [url, init] = fetchMock.mock.calls[0] as [string, { method: string; body: string }];
    expect(url).toContain(
      `/api/v4/projects/${encodeURIComponent('cs52/26f/projects/lab-1-ada')}/issues/7`
    );
    expect(init.method).toBe('PUT');
    expect(JSON.parse(init.body)).toEqual({ state_event: 'close' });
  });
});
