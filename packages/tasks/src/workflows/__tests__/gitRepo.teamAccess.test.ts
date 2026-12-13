/**
 * A team repo is shared with the team's own Github team only: Github teams
 * are organization-wide, and the team on a team's slug may be another
 * class's. The task asks `teamAdmin.checkProviderTeam` (the id on the team's
 * row against the team on its slug) before it gives any access.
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
  it('shares it with its own team, by the slug Github has', async () => {
    mocks.checkProviderTeam.mockResolvedValue({ state: 'own', slug: 'team-a', name: 'team-a' });

    await add();

    expect(mocks.checkProviderTeam).toHaveBeenCalledWith(
      expect.anything(),
      'org',
      { provider: 'GITHUB', login: 'org' },
      TEAM
    );
    expect(mocks.addTeamToRepo).toHaveBeenCalledWith('org', 'lab-1-team-a', 'team-a', 'maintain');
    expect(mocks.addTeamToRepo).toHaveBeenCalledWith(
      'org',
      'lab-1-team-a',
      'cs1-assistants',
      'maintain'
    );
  });

  it.each(['not_own', 'gone'] as const)(
    'shares nothing and stops, saying why, when the team is %s',
    async state => {
      mocks.checkProviderTeam.mockResolvedValue({ state });

      await expect(add()).rejects.toMatchObject({
        name: 'AbortTaskRunError',
        message: expect.stringContaining('is not this Classmoji team'),
      });
      expect(mocks.addTeamToRepo).not.toHaveBeenCalled();
      expect(mocks.metadataSet).toHaveBeenCalledWith('reason', 'team_not_own');
    }
  );
});
