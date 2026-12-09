import { describe, it, expect, vi } from 'vitest';
import { GitHubProvider } from '../GitHubProvider.ts';

function providerWith(request: ReturnType<typeof vi.fn>): GitHubProvider {
  const provider = new GitHubProvider('1');
  (provider as unknown as { _octokit: unknown })._octokit = { request };
  return provider;
}

describe('GitHubProvider.isTemplateRepository', () => {
  it('reads the mark from the repository', async () => {
    const request = vi.fn(async () => ({ data: { is_template: true } }));

    await expect(providerWith(request).isTemplateRepository('org', 'lab1')).resolves.toBe(true);
    expect(request).toHaveBeenCalledWith('GET /repos/{owner}/{repo}', {
      owner: 'org',
      repo: 'lab1',
    });
  });

  it('answers false for an unmarked repository', async () => {
    const request = vi.fn(async () => ({ data: { is_template: false } }));

    await expect(providerWith(request).isTemplateRepository('org', 'lab1')).resolves.toBe(false);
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
