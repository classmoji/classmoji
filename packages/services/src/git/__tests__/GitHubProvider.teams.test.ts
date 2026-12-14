/**
 * A Github team is made, never taken: the organization's teams are shared by
 * every classroom in it, so an existing team of the same name may be another
 * classroom's. Only `ensureClassroomTeam` takes an existing team, its
 * classroom's own `-students` / `-assistants` one.
 */
import { describe, it, expect, vi } from 'vitest';
import { GitHubProvider, fetchTeamById } from '../GitHubProvider.ts';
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

describe('fetchTeamById', () => {
  it('reads the team by the organization id and team id, wherever its slug is now', async () => {
    const request = vi.fn(async () => ({
      data: {
        id: 7,
        slug: 'blue-renamed',
        name: 'Blue Renamed',
        members_count: 3,
      },
    }));

    await expect(fetchTeamById({ request } as never, '500', '7')).resolves.toEqual({
      id: 7,
      slug: 'blue-renamed',
      name: 'Blue Renamed',
    });
    expect(request).toHaveBeenCalledWith('GET /organizations/{org_id}/team/{team_id}', {
      org_id: 500,
      team_id: 7,
    });
  });

  it('answers null when Github has no team of that id (404)', async () => {
    const request = vi.fn(async () => {
      throw notFound();
    });
    await expect(fetchTeamById({ request } as never, '500', '7')).resolves.toBeNull();
  });

  it('rethrows any other failure, so a caller never takes it for "gone"', async () => {
    const request = vi.fn(async () => {
      throw Object.assign(new Error('rate limited'), { status: 403 });
    });
    await expect(fetchTeamById({ request } as never, '500', '7')).rejects.toMatchObject({
      status: 403,
    });
  });

  it('answers null for a stored id that is not a Github team id, asking nothing', async () => {
    const request = vi.fn();
    await expect(fetchTeamById({ request } as never, '500', 'gl:12')).resolves.toBeNull();
    expect(request).not.toHaveBeenCalled();
  });

  it('refuses an organization id that is not a number', async () => {
    const request = vi.fn();
    await expect(fetchTeamById({ request } as never, 'cs1-org', '7')).rejects.toThrow(
      /organization id/
    );
    expect(request).not.toHaveBeenCalled();
  });

  it('is what GitHubProvider.getTeamById asks', async () => {
    const request = vi.fn(async () => ({
      data: { id: 7, slug: 'blue-team', name: 'Blue Team' },
    }));
    const provider = providerWith(request);
    await expect(provider.getTeamById('500', '7')).resolves.toMatchObject({
      slug: 'blue-team',
    });
  });
});
