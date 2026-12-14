/**
 * Store the Github team id of every Github team row that has none (rows made
 * before ids were stored). Classmoji finds a team's Github team only by the id
 * on its row, so until this runs those teams are changed in Classmoji only.
 * Rows of two or more classrooms of one organization on the same slug (one
 * Github team they share) are listed as `clash` and left unlinked. The rules
 * are in `helpers/linkGithubTeams.ts`.
 *
 * DRY RUN by default. It writes nothing anywhere:
 *   - refuses to start without `CLASSMOJI_DRY_RUN_ACK=read-only`;
 *   - reads the database through its OWN one-session client on
 *     `DATABASE_URL_UNPOOLED` whose every session starts read-only, checked
 *     again before the report is printed;
 *   - `@classmoji/services` is loaded only after `DATABASE_URL` points at
 *     that same endpoint with the read-only startup parameter, and its client
 *     is checked read-only before anything runs;
 *   - Github: team reads only; the writer is not built.
 *
 * `--apply` links: each row's id is stored by a write that applies only while
 * the row still has none, and each change writes a system audit row
 * (`data.tool` `script:link-github-teams`). Running it again changes nothing
 * already linked.
 *
 * The report prints counts and row ids with their outcome (and a clash's
 * classroom id), never names.
 *
 * When: from a checkout of the code that finds Github teams by their stored
 * id, before that code deploys to the environment, so no team goes unlinked
 * while it serves; safe to run again after it deploys. It needs no migration.
 *
 * Usage (from the repo root):
 *   CLASSMOJI_DRY_RUN_ACK=read-only infisical run --env=sta -- \
 *     node --experimental-strip-types --no-warnings \
 *     packages/tasks/src/scripts/linkGithubTeams.ts
 *   infisical run --env=sta -- node --experimental-strip-types --no-warnings \
 *     packages/tasks/src/scripts/linkGithubTeams.ts --apply
 *
 * Env, dry run: DATABASE_URL_UNPOOLED, CLASSMOJI_DRY_RUN_ACK=read-only and the
 * GitHub App (GITHUB_APP_ID, GITHUB_PRIVATE_KEY_BASE64). Apply: DATABASE_URL
 * and the GitHub App.
 */

import type { PrismaClient } from '@classmoji/database/client';

import {
  formatLinkReport,
  hasLinkFailures,
  LINK_GITHUB_TEAMS_TOOL,
  runLinkGithubTeams,
  type LinkDeps,
  type LinkProvider,
  type LinkWrite,
  type UnlinkedTeam,
} from '../helpers/linkGithubTeams.ts';
import {
  assertReadOnly,
  assertStartedReadOnly,
  directEndpointUrl,
  openReadOnlySession,
  readOnlyStartupUrl,
  requireReadOnlyAck,
} from '../helpers/readOnlyPrisma.ts';

const TAG = '[link-github-teams]';

const isUniqueViolation = (error: unknown): boolean =>
  (error as { code?: unknown } | null)?.code === 'P2002';

function parseArgs(argv: string[]): { apply: boolean } {
  let apply = false;
  for (const arg of argv) {
    if (arg === '--apply') apply = true;
    else throw new Error(`unknown argument ${arg} (the only option is --apply)`);
  }
  return { apply };
}

async function main(): Promise<void> {
  const { apply } = parseArgs(process.argv.slice(2));

  let ownSession: PrismaClient | null = null;
  if (!apply) {
    requireReadOnlyAck(process.env);
    const { url, host } = directEndpointUrl(process.env.DATABASE_URL_UNPOOLED);
    // Before @classmoji/services or @classmoji/database is loaded (both read it).
    process.env.DATABASE_URL = readOnlyStartupUrl(url);
    ownSession = await openReadOnlySession(url);
    console.error(`${TAG} DRY RUN, connected read-only to ${host}`);
  } else if (!process.env.DATABASE_URL) {
    throw new Error('DATABASE_URL is required for --apply');
  }

  const [{ getGitProvider, holdsGithubTeamId, isReservedSlug }, { default: getPrisma }, audit] =
    await Promise.all([
      import('@classmoji/services'),
      import('@classmoji/database'),
      import('@classmoji/services/audit'),
    ]);
  const servicesDb = getPrisma();
  if (!apply) {
    await assertStartedReadOnly(servicesDb);
    await assertReadOnly(servicesDb);
  }
  const db = (ownSession ?? servicesDb) as PrismaClient;

  const deps: LinkDeps = {
    async findUnlinkedTeams() {
      const rows = await db.team.findMany({
        where: {
          provider_id: null,
          OR: [{ provider: null }, { provider: 'GITHUB' }],
          classroom: { git_organization: { provider: 'GITHUB' } },
        },
        select: {
          id: true,
          slug: true,
          provider: true,
          classroom: {
            select: {
              id: true,
              git_organization: {
                select: {
                  id: true,
                  login: true,
                  github_installation_id: true,
                },
              },
            },
          },
        },
        orderBy: [{ created_at: 'asc' }, { id: 'asc' }],
      });
      return rows.flatMap((row): UnlinkedTeam[] => {
        const org = row.classroom.git_organization;
        if (!org) return [];
        return [
          {
            id: row.id,
            slug: row.slug,
            provider: row.provider,
            classroom: { id: row.classroom.id },
            org,
          },
        ];
      });
    },
    isReservedSlug,
    async provider(org) {
      return getGitProvider({
        provider: 'GITHUB',
        github_installation_id: org.github_installation_id,
        login: org.login,
      }) as LinkProvider;
    },
    async rowHoldingId(providerId) {
      const row = await db.team.findFirst({
        where: holdsGithubTeamId(providerId),
        select: { id: true },
      });
      return row?.id ?? null;
    },
    write: apply
      ? {
          async link(teamId, providerId): Promise<LinkWrite> {
            try {
              const { count } = await servicesDb.team.updateMany({
                where: { id: teamId, provider_id: null },
                data: { provider: 'GITHUB', provider_id: providerId },
              });
              return count === 1 ? 'linked' : 'lost';
            } catch (error: unknown) {
              if (isUniqueViolation(error)) return 'taken';
              throw error;
            }
          },
          async audit({ classroomId, teamId, data }) {
            await audit.recordSystem({
              classroomId,
              action: 'UPDATE',
              resourceType: 'TEAMS',
              resourceId: teamId,
              source: LINK_GITHUB_TEAMS_TOOL,
              data,
            });
          },
        }
      : null,
    log: line => console.error(`${TAG} ${line}`),
  };

  try {
    const summary = await runLinkGithubTeams(deps);
    if (ownSession) await assertReadOnly(ownSession);
    process.stdout.write(`${formatLinkReport(summary)}\n`);
    if (hasLinkFailures(summary)) {
      console.error(`${TAG} some rows or organizations FAILED (listed above)`);
      process.exitCode = 1;
    }
  } finally {
    await ownSession?.$disconnect();
    await servicesDb.$disconnect().catch(() => {});
  }
}

main().catch(error => {
  // Only the message: a provider error's body may carry team names.
  console.error(`${TAG} ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
});
