/**
 * The danger-zone cleanup finds a project team on Github by the id on its row
 * (in the organization of the stored id) and deletes it under its current
 * slug: teams are organization-wide, and the stored slug may now name another
 * class's team, or the team may have been renamed on Github.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const classroomFindUnique = vi.fn();
const classroomFindFirst = vi.fn();
vi.mock('@classmoji/database', async () => ({
  ...(await vi.importActual<typeof import('@classmoji/database/gitIdentity')>(
    '@classmoji/database/gitIdentity'
  )),
  default: () => ({
    classroom: {
      findUnique: (...a: unknown[]) => classroomFindUnique(...a),
      findFirst: (...a: unknown[]) => classroomFindFirst(...a),
    },
  }),
}));

const request = vi.fn();
vi.mock('../../git/GitHubProvider.ts', async () => ({
  fetchTeamById: (
    await vi.importActual<typeof import('../../git/GitHubProvider.ts')>(
      '../../git/GitHubProvider.ts'
    )
  ).fetchTeamById,
  GitHubProvider: { getUserOctokit: () => ({ request }) },
}));

const { deleteGitHubArtifacts, classroomGitHubArtifactPlan, getClassroomGitHubArtifactPlan } =
  await import('../classroom.service.ts');

const CLASSROOM = {
  id: 'class-1',
  slug: 'cs1-25f',
  git_org_id: 'org-1',
  content_repo: null,
  git_organization: {
    provider: 'GITHUB',
    login: 'cs1-org',
    provider_id: '500',
  },
  git_repos: [],
  import_job: null,
  // As the plan's query reads them: only teams with a stored Github id.
  teams: [
    { slug: 'blue-team', provider_id: '7' },
    { slug: 'red-team', provider_id: '8' },
  ],
};

const notFound = () => Object.assign(new Error('Not Found'), { status: 404 });

beforeEach(() => {
  vi.clearAllMocks();
  classroomFindUnique.mockResolvedValue(CLASSROOM);
  classroomFindFirst.mockResolvedValue(null);
});

describe('classroomGitHubArtifactPlan', () => {
  it("carries each project team's stored Github ids", () => {
    const plan = classroomGitHubArtifactPlan({
      orgLogin: 'cs1-org',
      slug: 'cs1-25f',
      contentRepo: null,
      gitRepoNames: [],
      orgId: '500',
      projectTeams: [{ slug: 'blue-team', providerId: '7' }],
    });
    expect(plan.find(a => a.label === 'project team')).toEqual({
      kind: 'team',
      org: 'cs1-org',
      name: 'blue-team',
      label: 'project team',
      team: { orgId: '500', teamId: '7' },
    });
  });

  it('reads only the teams with a stored Github id', async () => {
    await getClassroomGitHubArtifactPlan('class-1');
    expect(classroomFindUnique.mock.calls[0]![0].include.teams.where).toEqual({
      provider: 'GITHUB',
      provider_id: { not: null },
    });
  });
});

describe('deleteGitHubArtifacts', () => {
  it('looks each project team up by its id and deletes it under its current slug', async () => {
    request.mockImplementation(async (route: string, params: { team_id?: number }) => {
      if (route.startsWith('GET /organizations/')) {
        // blue-team was renamed on Github; red-team's id is gone there.
        if (params.team_id === 7) return { data: { id: 7, slug: 'blue-renamed', name: 'Blue' } };
        throw notFound();
      }
      return {};
    });

    const summary = await deleteGitHubArtifacts('class-1', 'user-token');

    const lookups = request.mock.calls
      .filter(([route]) => route.startsWith('GET'))
      .map(([route, params]) => [route, params]);
    expect(lookups).toEqual([
      ['GET /organizations/{org_id}/team/{team_id}', { org_id: 500, team_id: 7 }],
      ['GET /organizations/{org_id}/team/{team_id}', { org_id: 500, team_id: 8 }],
    ]);
    const deletes = request.mock.calls
      .filter(([route]) => route.startsWith('DELETE'))
      .map(([, params]) => (params as { team_slug: string }).team_slug);
    expect(deletes).toEqual(['cs1-25f-students', 'cs1-25f-assistants', 'blue-renamed']);
    expect(summary.deleted_teams).toBe(3);
    expect(summary.skipped).toBe(1);
    expect(summary.failures).toEqual([]);
  });

  it('never deletes a project team by its stored slug', async () => {
    request.mockImplementation(async (route: string) => {
      if (route.startsWith('GET')) throw notFound();
      return {};
    });

    const summary = await deleteGitHubArtifacts('class-1', 'user-token');

    const deletes = request.mock.calls
      .filter(([route]) => route.startsWith('DELETE'))
      .map(([, params]) => (params as { team_slug: string }).team_slug);
    expect(deletes).toEqual(['cs1-25f-students', 'cs1-25f-assistants']);
    expect(summary.skipped).toBe(2);
    expect(summary.failures).toEqual([]);
  });
});
