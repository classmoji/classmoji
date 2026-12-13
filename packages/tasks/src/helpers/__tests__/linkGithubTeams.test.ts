/**
 * The Github team link script's rules, against a fake Github organization and
 * in-memory team rows: a unique row is linked, a missing team is listed, an id
 * another row holds is listed, rows of two classrooms on one slug are listed
 * as a clash with nothing written, a second run changes nothing, and a dry
 * run writes nothing anywhere.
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
  provider: string | null;
  provider_id: string | null;
  classroom: { id: string };
}

function world() {
  let nextId = 100;
  const github = { teams: new Map<string, GithubTeam>(), lookups: [] as string[] };
  const addTeam = (name: string) => {
    const team = { id: nextId++, name, slug: slugOf(name) };
    github.teams.set(team.slug, team);
    return team;
  };
  const rows: Row[] = [];
  const links: string[] = [];
  const audits: Array<{ classroomId: string; teamId: string; data: Record<string, unknown> }> = [];

  const deps = (apply: boolean): LinkDeps => ({
    async findUnlinkedTeams() {
      return rows
        .filter(row => row.provider_id === null)
        .map((row): UnlinkedTeam => ({
          id: row.id,
          slug: row.slug,
          provider: row.provider,
          classroom: row.classroom,
          org: ORG,
        }));
    },
    isReservedSlug: slug => slug.endsWith('-students') || slug.endsWith('-assistants'),
    async provider() {
      return {
        async getTeam(_org: string, slug: string) {
          github.lookups.push(slug);
          const team = github.teams.get(slug);
          if (!team) throw notFound();
          return team;
        },
      };
    },
    async rowHoldingId(providerId) {
      return rows.find(row => row.provider_id === providerId)?.id ?? null;
    },
    write: apply
      ? {
          async link(teamId, providerId) {
            links.push(teamId);
            if (rows.some(row => row.provider_id === providerId)) return 'taken';
            const row = rows.find(r => r.id === teamId && r.provider_id === null);
            if (!row) return 'lost';
            row.provider_id = providerId;
            row.provider = 'GITHUB';
            return 'linked';
          },
          async audit(row) {
            audits.push(row);
          },
        }
      : null,
    log: () => {},
  });

  const row = (id: string, slug: string, classroomId: string, extra: Partial<Row> = {}) => {
    const r: Row = {
      id,
      slug,
      provider: null,
      provider_id: null,
      classroom: { id: classroomId },
      ...extra,
    };
    rows.push(r);
    return r;
  };

  return { github, addTeam, rows, row, links, audits, deps };
}

describe('runLinkGithubTeams', () => {
  it('links a row whose slug names one Github team, setting its provider', async () => {
    const w = world();
    const team = w.addTeam('Blue Team');
    const blue = w.row('t-blue', 'blue-team', 'class-1');

    const summary = await runLinkGithubTeams(w.deps(true));

    expect(blue).toMatchObject({ provider: 'GITHUB', provider_id: String(team.id) });
    expect(summary.rows).toEqual([{ teamId: 't-blue', outcome: 'linked' }]);
    expect(w.audits).toEqual([
      {
        classroomId: 'class-1',
        teamId: 't-blue',
        data: {
          team_id: 't-blue',
          provider_id: String(team.id),
          linked: true,
          provider_set: true,
        },
      },
    ]);
  });

  it('lists a row whose Github team is not found, writing nothing', async () => {
    const w = world();
    const gone = w.row('t-gone', 'gone-team', 'class-1');

    const summary = await runLinkGithubTeams(w.deps(true));

    expect(gone.provider_id).toBeNull();
    expect(summary.rows).toEqual([{ teamId: 't-gone', outcome: 'not_found' }]);
    expect(w.links).toEqual([]);
    expect(w.audits).toEqual([]);
    expect(formatLinkReport(summary)).toContain('t-gone not_found');
  });

  it('lists a row whose Github team id another row already stores, writing nothing', async () => {
    const w = world();
    const team = w.addTeam('Blue Team');
    w.row('t-linked', 'blue-team', 'class-0', {
      provider: 'GITHUB',
      provider_id: String(team.id),
    });
    const blue = w.row('t-blue', 'blue-team', 'class-1');

    const summary = await runLinkGithubTeams(w.deps(true));

    expect(blue.provider_id).toBeNull();
    expect(summary.rows).toEqual([{ teamId: 't-blue', outcome: 'held_elsewhere' }]);
    expect(w.links).toEqual([]);
    expect(w.audits).toEqual([]);
  });

  it('never links a classroom team slug', async () => {
    const w = world();
    w.addTeam('class-1-students');
    const row = w.row('t-reserved', 'class-1-students', 'class-1');

    const summary = await runLinkGithubTeams(w.deps(true));

    expect(row.provider_id).toBeNull();
    expect(summary.rows).toEqual([{ teamId: 't-reserved', outcome: 'reserved' }]);
  });

  describe('rows of two classrooms on one slug (one shared Github team)', () => {
    const setup = () => {
      const w = world();
      w.addTeam('Blue Team');
      const green = w.addTeam('Green Team');
      const older = w.row('t-old', 'blue-team', 'class-1');
      const newer = w.row('t-new', 'blue-team', 'class-2');
      const third = w.row('t-third', 'blue-team', 'class-3');
      const unique = w.row('t-green', 'green-team', 'class-1');
      return { w, green, clash: [older, newer, third], unique };
    };

    it('lists every row of the clash with its classroom, and writes nothing for any of them', async () => {
      const { w, green, clash, unique } = setup();

      const summary = await runLinkGithubTeams(w.deps(true));

      for (const row of clash) expect(row).toMatchObject({ provider: null, provider_id: null });
      expect(summary.rows).toEqual([
        { teamId: 't-old', outcome: 'clash', classroomId: 'class-1' },
        { teamId: 't-new', outcome: 'clash', classroomId: 'class-2' },
        { teamId: 't-third', outcome: 'clash', classroomId: 'class-3' },
        { teamId: 't-green', outcome: 'linked' },
      ]);
      // Github is asked only about the unique row; only it is written and audited.
      expect(w.github.lookups).toEqual(['green-team']);
      expect(w.links).toEqual(['t-green']);
      expect(w.audits.map(a => a.teamId)).toEqual(['t-green']);
      expect(unique.provider_id).toBe(String(green.id));
      expect(hasLinkFailures(summary)).toBe(false);
      expect(formatLinkReport(summary)).toContain('t-new clash classroom class-2');
    });

    it('a second run changes nothing, and lists the clash again', async () => {
      const { w } = setup();
      await runLinkGithubTeams(w.deps(true));
      const rowsBefore = JSON.stringify(w.rows);
      const links = w.links.length;
      const audits = w.audits.length;

      const again = await runLinkGithubTeams(w.deps(true));

      expect(again.rows.map(row => row.outcome)).toEqual(['clash', 'clash', 'clash']);
      expect(w.links.length).toBe(links);
      expect(w.audits.length).toBe(audits);
      expect(JSON.stringify(w.rows)).toBe(rowsBefore);
    });

    it('a dry run writes nothing anywhere and says what it would do', async () => {
      const { w } = setup();
      const rowsBefore = JSON.stringify(w.rows);

      const summary = await runLinkGithubTeams(w.deps(false));

      expect(summary.dryRun).toBe(true);
      expect(summary.rows.map(row => [row.teamId, row.outcome])).toEqual([
        ['t-old', 'clash'],
        ['t-new', 'clash'],
        ['t-third', 'clash'],
        ['t-green', 'would_link'],
      ]);
      expect(JSON.stringify(w.rows)).toBe(rowsBefore);
      expect(w.links).toEqual([]);
      expect(w.audits).toEqual([]);
      expect(formatLinkReport(summary)).toMatch(/^DRY RUN: 4 unlinked team row\(s\)/);
    });
  });

  it('lists a row whose write was lost to another run, as a failure', async () => {
    const w = world();
    w.addTeam('Blue Team');
    w.row('t-blue', 'blue-team', 'class-1');
    const deps = w.deps(true);
    deps.write!.link = async () => 'lost';

    const summary = await runLinkGithubTeams(deps);

    expect(summary.rows).toEqual([{ teamId: 't-blue', outcome: 'lost' }]);
    expect(w.audits).toEqual([]);
    expect(hasLinkFailures(summary)).toBe(true);
  });

  it('lists every row of an organization whose Github access fails, and goes on', async () => {
    const w = world();
    w.addTeam('Blue Team');
    w.row('t-blue', 'blue-team', 'class-1');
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
