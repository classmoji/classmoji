/**
 * The Github team link script's rules, against a fake Github organization and
 * in-memory team rows: a unique row is linked, a missing team is listed, an id
 * another row holds is listed, two classrooms sharing one team are split (the
 * oldest keeps it), a second run changes nothing, and a dry run writes
 * nothing anywhere.
 */
import { describe, expect, it } from 'vitest';

import {
  formatLinkReport,
  hasLinkFailures,
  LINK_GITHUB_TEAMS_TOOL,
  runLinkGithubTeams,
  type GithubTeam,
  type LinkDeps,
  type LinkOrg,
  type UnlinkedTeam,
} from '../linkGithubTeams.ts';

const ORG: LinkOrg = {
  id: 'org-1',
  login: 'cs-org',
  provider_id: '500',
  github_installation_id: '1',
};
const notFound = () => Object.assign(new Error('Not Found'), { status: 404 });
const slugOf = (name: string) => name.trim().toLowerCase().replace(/\s+/g, '-');

interface Row {
  id: string;
  slug: string;
  created_at: Date;
  provider: string | null;
  provider_id: string | null;
  classroom: { id: string; slug: string };
}

function world() {
  let nextId = 100;
  const github = {
    teams: new Map<string, GithubTeam & { members: Set<string>; repos: Map<string, string> }>(),
    repos: new Map<string, { name: string; namespace: string }>(),
    calls: [] as string[],
  };
  const addTeam = (name: string, members: string[] = []) => {
    const team = {
      id: nextId++,
      name,
      slug: slugOf(name),
      members: new Set(members),
      repos: new Map(),
    };
    github.teams.set(team.slug, team);
    return team;
  };
  const rows: Row[] = [];
  const members = new Map<string, Array<{ userId: string; login: string | null }>>();
  const repos = new Map<string, Array<{ id: string; providerId: string }>>();
  const audits: Array<{
    classroomId: string;
    teamId: string;
    data: Record<string, unknown>;
  }> = [];

  const provider = {
    async getTeam(_org: string, slug: string) {
      const team = github.teams.get(slug);
      if (!team) throw notFound();
      return { id: team.id, slug: team.slug, name: team.name };
    },
    async addTeamMember(_org: string, slug: string, login: string) {
      github.calls.push(`add ${slug} ${login}`);
      github.teams.get(slug)!.members.add(login);
    },
    async removeTeamMember(_org: string, slug: string, login: string) {
      github.calls.push(`remove ${slug} ${login}`);
      github.teams.get(slug)!.members.delete(login);
    },
    async addTeamToRepo(_org: string, repo: string, slug: string, permission: string) {
      github.calls.push(`grant ${slug} ${repo}`);
      github.teams.get(slug)!.repos.set(repo, permission);
    },
    async getRepositoryById(id: string) {
      return github.repos.get(id) ?? null;
    },
    async deleteTeam(_org: string, slug: string) {
      github.calls.push(`delete ${slug}`);
      github.teams.delete(slug);
    },
  };

  const deps = (apply: boolean): LinkDeps => ({
    async findUnlinkedTeams() {
      return rows
        .filter(row => row.provider_id === null)
        .map((row): UnlinkedTeam => ({
          id: row.id,
          slug: row.slug,
          created_at: row.created_at,
          provider: row.provider,
          classroom: row.classroom,
          org: ORG,
        }));
    },
    isReservedSlug: slug => slug.endsWith('-students') || slug.endsWith('-assistants'),
    async provider() {
      return provider;
    },
    async rowHoldingId(providerId) {
      return rows.find(row => row.provider_id === providerId)?.id ?? null;
    },
    async members(teamId) {
      return members.get(teamId) ?? [];
    },
    async repos(teamId) {
      return repos.get(teamId) ?? [];
    },
    write: apply
      ? {
          async createTeam({ classroomSlug, name }) {
            const team = addTeam(`${name} ${classroomSlug}`);
            github.calls.push(`create ${team.slug}`);
            return { id: team.id, slug: team.slug, name: team.name };
          },
          async link(teamId, { providerId, slug }) {
            if (rows.some(row => row.provider_id === providerId)) return 'taken';
            const row = rows.find(r => r.id === teamId && r.provider_id === null);
            if (!row) return 'lost';
            row.provider_id = providerId;
            row.provider = 'GITHUB';
            if (slug) row.slug = slug;
            return 'linked';
          },
          async audit(row) {
            audits.push(row);
          },
        }
      : null,
    log: () => {},
  });

  const row = (
    id: string,
    slug: string,
    classroomSlug: string,
    day: number,
    extra: Partial<Row> = {}
  ) => {
    const r: Row = {
      id,
      slug,
      created_at: new Date(Date.UTC(2025, 0, day)),
      provider: null,
      provider_id: null,
      classroom: { id: `class-${classroomSlug}`, slug: classroomSlug },
      ...extra,
    };
    rows.push(r);
    return r;
  };

  return { github, addTeam, rows, row, members, repos, audits, deps };
}

describe('runLinkGithubTeams', () => {
  it('links a row whose slug names one Github team, setting its provider', async () => {
    const w = world();
    const team = w.addTeam('Blue Team');
    const blue = w.row('t-blue', 'blue-team', 'cs1', 1);

    const summary = await runLinkGithubTeams(w.deps(true));

    expect(blue).toMatchObject({
      provider: 'GITHUB',
      provider_id: String(team.id),
      slug: 'blue-team',
    });
    expect(summary.rows).toEqual([{ teamId: 't-blue', outcome: 'linked' }]);
    expect(w.audits).toEqual([
      {
        classroomId: 'class-cs1',
        teamId: 't-blue',
        data: {
          team_id: 't-blue',
          provider_id: String(team.id),
          linked: true,
          provider_set: true,
          shared_with_rows: 0,
        },
      },
    ]);
    expect(w.github.calls).toEqual([]);
  });

  it('lists a row whose Github team is not found, writing nothing', async () => {
    const w = world();
    const gone = w.row('t-gone', 'gone-team', 'cs1', 1);

    const summary = await runLinkGithubTeams(w.deps(true));

    expect(gone.provider_id).toBeNull();
    expect(summary.rows).toEqual([{ teamId: 't-gone', outcome: 'not_found' }]);
    expect(w.audits).toEqual([]);
    expect(formatLinkReport(summary)).toContain('t-gone not_found');
  });

  it('lists a row whose Github team id another row already stores, writing nothing', async () => {
    const w = world();
    const team = w.addTeam('Blue Team');
    w.row('t-linked', 'blue-team', 'cs0', 1, {
      provider: 'GITHUB',
      provider_id: String(team.id),
    });
    const blue = w.row('t-blue', 'blue-team', 'cs1', 2);
    const deps = w.deps(true);
    const linkCalls: string[] = [];
    const link = deps.write!.link;
    deps.write!.link = async (teamId, data) => {
      linkCalls.push(teamId);
      return link(teamId, data);
    };

    const summary = await runLinkGithubTeams(deps);

    expect(blue.provider_id).toBeNull();
    expect(summary.rows).toEqual([{ teamId: 't-blue', outcome: 'held_elsewhere' }]);
    expect(w.audits).toEqual([]);
    expect(linkCalls).toEqual([]);
  });

  it('never links a classroom team slug', async () => {
    const w = world();
    w.addTeam('cs1-students');
    const row = w.row('t-reserved', 'cs1-students', 'cs1', 1);

    const summary = await runLinkGithubTeams(w.deps(true));

    expect(row.provider_id).toBeNull();
    expect(summary.rows).toEqual([{ teamId: 't-reserved', outcome: 'reserved' }]);
  });

  describe('two classrooms sharing one Github team', () => {
    const setup = () => {
      const w = world();
      const shared = w.addTeam('Blue Team', ['ada', 'grace', 'lin']);
      const older = w.row('t-old', 'blue-team', 'cs1', 1);
      const newer = w.row('t-new', 'blue-team', 'cs2', 5);
      w.members.set('t-old', [
        { userId: 'u-ada', login: 'ada' },
        { userId: 'u-lin', login: 'lin' },
      ]);
      // Lin is in both classes' teams; Grace only in the newer one.
      w.members.set('t-new', [
        { userId: 'u-grace', login: 'grace' },
        { userId: 'u-lin', login: 'lin' },
        { userId: 'u-nologin', login: null },
      ]);
      w.repos.set('t-new', [
        { id: 'gr-1', providerId: '9001' },
        { id: 'gr-2', providerId: '9002' },
      ]);
      w.github.repos.set('9001', {
        name: 'lab-1-blue-team',
        namespace: 'cs-org',
      });
      // 9002 was deleted on Github.
      return { w, shared, older, newer };
    };

    it('gives the oldest row the team and the newer one a class-specific team of its own', async () => {
      const { w, shared, older, newer } = setup();

      const summary = await runLinkGithubTeams(w.deps(true));

      const made = w.github.teams.get('blue-team-cs2')!;
      expect(older).toMatchObject({
        provider_id: String(shared.id),
        slug: 'blue-team',
      });
      expect(newer).toMatchObject({
        provider_id: String(made.id),
        slug: 'blue-team-cs2',
      });
      expect([...made.members]).toEqual(['grace', 'lin']);
      expect([...made.repos]).toEqual([['lab-1-blue-team', 'maintain']]);
      // Grace leaves the shared team; Lin stays, being in the older class's team.
      expect([...w.github.teams.get('blue-team')!.members].sort()).toEqual(['ada', 'lin']);
      expect(w.github.teams.has('blue-team')).toBe(true);
      expect(summary.rows).toEqual([
        { teamId: 't-old', outcome: 'linked' },
        { teamId: 't-new', outcome: 'split' },
      ]);
      expect(w.audits.map(a => a.data)).toEqual([
        expect.objectContaining({
          team_id: 't-old',
          linked: true,
          shared_with_rows: 1,
        }),
        {
          team_id: 't-new',
          provider_id: String(made.id),
          linked: true,
          split: true,
          provider_set: true,
          members_added: 2,
          members_without_login: 1,
          repos_granted: 1,
          repos_missing: 1,
          removed_from_shared: 1,
          remove_failed: 0,
        },
      ]);
      expect(w.audits.every(a => !JSON.stringify(a).includes('Blue Team'))).toBe(true);
    });

    it('deletes the team it made, and lists the row, when Github refuses a member', async () => {
      const { w, newer } = setup();
      const deps = w.deps(true);
      const provider = await deps.provider(ORG);
      const add = provider.addTeamMember.bind(provider);
      provider.addTeamMember = async (org, slug, login) => {
        if (login === 'lin') throw Object.assign(new Error('refused'), { status: 422 });
        return add(org, slug, login);
      };

      const summary = await runLinkGithubTeams(deps);

      expect(newer.provider_id).toBeNull();
      expect(w.github.teams.has('blue-team-cs2')).toBe(false);
      expect(w.github.calls).toContain('delete blue-team-cs2');
      expect(w.github.calls.some(call => call.startsWith('remove '))).toBe(false);
      expect(summary.rows).toContainEqual({
        teamId: 't-new',
        outcome: 'failed',
        status: 422,
      });
    });

    it('leaves the whole group when the oldest row cannot be linked', async () => {
      const { w, older, newer } = setup();
      const deps = w.deps(true);
      deps.write!.link = async () => 'lost';

      const summary = await runLinkGithubTeams(deps);

      expect(older.provider_id).toBeNull();
      expect(newer.provider_id).toBeNull();
      expect(w.github.calls).toEqual([]);
      expect(summary.rows).toEqual([
        { teamId: 't-old', outcome: 'lost' },
        { teamId: 't-new', outcome: 'group_skipped' },
      ]);
    });

    it('a second run changes nothing', async () => {
      const { w } = setup();
      await runLinkGithubTeams(w.deps(true));
      const calls = w.github.calls.length;
      const audits = w.audits.length;
      const rowsBefore = JSON.stringify(w.rows);

      const again = await runLinkGithubTeams(w.deps(true));

      expect(again.rows).toEqual([]);
      expect(w.github.calls.length).toBe(calls);
      expect(w.audits.length).toBe(audits);
      expect(JSON.stringify(w.rows)).toBe(rowsBefore);
    });

    it('a dry run writes nothing anywhere and says what it would do', async () => {
      const { w } = setup();
      const rowsBefore = JSON.stringify(w.rows);
      const teamsBefore = [...w.github.teams.keys()];

      const summary = await runLinkGithubTeams(w.deps(false));

      expect(summary.dryRun).toBe(true);
      expect(summary.rows).toEqual([
        { teamId: 't-old', outcome: 'would_link' },
        { teamId: 't-new', outcome: 'would_split' },
      ]);
      expect(JSON.stringify(w.rows)).toBe(rowsBefore);
      expect([...w.github.teams.keys()]).toEqual(teamsBefore);
      expect(w.github.calls).toEqual([]);
      expect(w.audits).toEqual([]);
      expect(formatLinkReport(summary)).toMatch(/^DRY RUN: 2 unlinked team row\(s\)/);
    });
  });

  it('lists a split whose removals from the shared team failed, as a failure', async () => {
    const w = world();
    w.addTeam('Blue Team', ['ada', 'grace', 'lin']);
    w.row('t-old', 'blue-team', 'cs1', 1);
    const newer = w.row('t-new', 'blue-team', 'cs2', 5);
    w.members.set('t-new', [
      { userId: 'u-grace', login: 'grace' },
      { userId: 'u-zoe', login: 'zoe' },
    ]);
    const deps = w.deps(true);
    const provider = await deps.provider(ORG);
    provider.removeTeamMember = async (_org, _slug, login) => {
      // Zoe was never on the shared team (404: nothing to remove); Grace's removal fails.
      throw Object.assign(new Error('nope'), { status: login === 'zoe' ? 404 : 500 });
    };

    const summary = await runLinkGithubTeams(deps);

    expect(newer.provider_id).not.toBeNull();
    expect(summary.rows).toContainEqual({ teamId: 't-new', outcome: 'split_removals_failed' });
    expect(hasLinkFailures(summary)).toBe(true);
    expect(w.audits.at(-1)?.data).toMatchObject({ removed_from_shared: 0, remove_failed: 1 });
    expect(formatLinkReport(summary)).toContain('t-new split_removals_failed');
  });

  it('lists an organization whose Github access fails and goes on with the rest', async () => {
    const w = world();
    w.addTeam('Blue Team');
    w.row('t-blue', 'blue-team', 'cs1', 1);
    const deps = w.deps(true);
    deps.provider = async () => {
      throw new Error('GitHub provider requires github_installation_id');
    };

    const summary = await runLinkGithubTeams(deps);

    expect(summary.orgsFailed).toEqual(['org-1']);
    expect(summary.rows).toEqual([{ teamId: 't-blue', outcome: 'failed' }]);
    expect(hasLinkFailures(summary)).toBe(true);
  });

  it('names the audit source', () => {
    expect(LINK_GITHUB_TEAMS_TOOL).toBe('script:link-github-teams');
  });
});
