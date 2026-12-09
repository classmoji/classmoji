import { describe, it, expect, vi } from 'vitest';
import { GitHubProvider } from '../GitHubProvider.ts';

function providerWith(request: ReturnType<typeof vi.fn>): GitHubProvider {
  const provider = new GitHubProvider('1');
  (provider as unknown as { _octokit: unknown })._octokit = { request };
  return provider;
}

describe('GitHubProvider.getRepository', () => {
  const repo = { id: 7, name: 'lab1', html_url: 'https://github.com/org/lab1', node_id: 'R_7' };

  it('carries the template mark from the one read it makes', async () => {
    const request = vi.fn(async () => ({ data: { ...repo, is_template: true } }));

    await expect(providerWith(request).getRepository('org', 'lab1')).resolves.toMatchObject({
      name: 'lab1',
      is_template: true,
    });
    expect(request).toHaveBeenCalledTimes(1);
    expect(request).toHaveBeenCalledWith('GET /repos/{owner}/{repo}', {
      owner: 'org',
      repo: 'lab1',
    });
  });

  it('reports an unmarked repository as unmarked', async () => {
    const request = vi.fn(async () => ({ data: { ...repo, is_template: false } }));

    await expect(providerWith(request).getRepository('org', 'lab1')).resolves.toMatchObject({
      is_template: false,
    });
  });
});

describe('GitHubProvider.markAsTemplate', () => {
  // Nothing else rides on the request: a rename, a visibility change or
  // `is_template: false` here would change more than the mark.
  it('sets the mark and nothing else', async () => {
    const request = vi.fn(async () => ({ data: {} }));

    await providerWith(request).markAsTemplate('org', 'lab1');

    expect(request).toHaveBeenCalledTimes(1);
    expect(request).toHaveBeenCalledWith('PATCH /repos/{owner}/{repo}', {
      owner: 'org',
      repo: 'lab1',
      is_template: true,
    });
  });
});
