/**
 * A team repo is shared with the team's own Github team only: Github teams
 * are organization-wide, and the team on a team's slug may be another
 * class's. The task asks `teamAdmin.checkProviderTeam` (the team found by the
 * id on its row) before it gives the team access, and uses the slug it
 * answers. A team with no Github team of its own stops the run, after the
 * assistants team was given the repo.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  addTeamToRepo: vi.fn(),
  checkProviderTeam: vi.fn(),
  metadataSet: vi.fn(),
}));

vi.mock('@trigger.dev/sdk', () => {
  class AbortTaskRunError extends Error {
    constructor(message: string) {
      super(message);
      this.name = 'AbortTaskRunError';
    }
  }
  return {
    AbortTaskRunError,
    task: (config: unknown) => config,
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    metadata: { set: (...a: unknown[]) => mocks.metadataSet(...a), flush: vi.fn() },
  };
});

vi.mock('@classmoji/services', () => ({
  ClassmojiService: {
    teamAdmin: { checkProviderTeam: (...a: unknown[]) => mocks.checkProviderTeam(...a) },
  },
  HelperService: {},
  ensureClassroomTeam: vi.fn(async () => ({ slug: 'cs1-assistants' })),
  getGitProvider: () => ({ addTeamToRepo: (...a: unknown[]) => mocks.addTeamToRepo(...a) }),
}));

vi.mock('../gitRepoAssignment.ts', () => ({ addAssignmentToRepo: vi.fn() }));
vi.mock('../../helpers/createRepository.ts', () => ({
  createOrFindRepository: vi.fn(),
  setUpRepository: vi.fn(),
}));
vi.mock('../../helpers/updateRepository.ts', () => ({ updateRepository: vi.fn() }));
vi.mock('../autograde.ts', () => ({ provisionAutogradeWorkflowForRepo: vi.fn() }));

const { addCollaboratorsToRepo } = await import('../gitRepo.ts');

const TEAM = { id: 'team-1', slug: 'team-a', provider_id: '7' };
const add = () =>
  addCollaboratorsToRepo({
    repository: { type: 'GROUP' },
    classroom: {
      id: 'class-1',
      slug: 'cs1',
      git_organization: { provider: 'GITHUB', login: 'org' },
    },
    repoName: 'lab-1-team-a',
    team: TEAM,
  } as unknown as Parameters<typeof addCollaboratorsToRepo>[0]);

beforeEach(() => {
  for (const m of Object.values(mocks)) m.mockReset();
  vi.spyOn(console, 'error').mockImplementation(() => {});
  mocks.addTeamToRepo.mockResolvedValue(undefined);
});

describe("sharing a team repo with the team's Github team", () => {
  it('shares it with its own team, by the slug Github has now', async () => {
    // Renamed by hand on Github: found by its id under the new slug.
    mocks.checkProviderTeam.mockResolvedValue({
      state: 'own',
      slug: 'team-a2',
      name: 'team-a2',
    });

    await add();

    expect(mocks.checkProviderTeam).toHaveBeenCalledWith(
      expect.anything(),
      { provider: 'GITHUB', login: 'org' },
      TEAM
    );
    expect(mocks.addTeamToRepo).toHaveBeenCalledWith('org', 'lab-1-team-a', 'team-a2', 'maintain');
    expect(mocks.addTeamToRepo).toHaveBeenCalledWith(
      'org',
      'lab-1-team-a',
      'cs1-assistants',
      'maintain'
    );
  });

  it.each([
    ['not_own', "lab-1-team-a was made, but the team team-a isn't linked to a Github team"],
    [
      'gone',
      "lab-1-team-a was made, but the team team-a's Github team was deleted or can't be reached",
    ],
  ] as const)(
    'gives the team nothing and stops, saying why, when it is %s: the assistants still get the repo',
    async (state, says) => {
      mocks.checkProviderTeam.mockResolvedValue({ state });

      const error = await add().then(
        () => null,
        (e: Error) => e
      );
      expect(error).toMatchObject({
        name: 'AbortTaskRunError',
        message: expect.stringContaining(says),
      });
      expect(error!.message).toContain('so the team has no access');
      // Never advice to delete the team (that takes its submissions and
      // grades), and no promise to link it.
      expect(error!.message).not.toMatch(/delete the|link it/i);
      expect(error!.message).toContain('hello@classmoji.io');
      // The repo is never left without staff access.
      expect(mocks.addTeamToRepo.mock.calls).toEqual([
        ['org', 'lab-1-team-a', 'cs1-assistants', 'maintain'],
      ]);
      expect(mocks.metadataSet).toHaveBeenCalledWith('reason', 'team_not_own');
      expect(mocks.metadataSet).toHaveBeenCalledWith('detail', 'team-a');
    }
  );

  const githubError = (status: number, message: string) =>
    Object.assign(new Error(message), { status });

  it('keeps the team reason when the assistants step then fails for good', async () => {
    mocks.checkProviderTeam.mockResolvedValue({ state: 'gone' });
    // A 422 no retry changes.
    mocks.addTeamToRepo.mockRejectedValue(githubError(422, 'Validation Failed'));

    const error = await add().then(
      () => null,
      (e: Error) => e
    );
    expect(error).toMatchObject({
      name: 'AbortTaskRunError',
      message: expect.stringContaining('so the team has no access'),
    });
    expect(mocks.metadataSet).toHaveBeenCalledWith('reason', 'team_not_own');
  });

  it('rethrows a Github blip in the assistants step, so the run is retried', async () => {
    mocks.checkProviderTeam.mockResolvedValue({ state: 'gone' });
    mocks.addTeamToRepo.mockRejectedValue(githubError(502, 'Bad Gateway'));

    await expect(add()).rejects.toThrow('Bad Gateway');
    expect(mocks.metadataSet).not.toHaveBeenCalledWith('reason', 'team_not_own');
  });

  it('answers a missing app permission in the assistants step with the permission message', async () => {
    mocks.checkProviderTeam.mockResolvedValue({ state: 'gone' });
    mocks.addTeamToRepo.mockRejectedValue(
      githubError(403, 'Resource not accessible by integration')
    );

    await expect(add()).rejects.toMatchObject({ name: 'AbortTaskRunError' });
    expect(mocks.metadataSet).toHaveBeenCalledWith('reason', 'permission_denied');
    expect(mocks.metadataSet).not.toHaveBeenCalledWith('reason', 'team_not_own');
  });

  it('fails as Github answered when only the assistants step fails', async () => {
    mocks.checkProviderTeam.mockResolvedValue({ state: 'own', slug: 'team-a', name: 'team-a' });
    mocks.addTeamToRepo
      .mockResolvedValueOnce(undefined)
      .mockRejectedValue(githubError(502, 'Bad Gateway'));

    await expect(add()).rejects.toThrow('Bad Gateway');
    expect(mocks.metadataSet).not.toHaveBeenCalled();
  });

  it("stops before anything when the team's check fails, so the run is retried", async () => {
    mocks.checkProviderTeam.mockRejectedValue(new Error('Github unreachable'));

    await expect(add()).rejects.toThrow('Github unreachable');
    expect(mocks.metadataSet).not.toHaveBeenCalledWith('reason', 'team_not_own');
  });
});
