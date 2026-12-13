/**
 * The lookups the repo create stands on: a repo found by the id Classmoji
 * stored (null only for Github's 404, which also covers a repo the app lost
 * access to), and closing an issue a concurrent run opened twice.
 */
import { describe, it, expect, vi } from 'vitest';
import { GitHubProvider } from '../GitHubProvider.ts';

const withRequest = (request: ReturnType<typeof vi.fn>) => {
  const provider = new GitHubProvider('1');
  (provider as unknown as { _octokit: unknown })._octokit = { request };
  return provider;
};

const httpError = (status: number, message: string) =>
  Object.assign(new Error(message), { name: 'HttpError', status });

describe('GitHubProvider.getRepositoryById', () => {
  it('answers the name, owner and owner id of the repo with that id', async () => {
    const request = vi.fn(async () => ({
      data: { id: 42, name: 'lab-1-ada-renamed', owner: { login: 'acme', id: 9001 } },
    }));

    await expect(withRequest(request).getRepositoryById('42')).resolves.toEqual({
      name: 'lab-1-ada-renamed',
      namespace: 'acme',
      namespaceId: '9001',
      pendingDeletion: false,
    });
    expect(request).toHaveBeenCalledWith('GET /repositories/{repository_id}', {
      repository_id: 42,
    });
  });

  it('answers null for a repo Github does not find', async () => {
    const request = vi.fn(async () => {
      throw httpError(404, 'Not Found');
    });

    await expect(withRequest(request).getRepositoryById('42')).resolves.toBeNull();
  });

  it('throws any other failure, so nothing is decided on it', async () => {
    for (const error of [httpError(403, 'Forbidden'), httpError(502, 'Bad Gateway')]) {
      const request = vi.fn(async () => {
        throw error;
      });
      await expect(withRequest(request).getRepositoryById('42')).rejects.toBe(error);
    }
  });
});

describe('GitHubProvider.closeIssue', () => {
  it('closes the issue as not planned', async () => {
    const request = vi.fn(async () => ({ data: {} }));

    await withRequest(request).closeIssue('acme', 'lab-1-ada', 7);

    expect(request).toHaveBeenCalledWith('PATCH /repos/{owner}/{repo}/issues/{issue_number}', {
      owner: 'acme',
      repo: 'lab-1-ada',
      issue_number: 7,
      state: 'closed',
      state_reason: 'not_planned',
    });
  });
});
