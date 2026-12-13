/**
 * A Github team is made, never taken: the organization's teams are shared by
 * every classroom in it, so an existing team of the same name may be another
 * classroom's. Only `ensureClassroomTeam` takes an existing team, its
 * classroom's own `-students` / `-assistants` one.
 */
import { describe, it, expect, vi } from 'vitest';
import { GitHubProvider } from '../GitHubProvider.ts';
import { ensureClassroomTeam } from '../index.ts';

const taken = () => Object.assign(new Error('Validation Failed'), { status: 422 });
const notFound = () => Object.assign(new Error('Not Found'), { status: 404 });

const providerWith = (request: ReturnType<typeof vi.fn>) => {
  const provider = new GitHubProvider('1');
  (provider as unknown as { _octokit: unknown })._octokit = { request };
  return provider;
};

describe('GitHubProvider.createTeam', () => {
  it('returns the team Github made', async () => {
    const request = vi.fn(async () => ({ data: { id: 8, slug: 'blue-team', name: 'Blue Team' } }));
    const provider = providerWith(request);

    await expect(provider.createTeam('org', 'Blue Team')).resolves.toEqual({
      id: 8,
      slug: 'blue-team',
      name: 'Blue Team',
    });
    expect(request).toHaveBeenCalledWith('POST /orgs/{org}/teams', {
      org: 'org',
      name: 'Blue Team',
      privacy: 'closed',
    });
  });

  it('throws when the name is taken, and never looks the existing team up', async () => {
    const request = vi.fn(async () => {
      throw taken();
    });
    const provider = providerWith(request);

    await expect(provider.createTeam('org', 'Blue Team')).rejects.toMatchObject({ status: 422 });
    expect(request).toHaveBeenCalledTimes(1);
  });
});

describe('ensureClassroomTeam', () => {
  it("takes the classroom's own team when another call made it first", async () => {
    const getTeam = vi
      .fn()
      .mockRejectedValueOnce(notFound())
      .mockResolvedValueOnce({ id: 5, slug: 'cs1-25f-students', name: 'cs1-25f-students' });
    const createTeam = vi.fn(async () => {
      throw taken();
    });

    const team = await ensureClassroomTeam(
      { getTeam, createTeam } as never,
      'org',
      { slug: 'cs1-25f' },
      'STUDENT'
    );

    expect(team).toMatchObject({ id: 5 });
    expect(createTeam).toHaveBeenCalledWith('org', 'cs1-25f-students');
    expect(getTeam).toHaveBeenLastCalledWith('org', 'cs1-25f-students');
  });

  it('rethrows any other create failure', async () => {
    const getTeam = vi.fn().mockRejectedValue(notFound());
    const createTeam = vi.fn(async () => {
      throw Object.assign(new Error('forbidden'), { status: 403 });
    });

    await expect(
      ensureClassroomTeam({ getTeam, createTeam } as never, 'org', { slug: 'cs1-25f' }, 'ASSISTANT')
    ).rejects.toThrow('forbidden');
    expect(getTeam).toHaveBeenCalledTimes(1);
  });
});
