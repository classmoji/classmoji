/**
 * The checkpoint of a git-less (NATIVE) classroom: its `remote` asks no git
 * provider and names the classroom, and the commit goes to the classroom's own
 * store (`nativeContent.commitGroups`), never to `git clone`/`push`. A
 * classroom on Github still pushes.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const commitFilesToRemote = vi.fn();
vi.mock('../../helpers/gitCheckpoint.ts', async importOriginal => ({
  ...(await importOriginal<typeof import('../../helpers/gitCheckpoint.ts')>()),
  commitFilesToRemote,
}));

const services = await import('@classmoji/services');
const getGitProvider = vi.spyOn(services, 'getGitProvider');
const commitGroups = vi.spyOn(services.nativeContent, 'commitGroups');
const { realCheckpointDeps, commitCheckpointFiles } = await import('../contentCheckpoint.ts');

const nativeClassroom = {
  id: 'class-native',
  content_repo: 'content-native',
  git_organization: {
    provider: 'NATIVE',
    login: 'native',
    provider_id: 'native:class-native',
  },
};

beforeEach(() => {
  commitFilesToRemote.mockReset();
  getGitProvider.mockReset();
  getGitProvider.mockImplementation(() => {
    throw new Error('a git-less checkpoint must not ask for a git provider');
  });
  commitGroups.mockReset();
});

describe('the checkpoint of a git-less classroom', () => {
  it('has a remote that names the classroom and mints no token', async () => {
    const remote = await realCheckpointDeps().remote(nativeClassroom as never);
    expect(remote.url).toBe('classmoji-native:class-native');
    expect(remote).not.toHaveProperty('auth');
    expect(getGitProvider).not.toHaveBeenCalled();
  });

  it('reports no repository size', async () => {
    expect(await realCheckpointDeps().repoSizeKb(nativeClassroom as never)).toBeNull();
    expect(getGitProvider).not.toHaveBeenCalled();
  });

  it("commits to the classroom's store, never through git", async () => {
    commitGroups.mockResolvedValue({
      commit: 'c'.repeat(40),
      pushed: true,
      included: ['page:p1'],
      excluded: [],
      blobShas: { 'pages/a/content.json': 'a'.repeat(40) },
    });
    const groups = [
      {
        id: 'page:p1',
        files: [{ path: 'pages/a/content.json', content: '{}' }],
        expectBase: { paths: ['pages/a/content.json'], sha: null },
      },
    ];
    const result = await commitCheckpointFiles({
      remoteUrl: 'classmoji-native:class-native',
      groups,
      message: 'Checkpoint',
      author: { name: 'Bot', email: 'bot@example.test' },
    });
    expect(commitGroups).toHaveBeenCalledWith('class-native', groups);
    expect(commitFilesToRemote).not.toHaveBeenCalled();
    expect(result).toMatchObject({
      commit: 'c'.repeat(40),
      pushed: true,
      included: ['page:p1'],
      excluded: [],
      lazyFetches: 0,
    });
  });

  it('still pushes for a classroom on Github', async () => {
    commitFilesToRemote.mockResolvedValue({ commit: 'x' });
    await commitCheckpointFiles({
      remoteUrl: 'https://github.com/org/content.git',
      groups: [],
      message: 'Checkpoint',
      author: { name: 'Bot', email: 'bot@example.test' },
    });
    expect(commitFilesToRemote).toHaveBeenCalledTimes(1);
    expect(commitGroups).not.toHaveBeenCalled();
  });
});
