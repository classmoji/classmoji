/**
 * Deleting the repository a GitRepo row names, by the provider id on the row:
 * each branch of `locateProviderRepo` (instance check, not found, elsewhere by
 * path and by owner id, waiting to be deleted, deletable) and of
 * `deleteLocatedRepo` (Gitlab by id, Github by owner and name, a 404 on the
 * delete, any other failure, a repo the lookup said to leave).
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

import {
  deleteLocatedRepo,
  deleteProviderRepoById,
  locateProviderRepo,
} from '../deleteRepoById.ts';
import type { GitProvider, RepositoryById } from '../GitProvider.ts';

const getRepositoryById = vi.fn();
const deleteRepository = vi.fn();
const deleteRepositoryById = vi.fn();
const gitProvider = {
  getRepositoryById,
  deleteRepository,
  deleteRepositoryById,
} as unknown as GitProvider;

const GITHUB = { provider: 'GITHUB' };
const GITLAB_COM = { provider: 'GITLAB', gitlab_instance_id: null };
const GITLAB_SELF = { provider: 'GITLAB', gitlab_instance_id: 'inst-1' };

const repo = (over: Partial<RepositoryById> = {}): RepositoryById => ({
  name: 'hw1-ada',
  namespace: 'cs1-org',
  pendingDeletion: false,
  ...over,
});

const status = (code: number) => Object.assign(new Error(`status ${code}`), { status: code });

beforeEach(() => {
  for (const mock of [getRepositoryById, deleteRepository, deleteRepositoryById]) {
    mock.mockReset();
  }
});

describe('locateProviderRepo', () => {
  it('refuses a Gitlab id of another instance without a lookup', async () => {
    await expect(
      locateProviderRepo({
        gitProvider,
        gitOrganization: GITLAB_SELF,
        providerId: 'inst-2:111',
        namespace: 'school/cs1/projects',
      })
    ).rejects.toThrow("not one of this organization's Gitlab instance");
    await expect(
      locateProviderRepo({
        gitProvider,
        gitOrganization: GITLAB_SELF,
        providerId: '111',
        namespace: 'school/cs1/projects',
      })
    ).rejects.toThrow("not one of this organization's Gitlab instance");
    expect(getRepositoryById).not.toHaveBeenCalled();
  });

  it('looks a Gitlab id up raw: unscoped on gitlab.com, the instance prefix dropped on its own instance', async () => {
    getRepositoryById.mockResolvedValue(repo({ namespace: 'school/cs1/projects' }));

    const onCom = await locateProviderRepo({
      gitProvider,
      gitOrganization: GITLAB_COM,
      providerId: '111',
      namespace: 'school/cs1/projects',
    });
    const onSelf = await locateProviderRepo({
      gitProvider,
      gitOrganization: GITLAB_SELF,
      providerId: 'inst-1:222',
      namespace: 'school/cs1/projects',
    });

    expect(getRepositoryById.mock.calls).toEqual([['111'], ['222']]);
    expect(onCom).toMatchObject({ id: '111', skipped: null });
    expect(onSelf).toMatchObject({ id: '222', skipped: null });
  });

  it('a gitlab.com organization refuses an instance-scoped id', async () => {
    await expect(
      locateProviderRepo({
        gitProvider,
        gitOrganization: GITLAB_COM,
        providerId: 'inst-1:111',
        namespace: 'school/cs1/projects',
      })
    ).rejects.toThrow("not one of this organization's Gitlab instance");
  });

  it('no repository with that id is not_found', async () => {
    getRepositoryById.mockResolvedValue(null);

    const located = await locateProviderRepo({
      gitProvider,
      gitOrganization: GITHUB,
      providerId: '111',
      namespace: 'cs1-org',
    });

    expect(located).toEqual({ id: '111', found: null, skipped: 'not_found' });
  });

  it('compares the namespace path ignoring case when no owner id is given', async () => {
    getRepositoryById.mockResolvedValueOnce(repo({ namespace: 'CS1-Org' }));
    getRepositoryById.mockResolvedValueOnce(repo({ namespace: 'other-org' }));
    const args = { gitProvider, gitOrganization: GITHUB, providerId: '111', namespace: 'cs1-org' };

    expect((await locateProviderRepo(args)).skipped).toBeNull();
    expect((await locateProviderRepo(args)).skipped).toBe('elsewhere');
  });

  it('compares by owner id when both sides have one: a renamed org matches, a namesake does not', async () => {
    getRepositoryById.mockResolvedValueOnce(
      repo({ namespace: 'cs1-org-2026', namespaceId: '9001' })
    );
    getRepositoryById.mockResolvedValueOnce(repo({ namespace: 'cs1-org', namespaceId: '5555' }));
    const args = {
      gitProvider,
      gitOrganization: GITHUB,
      providerId: '111',
      namespace: 'cs1-org',
      namespaceId: '9001',
    };

    expect((await locateProviderRepo(args)).skipped).toBeNull();
    expect((await locateProviderRepo(args)).skipped).toBe('elsewhere');
  });

  it('falls back to the path when the lookup returns no owner id', async () => {
    getRepositoryById.mockResolvedValue(repo({ namespace: 'cs1-org' }));

    const located = await locateProviderRepo({
      gitProvider,
      gitOrganization: GITHUB,
      providerId: '111',
      namespace: 'cs1-org',
      namespaceId: '9001',
    });

    expect(located.skipped).toBeNull();
  });

  it('a repository already waiting to be deleted is left', async () => {
    getRepositoryById.mockResolvedValue(
      repo({ namespace: 'school/cs1/projects', pendingDeletion: true })
    );

    const located = await locateProviderRepo({
      gitProvider,
      gitOrganization: GITLAB_COM,
      providerId: '111',
      namespace: 'school/cs1/projects',
    });

    expect(located.skipped).toBe('pending_deletion');
  });

  it('a lookup failure other than not found throws', async () => {
    getRepositoryById.mockRejectedValue(status(502));

    await expect(
      locateProviderRepo({
        gitProvider,
        gitOrganization: GITHUB,
        providerId: '111',
        namespace: 'cs1-org',
      })
    ).rejects.toThrow('status 502');
  });
});

describe('deleteLocatedRepo', () => {
  it('deletes on Github by the owner and name the lookup returned', async () => {
    const result = await deleteLocatedRepo({
      gitProvider,
      gitOrganization: GITHUB,
      located: {
        id: '111',
        found: repo({ name: 'renamed', namespace: 'cs1-org-2026' }),
        skipped: null,
      },
    });

    expect(result).toEqual({ deleted: true, skipped: null });
    expect(deleteRepository.mock.calls).toEqual([['cs1-org-2026', 'renamed']]);
    expect(deleteRepositoryById).not.toHaveBeenCalled();
  });

  it('deletes on Gitlab by id', async () => {
    const result = await deleteLocatedRepo({
      gitProvider,
      gitOrganization: GITLAB_SELF,
      located: { id: '111', found: repo({ namespace: 'school/cs1/projects' }), skipped: null },
    });

    expect(result).toEqual({ deleted: true, skipped: null });
    expect(deleteRepositoryById.mock.calls).toEqual([['111']]);
    expect(deleteRepository).not.toHaveBeenCalled();
  });

  it('a 404 on the delete (gone since the lookup) is not_found, on either provider', async () => {
    deleteRepositoryById.mockRejectedValue(status(404));
    deleteRepository.mockRejectedValue(status(404));
    const located = { id: '111', found: repo(), skipped: null };

    expect(await deleteLocatedRepo({ gitProvider, gitOrganization: GITLAB_COM, located })).toEqual({
      deleted: false,
      skipped: 'not_found',
    });
    expect(await deleteLocatedRepo({ gitProvider, gitOrganization: GITHUB, located })).toEqual({
      deleted: false,
      skipped: 'not_found',
    });
  });

  it('any other delete failure throws', async () => {
    deleteRepositoryById.mockRejectedValue(status(403));

    await expect(
      deleteLocatedRepo({
        gitProvider,
        gitOrganization: GITLAB_COM,
        located: { id: '111', found: repo(), skipped: null },
      })
    ).rejects.toThrow('status 403');
  });

  it('leaves a repository the lookup said to leave, with no provider call', async () => {
    for (const skipped of ['not_found', 'elsewhere', 'pending_deletion'] as const) {
      const result = await deleteLocatedRepo({
        gitProvider,
        gitOrganization: GITHUB,
        located: { id: '111', found: skipped === 'not_found' ? null : repo(), skipped },
      });
      expect(result).toEqual({ deleted: false, skipped });
    }
    expect(deleteRepository).not.toHaveBeenCalled();
    expect(deleteRepositoryById).not.toHaveBeenCalled();
  });
});

describe('deleteProviderRepoById', () => {
  it('looks up, then deletes what it may', async () => {
    getRepositoryById.mockResolvedValue(repo({ namespace: 'school/cs1/projects' }));

    const result = await deleteProviderRepoById({
      gitProvider,
      gitOrganization: GITLAB_SELF,
      providerId: 'inst-1:111',
      namespace: 'school/cs1/projects',
    });

    expect(result).toEqual({ deleted: true, skipped: null });
    expect(deleteRepositoryById.mock.calls).toEqual([['111']]);
  });

  it('answers why it left one, and deletes nothing', async () => {
    getRepositoryById.mockResolvedValue(repo({ namespace: 'other-org' }));

    const result = await deleteProviderRepoById({
      gitProvider,
      gitOrganization: GITHUB,
      providerId: '111',
      namespace: 'cs1-org',
    });

    expect(result).toEqual({ deleted: false, skipped: 'elsewhere' });
    expect(deleteRepository).not.toHaveBeenCalled();
  });
});
