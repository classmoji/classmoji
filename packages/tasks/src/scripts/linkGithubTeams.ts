/**
 * Store the Github team id of every Github team row that has none (rows made
 * before ids were stored). Classmoji finds a team's Github team only by the id
 * on its row, so until this runs those teams are changed in Classmoji only.
 * The rules (one Github team shared by two classrooms' rows is split: the
 * oldest row keeps it, each other row gets a new class-specific team) are in
 * `helpers/linkGithubTeams.ts`.
 *
 * DRY RUN by default. It writes nothing anywhere:
 *   - refuses to start without `CLASSMOJI_DRY_RUN_ACK=read-only`;
 *   - reads the database through its OWN one-session client on
 *     `DATABASE_URL_UNPOOLED` whose every session starts read-only, checked
 *     again before the report is printed;
 *   - `@classmoji/services` is loaded only after `DATABASE_URL` points at
 *     that same endpoint with the read-only startup parameter, and its client
 *     is checked read-only before anything runs;
 *   - Github: team and repository reads only; the writer is not built.
 *
 * `--apply` links: each row's id is stored by a write that applies only while
 * the row still has none, and each change writes a system audit row
 * (`data.tool` `script:link-github-teams`). Running it again changes nothing
 * already linked.
 *
 * The report prints counts and row ids with their outcome, never names.
 *
 * Usage (from the repo root, on the commit that is deployed):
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
import { GIT_IDENTITY } from '@classmoji/database/gitIdentity';
import { gitUsername } from '@classmoji/utils';

import {
  formatLinkReport,
  hasLinkFailures,
  LINK_GITHUB_TEAMS_TOOL,
  runLinkGithubTeams,
  type LinkDeps,
  type LinkOrg,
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

  const [{ ClassmojiService, getGitProvider, isReservedSlug }, { default: getPrisma }, audit] =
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

  type RealProvider = ReturnType<typeof getGitProvider>;
  const providers = new Map<string, RealProvider>();
  const providerFor = (org: LinkOrg): RealProvider => {
    let provider = providers.get(org.id);
    if (!provider) {
      provider = getGitProvider({
        provider: 'GITHUB',
        github_installation_id: org.github_installation_id,
        login: org.login,
      });
      providers.set(org.id, provider);
    }
    return provider;
  };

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
          created_at: true,
          provider: true,
          classroom: {
            select: {
              id: true,
              slug: true,
              git_organization: {
                select: {
                  id: true,
                  login: true,
                  provider_id: true,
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
            created_at: row.created_at,
            provider: row.provider,
            classroom: { id: row.classroom.id, slug: row.classroom.slug },
            org,
          },
        ];
      });
    },
    isReservedSlug,
    async provider(org) {
      return providerFor(org) as unknown as LinkProvider;
    },
    async rowHoldingId(providerId) {
      const row = await db.team.findFirst({
        where: { provider: 'GITHUB', provider_id: providerId },
        select: { id: true },
      });
      return row?.id ?? null;
    },
    async members(teamId) {
      const rows = await db.teamMembership.findMany({
        where: { team_id: teamId },
        select: { user_id: true, user: { select: GIT_IDENTITY } },
        orderBy: { created_at: 'asc' },
      });
      return rows.map(row => ({
        userId: row.user_id,
        login: gitUsername(row.user, 'GITHUB'),
      }));
    },
    async repos(teamId) {
      const rows = await db.gitRepo.findMany({
        where: { team_id: teamId },
        select: { id: true, provider_id: true },
      });
      return rows.map(row => ({ id: row.id, providerId: row.provider_id }));
    },
    write: apply
      ? {
          async createTeam({ org, classroomId, classroomSlug, name, teamId }) {
            const { team } = await ClassmojiService.teamAdmin.createGithubTeam({
              gitProvider: providerFor(org),
              orgLogin: org.login,
              classroomId,
              classroomSlug,
              name,
              forTeamId: teamId,
            });
            return team;
          },
          async link(teamId, { providerId, slug }): Promise<LinkWrite> {
            try {
              const { count } = await servicesDb.team.updateMany({
                where: { id: teamId, provider_id: null },
                data: {
                  provider: 'GITHUB',
                  provider_id: providerId,
                  ...(slug ? { slug } : {}),
                },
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
