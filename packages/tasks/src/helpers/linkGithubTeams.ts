/**
 * Link teams with no stored Github team id to their Github team: the rules of
 * `scripts/linkGithubTeams.ts`, with every read and write injected so they are
 * tested without Github or a database.
 *
 * A team row's Github team is found by the id on its row
 * (`teamAdmin.checkProviderTeam`); a row with none is changed in Classmoji
 * only. Rows made before ids were stored have none. Per Github organization,
 * each such row's team is looked up by its slug:
 *
 * - Not found on Github: listed (`not_found`), nothing written.
 * - Found, and its id already stored on another row: listed
 *   (`held_elsewhere`), nothing written.
 * - Found, and no other unlinked row of the organization has that slug: its
 *   id is stored (`provider` set to GITHUB when empty), by a write that
 *   applies only while the row still has no id.
 * - Several unlinked rows (two classrooms of one organization) on one slug,
 *   so one Github team: the oldest row gets its id. Each other row gets a NEW
 *   Github team of its own (`teamAdmin.createGithubTeam`: the class-specific
 *   name, as a create would), its members (by Github login) and its
 *   repositories (`TEAM_REPO_PERMISSION`), then its id and slug are stored by
 *   the same conditional write. Only then are its members removed from the
 *   shared team, except those who are also members of the oldest row's team.
 *   The shared team is never deleted. If the oldest row cannot be linked, the
 *   group is left as it is.
 *
 * A split that fails before its write (a member or repository refused, the
 * write lost to another run, the id taken) deletes the team it just made and
 * lists the row. A removal from the shared team that fails after the write
 * is listed (`split_removals_failed`) for the operator to finish by hand. A
 * run writes nothing for a row that already has an id, so a second run
 * changes nothing. Each committed change writes one system audit
 * row (TEAMS / UPDATE, `data.tool` `script:link-github-teams`, ids, booleans
 * and counts only). The report names rows by id and outcome only: provider
 * messages can carry team names, so none is printed.
 */
import { TEAM_REPO_PERMISSION } from './teamRepoAccess.ts';

export const LINK_GITHUB_TEAMS_TOOL = 'script:link-github-teams';

export interface LinkOrg {
  id: string;
  login: string;
  provider_id: string | null;
  github_installation_id: string | null;
}

export interface UnlinkedTeam {
  id: string;
  slug: string;
  created_at: Date;
  provider: string | null;
  classroom: { id: string; slug: string };
  org: LinkOrg;
}

export interface GithubTeam {
  id: number;
  slug: string;
  name: string;
}

/** The Github calls a run makes for one organization. */
export interface LinkProvider {
  getTeam(org: string, slug: string): Promise<GithubTeam>;
  addTeamMember(org: string, slug: string, login: string): Promise<unknown>;
  removeTeamMember(org: string, slug: string, login: string): Promise<unknown>;
  addTeamToRepo(org: string, repo: string, slug: string, permission: string): Promise<unknown>;
  getRepositoryById(id: string): Promise<{ name: string; namespace: string } | null>;
  deleteTeam(org: string, slug: string): Promise<unknown>;
}

export type LinkWrite = 'linked' | 'lost' | 'taken';

export interface LinkDeps {
  findUnlinkedTeams(): Promise<UnlinkedTeam[]>;
  /** A classroom's own `-students` / `-assistants` slug (teamAdmin's isReservedSlug). */
  isReservedSlug(slug: string): boolean;
  provider(org: LinkOrg): Promise<LinkProvider>;
  /** The id of the row (any classroom) that stores this Github team id, or null. */
  rowHoldingId(providerId: string): Promise<string | null>;
  /** A team's members: user id and Github login (null when none is stored). */
  members(teamId: string): Promise<Array<{ userId: string; login: string | null }>>;
  /** A team's repositories with their stored Github ids. */
  repos(teamId: string): Promise<Array<{ id: string; providerId: string }>>;
  /** Null on a dry run: nothing is written anywhere. */
  write: null | {
    /** Make a new Github team for a row (teamAdmin.createGithubTeam). */
    createTeam(input: {
      org: LinkOrg;
      classroomId: string;
      classroomSlug: string;
      name: string;
      teamId: string;
    }): Promise<GithubTeam>;
    /** Store the id (and slug) only while the row has none: 'lost' when it had one. */
    link(teamId: string, data: { providerId: string; slug?: string }): Promise<LinkWrite>;
    audit(row: {
      classroomId: string;
      teamId: string;
      data: Record<string, string | number | boolean>;
    }): Promise<void>;
  };
  log(line: string): void;
}

export type RowOutcome =
  | 'linked'
  | 'would_link'
  | 'split'
  | 'split_removals_failed'
  | 'would_split'
  | 'not_found'
  | 'held_elsewhere'
  | 'reserved'
  | 'group_skipped'
  | 'lost'
  | 'failed';

export interface LinkSummary {
  dryRun: boolean;
  orgsFailed: string[];
  rows: Array<{ teamId: string; outcome: RowOutcome; status?: number }>;
}

const statusOf = (error: unknown): number | undefined => {
  const status = (error as { status?: unknown } | null)?.status;
  return typeof status === 'number' ? status : undefined;
};

const byAge = (a: UnlinkedTeam, b: UnlinkedTeam) =>
  a.created_at.getTime() - b.created_at.getTime() || a.id.localeCompare(b.id);

export async function runLinkGithubTeams(deps: LinkDeps): Promise<LinkSummary> {
  const summary: LinkSummary = {
    dryRun: deps.write === null,
    orgsFailed: [],
    rows: [],
  };
  const note = (teamId: string, outcome: RowOutcome, status?: number) => {
    summary.rows.push(status === undefined ? { teamId, outcome } : { teamId, outcome, status });
    deps.log(`${teamId} ${outcome}${status === undefined ? '' : ` (${status})`}`);
  };

  const teams = await deps.findUnlinkedTeams();
  const byOrg = new Map<string, UnlinkedTeam[]>();
  for (const team of teams) {
    const list = byOrg.get(team.org.id) ?? [];
    list.push(team);
    byOrg.set(team.org.id, list);
  }

  for (const orgTeams of byOrg.values()) {
    const org = orgTeams[0].org;
    let provider: LinkProvider;
    try {
      provider = await deps.provider(org);
    } catch (error: unknown) {
      summary.orgsFailed.push(org.id);
      deps.log(`org ${org.id} failed${statusOf(error) ? ` (${statusOf(error)})` : ''}`);
      for (const team of orgTeams) note(team.id, 'failed', statusOf(error));
      continue;
    }

    const bySlug = new Map<string, UnlinkedTeam[]>();
    for (const team of orgTeams) {
      const list = bySlug.get(team.slug) ?? [];
      list.push(team);
      bySlug.set(team.slug, list);
    }

    for (const [slug, group] of bySlug) {
      group.sort(byAge);
      try {
        await linkGroup(deps, provider, org, slug, group, note);
      } catch (error: unknown) {
        for (const team of group) {
          if (!summary.rows.some(row => row.teamId === team.id)) {
            note(team.id, 'failed', statusOf(error));
          }
        }
      }
    }
  }
  return summary;
}

async function linkGroup(
  deps: LinkDeps,
  provider: LinkProvider,
  org: LinkOrg,
  slug: string,
  group: UnlinkedTeam[],
  note: (teamId: string, outcome: RowOutcome, status?: number) => void
): Promise<void> {
  const [oldest, ...others] = group;
  const skipOthers = () => others.forEach(team => note(team.id, 'group_skipped'));

  // A classroom's own `-students` / `-assistants` team is never a Team row's.
  if (deps.isReservedSlug(slug)) {
    group.forEach(team => note(team.id, 'reserved'));
    return;
  }

  let shared: GithubTeam;
  try {
    shared = await provider.getTeam(org.login, slug);
  } catch (error: unknown) {
    if (statusOf(error) !== 404) throw error;
    group.forEach(team => note(team.id, 'not_found'));
    return;
  }
  const sharedId = String(shared.id);
  if (await deps.rowHoldingId(sharedId)) {
    group.forEach(team => note(team.id, 'held_elsewhere'));
    return;
  }

  const split = others.length > 0;
  if (!deps.write) {
    note(oldest.id, 'would_link');
    others.forEach(team => note(team.id, 'would_split'));
    return;
  }

  const written = await deps.write.link(oldest.id, { providerId: sharedId });
  if (written !== 'linked') {
    note(oldest.id, written === 'lost' ? 'lost' : 'held_elsewhere');
    skipOthers();
    return;
  }
  await deps.write.audit({
    classroomId: oldest.classroom.id,
    teamId: oldest.id,
    data: {
      team_id: oldest.id,
      provider_id: sharedId,
      linked: true,
      provider_set: oldest.provider === null,
      shared_with_rows: others.length,
    },
  });
  note(oldest.id, 'linked');
  if (!split) return;

  const keep = new Set((await deps.members(oldest.id)).map(member => member.userId));
  for (const team of others) {
    try {
      await splitRow(deps, provider, org, shared, team, keep, note);
    } catch (error: unknown) {
      note(team.id, 'failed', statusOf(error));
    }
  }
}

async function splitRow(
  deps: LinkDeps,
  provider: LinkProvider,
  org: LinkOrg,
  shared: GithubTeam,
  team: UnlinkedTeam,
  keep: Set<string>,
  note: (teamId: string, outcome: RowOutcome, status?: number) => void
): Promise<void> {
  const write = deps.write!;
  const made = await write.createTeam({
    org,
    classroomId: team.classroom.id,
    classroomSlug: team.classroom.slug,
    name: shared.name,
    teamId: team.id,
  });
  const undo = async () => {
    try {
      await provider.deleteTeam(org.login, made.slug);
    } catch (error: unknown) {
      if (statusOf(error) !== 404) deps.log(`${team.id} cleanup failed (${statusOf(error)})`);
    }
  };

  const members = await deps.members(team.id);
  let reposGranted = 0;
  let reposMissing = 0;
  let membersWithoutLogin = 0;
  try {
    for (const member of members) {
      if (!member.login) {
        membersWithoutLogin += 1;
        continue;
      }
      await provider.addTeamMember(org.login, made.slug, member.login);
    }
    for (const repo of await deps.repos(team.id)) {
      const found = await provider.getRepositoryById(repo.providerId);
      // Deleted, or moved out of the organization: nothing to grant here.
      if (!found || found.namespace.toLowerCase() !== org.login.toLowerCase()) {
        reposMissing += 1;
        continue;
      }
      await provider.addTeamToRepo(org.login, found.name, made.slug, TEAM_REPO_PERMISSION);
      reposGranted += 1;
    }
  } catch (error: unknown) {
    await undo();
    throw error;
  }

  const written = await write.link(team.id, {
    providerId: String(made.id),
    slug: made.slug,
  });
  if (written !== 'linked') {
    await undo();
    note(team.id, written === 'lost' ? 'lost' : 'held_elsewhere');
    return;
  }

  // Committed: from here a failure leaves the row linked. A rerun skips a
  // linked row, so a removal that failed is reported for the operator to
  // finish by hand (`split_removals_failed`).
  let removedFromShared = 0;
  let removeFailed = 0;
  for (const member of members) {
    if (!member.login || keep.has(member.userId)) continue;
    try {
      await provider.removeTeamMember(org.login, shared.slug, member.login);
      removedFromShared += 1;
    } catch (error: unknown) {
      // Not a member of the shared team: nothing to remove.
      if (statusOf(error) === 404) continue;
      removeFailed += 1;
    }
  }
  await write.audit({
    classroomId: team.classroom.id,
    teamId: team.id,
    data: {
      team_id: team.id,
      provider_id: String(made.id),
      linked: true,
      split: true,
      provider_set: team.provider === null,
      members_added: members.length - membersWithoutLogin,
      members_without_login: membersWithoutLogin,
      repos_granted: reposGranted,
      repos_missing: reposMissing,
      removed_from_shared: removedFromShared,
      remove_failed: removeFailed,
    },
  });
  note(team.id, removeFailed > 0 ? 'split_removals_failed' : 'split');
}

/** Counts per outcome, then each row id with its outcome. */
export function formatLinkReport(summary: LinkSummary): string {
  const counts = new Map<RowOutcome, number>();
  for (const row of summary.rows) counts.set(row.outcome, (counts.get(row.outcome) ?? 0) + 1);
  const lines = [
    `${summary.dryRun ? 'DRY RUN' : 'APPLY'}: ${summary.rows.length} unlinked team row(s)`,
    ...[...counts].map(([outcome, count]) => `  ${outcome}: ${count}`),
  ];
  if (summary.orgsFailed.length > 0) {
    lines.push(`  organizations failed: ${summary.orgsFailed.join(', ')}`);
  }
  const listed = summary.rows.filter(
    row => row.outcome !== 'linked' && row.outcome !== 'would_link'
  );
  if (listed.length > 0) {
    lines.push('Rows:');
    for (const row of listed) {
      lines.push(`  ${row.teamId} ${row.outcome}${row.status ? ` (${row.status})` : ''}`);
    }
  }
  return lines.join('\n');
}

export function hasLinkFailures(summary: LinkSummary): boolean {
  return (
    summary.orgsFailed.length > 0 ||
    summary.rows.some(
      row =>
        row.outcome === 'failed' ||
        row.outcome === 'lost' ||
        row.outcome === 'split_removals_failed'
    )
  );
}
