/**
 * The danger-zone cleanup deletes a project team on Github only while the
 * team on its slug is still the classroom's own (the id on its row): teams
 * are organization-wide, and the slug may now name another class's team.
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
vi.mock('../../git/GitHubProvider.ts', () => ({
  GitHubProvider: { getUserOctokit: () => ({ request }) },
}));

const { deleteGitHubArtifacts, classroomGitHubArtifactPlan } =
  await import('../classroom.service.ts');

const CLASSROOM = {
  id: 'class-1',
  slug: 'cs1-25f',
  git_org_id: 'org-1',
  content_repo: null,
  git_organization: { provider: 'GITHUB', login: 'cs1-org' },
  git_repos: [],
  import_job: null,
  teams: [
    { slug: 'blue-team', provider_id: '7' },
    { slug: 'red-team', provider_id: '8' },
    { slug: 'old-team', provider_id: null },
  ],
};

beforeEach(() => {
  vi.clearAllMocks();
  classroomFindUnique.mockResolvedValue(CLASSROOM);
  classroomFindFirst.mockResolvedValue(null);
});

describe('classroomGitHubArtifactPlan', () => {
  it("carries each project team's stored Github id", () => {
    const plan = classroomGitHubArtifactPlan({
      orgLogin: 'cs1-org',
      slug: 'cs1-25f',
      contentRepo: null,
      gitRepoNames: [],
      teamSlugs: ['blue-team'],
      teamProviderIds: { 'blue-team': '7' },
    });
    expect(plan.find(a => a.label === 'project team')).toEqual({
      kind: 'team',
      org: 'cs1-org',
      name: 'blue-team',
      label: 'project team',
      providerId: '7',
    });
  });

  it('leaves out a project team with no stored Github id', () => {
    const plan = classroomGitHubArtifactPlan({
      orgLogin: 'cs1-org',
      slug: 'cs1-25f',
      contentRepo: null,
      gitRepoNames: [],
      teamSlugs: ['blue-team', 'old-team'],
      teamProviderIds: { 'blue-team': '7' },
    });
    expect(plan.filter(a => a.kind === 'team').map(a => a.name)).toEqual([
      'cs1-25f-students',
      'cs1-25f-assistants',
      'blue-team',
    ]);
  });
});

describe('deleteGitHubArtifacts', () => {
  it("deletes only the project teams still carrying the classroom's id", async () => {
    request.mockImplementation(async (route: string, params: { team_slug?: string }) => {
      if (route.startsWith('GET')) {
        // red-team's slug now names another class's team.
        return { data: { id: params.team_slug === 'blue-team' ? 7 : 99 } };
      }
      return {};
    });

    const summary = await deleteGitHubArtifacts('class-1', 'user-token');

    const deletes = request.mock.calls
      .filter(([route]) => route.startsWith('DELETE'))
      .map(([, params]) => (params as { team_slug: string }).team_slug);
    expect(deletes).toEqual(['cs1-25f-students', 'cs1-25f-assistants', 'blue-team']);
    expect(summary.deleted_teams).toBe(3);
    expect(summary.failures).toEqual([
      "project team red-team: the Github team of this name is not this classroom's — not deleted",
    ]);
  });

  it('counts a project team already gone as skipped', async () => {
    request.mockImplementation(async (route: string) => {
      if (route.startsWith('GET')) throw Object.assign(new Error('Not Found'), { status: 404 });
      return {};
    });

    const summary = await deleteGitHubArtifacts('class-1', 'user-token');

    expect(summary.skipped).toBe(2);
    expect(summary.failures).toEqual([]);
  });
});
