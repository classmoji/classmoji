/**
 * Link teams with no stored Github team id to their Github team: the rules of
 * `scripts/linkGithubTeams.ts`, with every read and write injected so they are
 * tested without Github or a database.
 *
 * A team row's Github team is found by the id on its row
 * (`teamAdmin.checkProviderTeam`); a row with none is changed in Classmoji
 * only. Rows made before ids were stored have none. Per Github organization:
 *
 * - Two or more unlinked rows on one slug (classrooms sharing the
 *   organization, so one Github team): every one is listed (`clash`, with its
 *   classroom id) and left unlinked. Nothing is asked of Github or written.
 * - Otherwise the row's team is looked up by its slug:
 *   - not found on Github: listed (`not_found`), nothing written;
 *   - found, and its id already stored on another row (with `provider`
 *     GITHUB or none): listed (`held_elsewhere`), nothing written;
 *   - found: its id is stored (`provider` set to GITHUB when empty), by a
 *     write that applies only while the row still has no id.
 *
 * A run writes nothing for a row that already has an id, so a second run
 * changes nothing. Each committed link writes one system audit row (TEAMS /
 * UPDATE, `data.tool` `script:link-github-teams`, ids and booleans only). The
 * report names rows by id (and a clash's classroom by id) and outcome only:
 * provider messages can carry team names, so none is printed.
 */

export const LINK_GITHUB_TEAMS_TOOL = 'script:link-github-teams';

export interface LinkOrg {
  id: string;
  login: string;
  github_installation_id: string | null;
}

export interface UnlinkedTeam {
  id: string;
  slug: string;
  provider: string | null;
  classroom: { id: string };
  org: LinkOrg;
}

export interface GithubTeam {
  id: number;
  slug: string;
}

/** The Github call a run makes for one organization. */
export interface LinkProvider {
  getTeam(org: string, slug: string): Promise<GithubTeam>;
}

export type LinkWrite = 'linked' | 'lost' | 'taken';

export interface LinkDeps {
  findUnlinkedTeams(): Promise<UnlinkedTeam[]>;
  /** A classroom's own `-students` / `-assistants` slug (teamAdmin's isReservedSlug). */
  isReservedSlug(slug: string): boolean;
  provider(org: LinkOrg): Promise<LinkProvider>;
  /**
   * The id of the row (any classroom) that stores this Github team id, with
   * `provider` GITHUB or none, or null: one Github team is never two rows'.
   */
  rowHoldingId(providerId: string): Promise<string | null>;
  /** Null on a dry run: nothing is written anywhere. */
  write: null | {
    /** Store the id only while the row has none: 'lost' when it had one, 'taken' on P2002. */
    link(teamId: string, providerId: string): Promise<LinkWrite>;
    audit(row: {
      classroomId: string;
      teamId: string;
      data: Record<string, string | boolean>;
    }): Promise<void>;
  };
  log(line: string): void;
}

export type RowOutcome =
  | 'linked'
  | 'would_link'
  | 'clash'
  | 'not_found'
  | 'held_elsewhere'
  | 'reserved'
  | 'lost'
  | 'failed';

export interface LinkRow {
  teamId: string;
  outcome: RowOutcome;
  /** On a clash: the row's classroom. */
  classroomId?: string;
  status?: number;
}

export interface LinkSummary {
  dryRun: boolean;
  orgsFailed: string[];
  rows: LinkRow[];
}

const statusOf = (error: unknown): number | undefined => {
  const status = (error as { status?: unknown } | null)?.status;
  return typeof status === 'number' ? status : undefined;
};

const rowText = (row: LinkRow) =>
  `${row.teamId} ${row.outcome}` +
  (row.classroomId ? ` classroom ${row.classroomId}` : '') +
  (row.status === undefined ? '' : ` (${row.status})`);

export async function runLinkGithubTeams(deps: LinkDeps): Promise<LinkSummary> {
  const summary: LinkSummary = { dryRun: deps.write === null, orgsFailed: [], rows: [] };
  const note = (row: LinkRow) => {
    summary.rows.push(row);
    deps.log(rowText(row));
  };

  const byOrg = new Map<string, UnlinkedTeam[]>();
  for (const team of await deps.findUnlinkedTeams()) {
    const list = byOrg.get(team.org.id) ?? [];
    list.push(team);
    byOrg.set(team.org.id, list);
  }

  for (const orgTeams of byOrg.values()) {
    const bySlug = new Map<string, UnlinkedTeam[]>();
    for (const team of orgTeams) {
      const list = bySlug.get(team.slug) ?? [];
      list.push(team);
      bySlug.set(team.slug, list);
    }

    // Clashes first: they need nothing from Github, so they are listed even
    // when the organization's Github access fails.
    const single: UnlinkedTeam[] = [];
    for (const group of bySlug.values()) {
      if (group.length > 1) {
        for (const team of group) {
          note({ teamId: team.id, outcome: 'clash', classroomId: team.classroom.id });
        }
      } else {
        single.push(group[0]);
      }
    }
    if (single.length === 0) continue;

    const org = orgTeams[0].org;
    let provider: LinkProvider;
    try {
      provider = await deps.provider(org);
    } catch (error: unknown) {
      summary.orgsFailed.push(org.id);
      deps.log(`org ${org.id} failed${statusOf(error) ? ` (${statusOf(error)})` : ''}`);
      for (const team of single)
        note({ teamId: team.id, outcome: 'failed', status: statusOf(error) });
      continue;
    }

    for (const team of single) {
      try {
        note(await linkRow(deps, provider, org, team));
      } catch (error: unknown) {
        note({ teamId: team.id, outcome: 'failed', status: statusOf(error) });
      }
    }
  }
  return summary;
}

async function linkRow(
  deps: LinkDeps,
  provider: LinkProvider,
  org: LinkOrg,
  team: UnlinkedTeam
): Promise<LinkRow> {
  // A classroom's own `-students` / `-assistants` team is never a Team row's.
  if (deps.isReservedSlug(team.slug)) return { teamId: team.id, outcome: 'reserved' };

  let found: GithubTeam;
  try {
    found = await provider.getTeam(org.login, team.slug);
  } catch (error: unknown) {
    if (statusOf(error) !== 404) throw error;
    return { teamId: team.id, outcome: 'not_found' };
  }
  const providerId = String(found.id);
  if (await deps.rowHoldingId(providerId)) return { teamId: team.id, outcome: 'held_elsewhere' };
  if (!deps.write) return { teamId: team.id, outcome: 'would_link' };

  const written = await deps.write.link(team.id, providerId);
  if (written === 'lost') return { teamId: team.id, outcome: 'lost' };
  if (written === 'taken') return { teamId: team.id, outcome: 'held_elsewhere' };
  await deps.write.audit({
    classroomId: team.classroom.id,
    teamId: team.id,
    data: {
      team_id: team.id,
      provider_id: providerId,
      linked: true,
      provider_set: team.provider === null,
    },
  });
  return { teamId: team.id, outcome: 'linked' };
}

/** Counts per outcome, then each row that was not linked, by id. */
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
    for (const row of listed) lines.push(`  ${rowText(row)}`);
  }
  return lines.join('\n');
}

export function hasLinkFailures(summary: LinkSummary): boolean {
  return (
    summary.orgsFailed.length > 0 ||
    summary.rows.some(row => row.outcome === 'failed' || row.outcome === 'lost')
  );
}
