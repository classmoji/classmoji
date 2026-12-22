/**
 * The OAuth 2.1 server on a real Postgres:
 *   - packages/database/migrations/20261107180000_oauth2_provider_tables over
 *     the legacy (better-auth 1.4 `mcp` plugin) rows it copies, and
 *     20261208120000_drop_oauth14_tables, which then drops the legacy tables;
 *   - then the REAL exported `auth` (../server.ts) on that database, over
 *     `auth.handler`: the authorization code and refresh grants end to end,
 *     the tokens they issue, the copied refresh tokens and client secrets, and
 *     the app connections a password change or a ban ends. Only the service
 *     layer is stood in;
 *   - on the same database: the sign-ins that resume an app connection
 *     (email, email verification, Github and gitlab.com state, a
 *     self-managed Gitlab's round trip, with its setup and link states), and a
 *     sign-up for an address that already has an account
 *     (resetUnverifiedPasswordAccount). They live here because a second
 *     real-database file would reset the same schema while this one runs.
 *
 * Needs a throwaway database: set OAUTH_IT_DATABASE_URL to a Postgres URL on
 * localhost whose database name ends in `_it`. The test empties its `public`
 * schema. Skipped when the variable is unset, so the ordinary test run needs
 * no database.
 *
 *   OAUTH_IT_DATABASE_URL=postgresql://…@localhost:5433/classmoji_b2_it npm test
 *
 * from packages/auth, or `npm run test` from the root (turbo's `test` task
 * passes the variable on).
 *
 * Setup, in order:
 *   1. every migration before the copy migration, then the legacy fixture
 *      below;
 *   2. the copy migration with a failing statement added before its COMMIT:
 *      the deploy must fail and leave none of its tables behind;
 *   3. `prisma migrate resolve --rolled-back` (the runbook step), then the
 *      real copy migration through `prisma migrate deploy`, with the
 *      database's time zone set to Asia/Tokyo meanwhile; then what the cases
 *      need of the legacy tables, read with raw SQL;
 *   4. every later migration, the drop migration among them. The cases that
 *      read the copied rows run after it.
 */

import { execFileSync } from 'node:child_process';
import { createHash, generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { cpSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import type { LookupAddress } from 'node:dns';
import { createServer as createHttpServer, type Server as HttpServer } from 'node:http';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Prisma, PrismaClient } from '@classmoji/database/client';
import { createPgPrismaClient } from '@classmoji/database/pg-client';
import { serializeSignedCookie } from 'better-call';
import { withConfigArgs } from './helpers/prismaCliArgs.ts';

const DATABASE_URL = process.env.OAUTH_IT_DATABASE_URL;
// The auth instance (imported once the migration has run) uses this database.
if (DATABASE_URL) process.env.DATABASE_URL = DATABASE_URL;
process.env.WEBAPP_URL = 'http://localhost:3000';
process.env.BETTER_AUTH_SECRET = 'test-secret-that-is-at-least-32-chars!!';
// Github and gitlab.com sign-in are registered from these (read at import).
process.env.GITHUB_CLIENT_ID = 'it-github-client';
process.env.GITHUB_CLIENT_SECRET = 'it-github-secret';
process.env.GITLAB_CLIENT_ID = 'it-gitlab-client';
process.env.GITLAB_CLIENT_SECRET = 'it-gitlab-secret';

const services = vi.hoisted(() => ({
  /** Every code the auth server mailed, newest last. */
  sentCodes: [] as { email: string; otp: string; type: string }[],
  /** A self-managed Gitlab's answers, by URL (gitlabFetch). */
  gitlab: new Map<string, unknown>(),
}));

// `@classmoji/auth/server` imports these services from their own subpaths:
// each is the same member of the ClassmojiService fake below.
const { fromServicesFake } = await vi.hoisted(() => import('./support/servicesFake.ts'));
vi.mock('@classmoji/services/audit', () => fromServicesFake('audit'));
vi.mock('@classmoji/services/auth-email', () => fromServicesFake('authEmail'));
vi.mock('@classmoji/services/classroom', () => fromServicesFake('classroom'));
vi.mock('@classmoji/services/classroom-membership', () => fromServicesFake('classroomMembership'));
vi.mock('@classmoji/services/github-user-token', () => fromServicesFake('githubUserToken'));
vi.mock('@classmoji/services/subscription', () => fromServicesFake('subscription'));
vi.mock('@classmoji/services/gitlab-instance', () => fromServicesFake('gitlabInstance'));
vi.mock('@classmoji/services', () => ({
  ClassmojiService: {
    user: { findById: vi.fn(), findByLogin: vi.fn() },
    classroom: { findBySlug: vi.fn(), getClassroomForUI: (c: unknown) => c },
    classroomMembership: { findByClassroomAndUser: vi.fn() },
    githubUserToken: { getGitHubTokenForUser: vi.fn(async () => null) },
    subscription: { getProStateForClassroomId: vi.fn() },
    authEmail: {
      sendAuthOtp: vi.fn(async (email: string, otp: string, type: string) => {
        services.sentCodes.push({ email, otp, type });
      }),
    },
    gitlabInstance: {
      oauthClient: vi.fn(async (instanceId: string) => ({
        instanceId,
        host: 'https://gitlab.example.edu',
        clientId: 'gl-client',
        clientSecret: 'gl-secret',
      })),
      probe: vi.fn(async (host: string) => `https://${host}`),
      findByHost: vi.fn(async () => null),
      encryptSecret: vi.fn((secret: string) => `sealed:${secret}`),
      decryptSecret: vi.fn((sealed: string) => sealed.replace(/^sealed:/, '')),
      create: vi.fn(async () => ({})),
      notifyAdminsOfRequest: vi.fn(async () => {}),
      gitlabFetch: vi.fn(async (url: string) => {
        const answer = services.gitlab.get(url);
        return answer === undefined
          ? new Response('not found', { status: 404 })
          : Response.json(answer);
      }),
    },
  },
}));
/**
 * The CIMD plugin's transport (`@better-auth/cimd/node`, what ../server.ts
 * passes it), wrapped: every call is counted, and a test may serve the
 * document itself (`serve`); otherwise the real transport runs.
 */
const cimdTransport = vi.hoisted(() => ({
  calls: [] as string[],
  serve: null as null | ((url: URL, init?: RequestInit) => Promise<Response>),
}));
vi.mock('@better-auth/cimd/node', async importOriginal => {
  const real = await importOriginal<typeof import('@better-auth/cimd/node')>();
  return {
    ...real,
    fetchClientMetadataResource: (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      cimdTransport.calls.push(url.href);
      return cimdTransport.serve
        ? cimdTransport.serve(url, init)
        : real.fetchClientMetadataResource(input, init);
    },
  };
});

const MIGRATION = '20261107180000_oauth2_provider_tables';
const DROP_MIGRATION = '20261208120000_drop_oauth14_tables';
const LEGACY_TABLES = ['oauth_access_tokens', 'oauth_applications', 'oauth_consents'];
const DATABASE_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '../../../database');
const PRISMA_CLI = createRequire(import.meta.url).resolve('prisma/build/index.js');

/** SHA-256, base64url without padding: oauth-provider's `defaultHasher`
 * (@better-auth/oauth-provider 1.7.18 dist/utils-*.mjs, `defaultHasher`), used
 * for stored client secrets and refresh tokens. */
const hashed = (value: string) => createHash('sha256').update(value, 'utf8').digest('base64url');

const SERVER_SCOPES = ['openid', 'profile', 'email', 'offline_access', 'read', 'write'];

const LEGACY_FIXTURE = [
  `INSERT INTO "users" ("id", "email", "name") VALUES
    ('u-1', 'u1@example.org', 'User One'),
    ('u-2', 'u2@example.org', 'User Two'),
    ('u-3', 'u3@example.org', 'User Three')`,
  `INSERT INTO "oauth_applications" ("id", "name", "icon", "metadata", "client_id", "client_secret", "redirect_urls", "type", "disabled", "user_id", "created_at", "updated_at") VALUES
    ('app-pub', 'Claude Code', NULL, NULL, 'pubclient', '', 'http://localhost:33418/callback,http://127.0.0.1:33418/callback', 'public', false, NULL, '2026-08-01T00:00:00Z', '2026-08-01T00:00:00Z'),
    ('app-web', 'claude.ai', 'https://claude.ai/icon.png', '{"x":1}', 'webclient', 'websecret-plaintext-abc', 'https://claude.ai/api/mcp/auth_callback', 'web', NULL, 'u-2', '2026-08-02T00:00:00Z', '2026-08-02T00:00:00Z'),
    ('app-web-nosecret', 'No secret', NULL, 'not json', 'webnosecret', '', 'https://example.org/cb', 'web', false, NULL, '2026-08-03T00:00:00Z', '2026-08-03T00:00:00Z'),
    ('app-cursor', 'Cursor', NULL, NULL, 'cursorclient', '', 'cursor://anysphere.cursor-retrieval/oauth/callback', 'public', false, NULL, '2026-08-04T00:00:00Z', '2026-08-04T00:00:00Z'),
    ('app-off', 'Turned off', NULL, NULL, 'offclient', 'offsecret', 'https://off.example.org/cb', 'web', true, NULL, '2026-08-05T00:00:00Z', '2026-08-05T00:00:00Z'),
    ('app-askmoji', 'Ask Moji', NULL, NULL, 'classmoji-ask-moji', '', '', 'confidential', false, NULL, '2026-08-06T00:00:00Z', '2026-08-06T00:00:00Z')`,
  `INSERT INTO "oauth_consents" ("id", "client_id", "user_id", "scopes", "consent_given", "created_at", "updated_at") VALUES
    ('consent-old', 'pubclient', 'u-1', 'openid read', true, '2026-08-10T00:00:00Z', '2026-08-10T00:00:00Z'),
    ('consent-new', 'pubclient', 'u-1', 'openid read write offline_access', true, '2026-09-10T00:00:00Z', '2026-09-10T00:00:00Z'),
    ('consent-denied', 'cursorclient', 'u-1', 'read', false, '2026-09-11T00:00:00Z', '2026-09-11T00:00:00Z'),
    ('consent-off', 'offclient', 'u-3', 'read', true, '2026-09-12T00:00:00Z', '2026-09-12T00:00:00Z'),
    ('consent-askmoji', 'classmoji-ask-moji', 'u-3', 'read', true, '2026-09-13T00:00:00Z', '2026-09-13T00:00:00Z')`,
  `INSERT INTO "oauth_access_tokens" ("id", "access_token", "refresh_token", "access_token_expires_at", "refresh_token_expires_at", "client_id", "user_id", "scopes", "created_at", "updated_at") VALUES
    ('tok-pub-live', 'acc-pub-live', 'ref-pub-live', now() - interval '2 hours', now() + interval '5 days', 'pubclient', 'u-1', 'openid read write offline_access', '2026-11-01T00:00:00Z', '2026-11-01T00:00:00Z'),
    ('tok-pub-live2', 'acc-pub-live2', 'ref-pub-live2', now() + interval '20 minutes', now() + interval '6 days', 'pubclient', 'u-1', 'read write', '2026-11-02T00:00:00Z', '2026-11-02T00:00:00Z'),
    ('tok-pub-dead', 'acc-pub-dead', 'ref-pub-dead', now() - interval '9 days', now() - interval '1 day', 'pubclient', 'u-1', 'read write', '2026-10-01T00:00:00Z', '2026-10-01T00:00:00Z'),
    ('tok-web-live', 'acc-web-live', 'ref-web-live', now() - interval '1 hour', now() + interval '3 days', 'webclient', 'u-2', 'read write', '2026-11-03T00:00:00Z', '2026-11-03T00:00:00Z'),
    ('tok-web-nouser', 'acc-web-nouser', 'ref-web-nouser', now() - interval '1 hour', now() + interval '3 days', 'webclient', NULL, 'read', '2026-11-03T00:00:00Z', '2026-11-03T00:00:00Z'),
    ('tok-cursor-live', 'acc-cursor-live', 'ref-cursor-live', now() - interval '1 hour', now() + interval '2 days', 'cursorclient', 'u-1', 'read', '2026-11-04T00:00:00Z', '2026-11-04T00:00:00Z'),
    ('tok-off-live', 'acc-off-live', 'ref-off', now() - interval '1 hour', now() + interval '2 days', 'offclient', 'u-3', 'read', '2026-11-04T00:00:00Z', '2026-11-04T00:00:00Z'),
    ('tok-askmoji', 'askmoji_aaa', 'askmoji-norefresh_aaa', now() + interval '30 minutes', now() - interval '1 second', 'classmoji-ask-moji', 'u-3', 'read', '2026-11-05T00:00:00Z', '2026-11-05T00:00:00Z'),
    ('tok-askmoji-live', 'askmoji_bbb', 'askmoji-live-refresh', now() + interval '30 minutes', now() + interval '5 days', 'classmoji-ask-moji', 'u-3', 'read', '2026-11-05T00:00:00Z', '2026-11-05T00:00:00Z')`,
];

/** A throwaway database only: localhost, and a name ending in `_it`. */
function assertThrowawayDatabase(url: string): void {
  const parsed = new URL(url);
  const name = parsed.pathname.replace(/^\//, '');
  if (!['localhost', '127.0.0.1'].includes(parsed.hostname) || !name.endsWith('_it')) {
    throw new Error(
      `OAUTH_IT_DATABASE_URL must name a local database ending in _it (got ${parsed.hostname}/${name})`
    );
  }
}

/**
 * A copy of packages/database (schema + migrations) to deploy from: the
 * migrations before the copy migration (`before`), through it (`copy`), or
 * all of them.
 */
function migrationsCopy(dir: string, { through }: { through: 'before' | 'copy' | 'all' }): string {
  const target = join(dir, through);
  cpSync(join(DATABASE_DIR, 'schema.prisma'), join(target, 'schema.prisma'));
  cpSync(
    join(DATABASE_DIR, 'migrations', 'migration_lock.toml'),
    join(target, 'migrations', 'migration_lock.toml')
  );
  for (const entry of readdirSync(join(DATABASE_DIR, 'migrations'), { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    if (through === 'before' && entry.name >= MIGRATION) continue;
    if (through === 'copy' && entry.name > MIGRATION) continue;
    cpSync(join(DATABASE_DIR, 'migrations', entry.name), join(target, 'migrations', entry.name), {
      recursive: true,
    });
  }
  return join(target, 'schema.prisma');
}

/** Runs the Prisma CLI against the test database; returns its output, or throws with it. */
function prisma(args: string[]): string {
  try {
    return execFileSync(process.execPath, [PRISMA_CLI, ...withConfigArgs(args)], {
      env: { ...process.env, DATABASE_URL },
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (error) {
    const e = error as { stdout?: string; stderr?: string; message: string };
    throw new Error(`${e.message}\n${e.stdout ?? ''}\n${e.stderr ?? ''}`);
  }
}

/** The public tables among `names` that exist, sorted. */
async function existingTables(db: PrismaClient, names: string[]): Promise<string[]> {
  const rows = await db.$queryRawUnsafe<{ name: string }[]>(
    `SELECT table_name AS name FROM information_schema.tables
     WHERE table_schema = 'public' AND table_name = ANY($1::text[])
     ORDER BY table_name`,
    names
  );
  return rows.map(r => r.name);
}

describe.skipIf(!DATABASE_URL)('the oauth2 migration (real Postgres)', () => {
  let db: PrismaClient;
  let work: string;
  let failedDeploy: string;
  let afterFailedDeploy: { tables: number; legacyApplications: number; recorded: unknown[] };
  /** The legacy tables once the copy migration has run, before the drop. */
  let legacy: {
    applications: number;
    consents: number;
    access_tokens: number;
    web_secret: string | null;
  };
  let legacyPubToken: { refresh_token_expires_at: Date; created_at: Date };

  beforeAll(async () => {
    assertThrowawayDatabase(DATABASE_URL!);
    db = createPgPrismaClient(DATABASE_URL!);
    await db.$executeRawUnsafe('DROP SCHEMA IF EXISTS public CASCADE');
    await db.$executeRawUnsafe('CREATE SCHEMA public');

    work = mkdtempSync(join(tmpdir(), 'oauth2-it-'));
    prisma(['migrate', 'deploy', '--schema', migrationsCopy(work, { through: 'before' })]);
    for (const statement of LEGACY_FIXTURE) await db.$executeRawUnsafe(statement);

    // A failing statement just before COMMIT: nothing may be left behind.
    const failing = migrationsCopy(join(work, 'failing'), { through: 'copy' });
    const failingFile = join(dirname(failing), 'migrations', MIGRATION, 'migration.sql');
    const sql = readFileSync(failingFile, 'utf8');
    expect(sql).toMatch(/\nCOMMIT;\n/);
    writeFileSync(failingFile, sql.replace(/\nCOMMIT;\n/, '\nSELECT 1/0;\nCOMMIT;\n'));
    try {
      prisma(['migrate', 'deploy', '--schema', failing]);
      failedDeploy = 'succeeded';
    } catch (error) {
      failedDeploy = (error as Error).message;
    }
    const [{ count: tables }] = await db.$queryRawUnsafe<{ count: number }[]>(
      `SELECT count(*)::int AS count FROM information_schema.tables
       WHERE table_schema = 'public'
         AND (table_name LIKE 'oauth2\\_%' OR table_name IN ('jwks', 'mcp_internal_tokens'))`
    );
    const [{ count: legacyApplications }] = await db.$queryRawUnsafe<{ count: number }[]>(
      'SELECT count(*)::int AS count FROM "oauth_applications"'
    );
    const recorded = await db.$queryRawUnsafe<unknown[]>(
      `SELECT finished_at IS NULL AS unfinished, rolled_back_at IS NULL AS not_rolled_back
       FROM "_prisma_migrations" WHERE migration_name = '${MIGRATION}'`
    );
    afterFailedDeploy = { tables, legacyApplications, recorded };

    // The runbook: mark the failed attempt rolled back, then deploy again.
    // On a database whose time zone is east of UTC: the migration writes
    // its timestamps in UTC whatever the server's setting.
    const real = migrationsCopy(join(work, 'real'), { through: 'copy' });
    prisma(['migrate', 'resolve', '--rolled-back', MIGRATION, '--schema', real]);
    const database = new URL(DATABASE_URL!).pathname.slice(1);
    await db.$executeRawUnsafe(`ALTER DATABASE "${database}" SET timezone TO 'Asia/Tokyo'`);
    try {
      prisma(['migrate', 'deploy', '--schema', real]);
    } finally {
      await db.$executeRawUnsafe(`ALTER DATABASE "${database}" RESET timezone`);
    }

    // What the cases read of the legacy tables, before a later migration
    // drops them (raw SQL: schema.prisma no longer describes them).
    [legacy] = await db.$queryRawUnsafe<(typeof legacy)[]>(
      `SELECT (SELECT count(*)::int FROM "oauth_applications") AS applications,
              (SELECT count(*)::int FROM "oauth_consents") AS consents,
              (SELECT count(*)::int FROM "oauth_access_tokens") AS access_tokens,
              (SELECT "client_secret" FROM "oauth_applications"
               WHERE "client_id" = 'webclient') AS web_secret`
    );
    [legacyPubToken] = await db.$queryRawUnsafe<(typeof legacyPubToken)[]>(
      `SELECT "refresh_token_expires_at", "created_at" FROM "oauth_access_tokens"
       WHERE "id" = 'tok-pub-live'`
    );

    // Every later migration, the drop of the legacy tables among them.
    const later = migrationsCopy(join(work, 'later'), { through: 'all' });
    prisma(['migrate', 'deploy', '--schema', later]);
  }, 300_000);

  afterAll(async () => {
    await db?.$disconnect();
    if (work) rmSync(work, { recursive: true, force: true });
  });

  it('fails as a whole: a failing last statement leaves none of its tables', () => {
    expect(failedDeploy).not.toBe('succeeded');
    expect(afterFailedDeploy.tables).toBe(0);
    expect(afterFailedDeploy.legacyApplications).toBe(6);
    // Recorded as failed, so the next deploy stops until it is resolved.
    expect(afterFailedDeploy.recorded).toEqual([{ unfinished: true, not_rolled_back: true }]);
  });

  it('leaves the legacy tables as they were', () => {
    expect(legacy).toEqual({
      applications: 6,
      consents: 5,
      access_tokens: 9,
      web_secret: 'websecret-plaintext-abc',
    });
  });

  it('copies every client except the Classmoji-owned ids, and reserves those disabled', async () => {
    const clients = await db.oauthClient.findMany({ orderBy: { clientId: 'asc' } });
    expect(clients.map(c => c.clientId)).toEqual([
      'classmoji-ask-moji',
      'classmoji-dev-mint',
      'cursorclient',
      'offclient',
      'pubclient',
      'webclient',
      'webnosecret',
    ]);
    for (const id of ['classmoji-ask-moji', 'classmoji-dev-mint']) {
      const reserved = clients.find(c => c.clientId === id)!;
      expect(reserved).toMatchObject({
        disabled: true,
        clientSecret: null,
        redirectUris: [],
        grantTypes: [],
        responseTypes: [],
        tokenEndpointAuthMethod: 'client_secret_basic',
      });
      // Not the legacy row's id: the reserved row is new.
      expect(reserved.id).not.toBe('app-askmoji');
    }
  });

  it('maps a public client to `none` with no secret, and keeps its redirect URIs', async () => {
    const pub = await db.oauthClient.findUnique({ where: { clientId: 'pubclient' } });
    expect(pub).toMatchObject({
      id: 'app-pub',
      name: 'Claude Code',
      clientSecret: null,
      tokenEndpointAuthMethod: 'none',
      applicationType: 'native',
      disabled: false,
      redirectUris: ['http://localhost:33418/callback', 'http://127.0.0.1:33418/callback'],
      grantTypes: ['authorization_code', 'refresh_token'],
      responseTypes: ['code'],
      scopes: SERVER_SCOPES,
      backchannelLogoutUri: null,
      backchannelLogoutSessionRequired: null,
    });
    const cursor = await db.oauthClient.findUnique({ where: { clientId: 'cursorclient' } });
    expect(cursor).toMatchObject({ applicationType: 'native', tokenEndpointAuthMethod: 'none' });
  });

  it('maps any other client to client_secret_basic with its secret hashed', async () => {
    const web = await db.oauthClient.findUnique({ where: { clientId: 'webclient' } });
    expect(web).toMatchObject({
      id: 'app-web',
      tokenEndpointAuthMethod: 'client_secret_basic',
      applicationType: 'web',
      clientSecret: hashed('websecret-plaintext-abc'),
      icon: 'https://claude.ai/icon.png',
      // No owner: 1.7 gives a client's owner nothing, and the owner's account
      // deletion would take every user's connection to it along (cascade).
      userId: null,
      disabled: false,
      metadata: null,
    });
    // An empty legacy secret becomes no secret, not the hash of ''.
    const noSecret = await db.oauthClient.findUnique({ where: { clientId: 'webnosecret' } });
    expect(noSecret).toMatchObject({
      clientSecret: null,
      tokenEndpointAuthMethod: 'client_secret_basic',
    });
    // The disabled flag is kept.
    const off = await db.oauthClient.findUnique({ where: { clientId: 'offclient' } });
    expect(off).toMatchObject({ disabled: true, clientSecret: hashed('offsecret') });
  });

  it('writes one consent per (client, user) with a given consent or a live refresh token', async () => {
    const consents = await db.oauthConsent.findMany({ orderBy: { clientId: 'asc' } });
    expect(consents.map(c => [c.clientId, c.userId, [...c.scopes].sort(), c.resources])).toEqual([
      // A denied consent, but a live refresh token: the grant is live.
      ['cursorclient', 'u-1', ['read'], []],
      ['offclient', 'u-3', ['read'], []],
      // Two given consents and two live refresh tokens: one row, all scopes.
      ['pubclient', 'u-1', ['offline_access', 'openid', 'read', 'write'], []],
      // No consent row, but a live refresh token: synthesized.
      ['webclient', 'u-2', ['read', 'write'], []],
    ]);
    // The newest consent row's id is kept.
    expect(consents.find(c => c.clientId === 'pubclient')!.id).toBe('consent-new');
    // Created at migration time, so no JWT can predate it; in UTC, though
    // the database's time zone was Asia/Tokyo (not nine hours ahead).
    for (const consent of consents) {
      expect(Date.now() - consent.createdAt.getTime()).toBeLessThan(10 * 60 * 1000);
      expect(consent.createdAt.getTime()).toBeLessThanOrEqual(Date.now());
    }
  });

  it('copies live refresh tokens of a user on a copied client, hashed, with offline_access', async () => {
    const tokens = await db.oauthRefreshToken.findMany({ orderBy: { id: 'asc' } });
    expect(tokens.map(t => [t.id, t.clientId, t.userId, [...t.scopes].sort()])).toEqual([
      ['tok-cursor-live', 'cursorclient', 'u-1', ['offline_access', 'read']],
      ['tok-off-live', 'offclient', 'u-3', ['offline_access', 'read']],
      ['tok-pub-live', 'pubclient', 'u-1', ['offline_access', 'openid', 'read', 'write']],
      ['tok-pub-live2', 'pubclient', 'u-1', ['offline_access', 'read', 'write']],
      ['tok-web-live', 'webclient', 'u-2', ['offline_access', 'read', 'write']],
    ]);
    const pub = tokens.find(t => t.id === 'tok-pub-live')!;
    expect(pub.token).toBe(hashed('ref-pub-live'));
    expect(pub).toMatchObject({ sessionId: null, revoked: null, resources: [] });
    expect(pub.expiresAt.getTime()).toBe(legacyPubToken.refresh_token_expires_at.getTime());
    expect(pub.createdAt.getTime()).toBe(legacyPubToken.created_at.getTime());
    // No access tokens are copied.
    expect(await db.oauthAccessToken.count()).toBe(0);
  });

  it('copies nothing of the Classmoji-owned clients: no consent, no refresh token', async () => {
    expect(await db.oauthConsent.count({ where: { clientId: 'classmoji-ask-moji' } })).toBe(0);
    expect(await db.oauthRefreshToken.count({ where: { clientId: 'classmoji-ask-moji' } })).toBe(0);
  });

  it('creates the signing-key and internal-token tables empty', async () => {
    expect(await db.jwks.count()).toBe(0);
    expect(await db.mcpInternalToken.count()).toBe(0);
  });

  it('drops the legacy tables in a later migration', async () => {
    expect(await existingTables(db, LEGACY_TABLES)).toEqual([]);
    const recorded = await db.$queryRawUnsafe<unknown[]>(
      `SELECT finished_at IS NOT NULL AS finished, rolled_back_at IS NULL AS not_rolled_back
       FROM "_prisma_migrations" WHERE migration_name = '${DROP_MIGRATION}'`
    );
    expect(recorded).toEqual([{ finished: true, not_rolled_back: true }]);
  });

  it('leaves the database exactly as schema.prisma describes it', () => {
    // Prisma 7: the database side comes from the config's datasource (the
    // command's DATABASE_URL), the other side from the schema itself.
    const drift = prisma([
      'migrate',
      'diff',
      '--config',
      join(DATABASE_DIR, 'prisma.config.ts'),
      '--from-config-datasource',
      '--to-schema',
      join(DATABASE_DIR, 'schema.prisma'),
      '--script',
    ]);
    const statements = drift.split('\n').filter(line => line.trim() && !line.startsWith('--'));
    // Nothing else may differ:
    //   - `forms.allow_multiple` stays in the database, unmapped, until a
    //     migration of the forms work drops it (the comment on
    //     `Form.responses_per_person` in schema.prisma);
    //   - `_page_slug_repairs` is an older migration's work table that
    //     schema.prisma never described.
    expect(statements).toEqual([
      'ALTER TABLE "forms" DROP COLUMN "allow_multiple";',
      'DROP TABLE "_page_slug_repairs";',
    ]);
  });
});

describe.skipIf(!DATABASE_URL)('the authorization server (real Postgres)', () => {
  type Auth = typeof import('../server.ts');
  let server: Auth;
  let db: PrismaClient;
  let ownCookie: string;
  const BASE = 'http://localhost:3000/api/auth';
  const PUBLIC_REDIRECT = 'http://localhost:33418/callback';
  const WEB_SECRET = 'websecret-plaintext-abc';

  /** The JWT's claims, unverified (verifyJwt checks the signature). */
  const claimsOf = (jwt: string) =>
    JSON.parse(Buffer.from(jwt.split('.')[1]!, 'base64url').toString('utf8')) as Record<
      string,
      unknown
    >;

  async function verifyJwt(jwt: string, audience: string) {
    const { verifyJwsAccessToken } = await import('better-auth/oauth2');
    return verifyJwsAccessToken(jwt, {
      jwksFetch: async () => {
        const res = await server.auth.handler(new Request(`${BASE}/jwks`));
        return res.json();
      },
      verifyOptions: { issuer: server.AUTH_ISSUER, audience },
    });
  }

  const pkce = () => {
    const verifier = `v-${Math.random().toString(36).slice(2)}-${'x'.repeat(40)}`;
    return {
      verifier,
      challenge: createHash('sha256').update(verifier).digest('base64url'),
    };
  };

  const basic = (id: string, secret: string) =>
    `Basic ${Buffer.from(`${encodeURIComponent(id)}:${encodeURIComponent(secret)}`).toString('base64')}`;

  async function token(body: Record<string, string>, headers: Record<string, string> = {}) {
    const res = await server.auth.handler(
      new Request(`${BASE}/oauth2/token`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded', ...headers },
        body: new URLSearchParams(body).toString(),
      })
    );
    return { status: res.status, body: (await res.json()) as Record<string, any> };
  }

  /**
   * Authorize (always through the consent page), approve, and exchange the
   * code. `params` override the authorize query; `exchange` adds to the token
   * request.
   */
  async function connect({
    clientId = 'pubclient',
    redirectUri = PUBLIC_REDIRECT,
    params = {},
    exchange = {},
    headers = {},
    cookie = ownCookie,
  }: {
    clientId?: string;
    redirectUri?: string;
    params?: Record<string, string>;
    exchange?: Record<string, string>;
    headers?: Record<string, string>;
    cookie?: string;
  } = {}) {
    const { verifier, challenge } = pkce();
    const query = new URLSearchParams({
      client_id: clientId,
      response_type: 'code',
      redirect_uri: redirectUri,
      scope: 'read write',
      state: 'st',
      code_challenge: challenge,
      code_challenge_method: 'S256',
      ...params,
    });
    const authorize = await server.auth.handler(
      new Request(`${BASE}/oauth2/authorize?${query}`, { headers: { cookie } })
    );
    const location = authorize.headers.get('location') ?? '';
    expect(new URL(location, 'http://localhost:3000').pathname).toBe('/oauth/consent');
    const signedQuery = new URL(location, 'http://localhost:3000').searchParams.toString();
    const consent = await server.auth.handler(
      new Request(`${BASE}/oauth2/consent`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          origin: 'http://localhost:3000',
          cookie,
        },
        body: JSON.stringify({ accept: true, oauth_query: signedQuery }),
      })
    );
    const { url } = (await consent.json()) as { url: string };
    const code = new URL(url).searchParams.get('code');
    expect(code).toBeTruthy();
    return token(
      {
        grant_type: 'authorization_code',
        code: code!,
        redirect_uri: redirectUri,
        client_id: clientId,
        code_verifier: verifier,
        ...exchange,
      },
      headers
    );
  }

  beforeAll(async () => {
    db = createPgPrismaClient(DATABASE_URL!);
    server = await import('../server.ts');
    await db.session.create({
      data: {
        id: 'it-session-u1',
        token: 'it-session-token-u1',
        user_id: 'u-1',
        expires_at: new Date(Date.now() + 86_400_000),
      },
    });
    ownCookie = (
      await serializeSignedCookie(
        `${server.COOKIE_PREFIX}.session_token`,
        'it-session-token-u1',
        process.env.BETTER_AUTH_SECRET!
      )
    ).split(';')[0]!;
  }, 120_000);

  afterAll(async () => {
    await db?.$disconnect();
  });

  it('seeds the MCP resource at boot', async () => {
    // A first request lets init finish.
    await server.auth.handler(new Request(`${BASE}/ok`));
    expect(
      await db.oauthResource.findUnique({ where: { identifier: server.MCP_RESOURCE } })
    ).toBeTruthy();
  });

  /**
   * The MCP server's own check of an access token
   * (apps/mcp/src/auth/jwtAccessToken.ts): the signature and claims, then the
   * client, the user and the consent for (azp, sub), all read from this
   * database. Here the client and consent are what the migration wrote.
   */
  async function mcpAccepts(jwt: string) {
    const { resolveJwtAccessToken } =
      await import('../../../../apps/mcp/src/auth/jwtAccessToken.ts');
    return resolveJwtAccessToken(jwt);
  }

  // The copied 1.4 grants first: a later test's refresh-token reuse ends
  // the (pubclient, u-1) family, copied rows included.
  it('refreshes a copied 1.4 refresh token, and gives it the MCP resource', async () => {
    const res = await token({
      grant_type: 'refresh_token',
      refresh_token: 'ref-pub-live2',
      client_id: 'pubclient',
    });
    expect(res.status).toBe(200);
    expect(claimsOf(res.body.access_token)).toMatchObject({
      aud: server.MCP_RESOURCE,
      azp: 'pubclient',
      sub: 'u-1',
    });
    expect(
      (await db.oauthRefreshToken.findUnique({ where: { id: 'tok-pub-live2' } }))?.resources
    ).toEqual([server.MCP_RESOURCE]);
    // The MCP server accepts it: the copied client, and the consent the
    // migration wrote (two 1.4 consents merged, created at the migration, in
    // UTC on a database set to Asia/Tokyo).
    await expect(mcpAccepts(res.body.access_token)).resolves.toMatchObject({
      tokenKind: 'jwt',
      userId: 'u-1',
      clientId: 'pubclient',
    });
  });

  it("refreshes a copied confidential client's token with its secret (hashed as 1.7 expects)", async () => {
    const without = await token({
      grant_type: 'refresh_token',
      refresh_token: 'ref-web-live',
      client_id: 'webclient',
    });
    expect(without.body.error).toBe('invalid_client');

    const res = await token(
      { grant_type: 'refresh_token', refresh_token: 'ref-web-live' },
      { authorization: basic('webclient', WEB_SECRET) }
    );
    expect(res.status).toBe(200);
    expect(claimsOf(res.body.access_token)).toMatchObject({ azp: 'webclient', sub: 'u-2' });
    // A consent the migration made from the live token alone (no 1.4 consent).
    await expect(mcpAccepts(res.body.access_token)).resolves.toMatchObject({
      userId: 'u-2',
      clientId: 'webclient',
    });
  });

  it('refuses a copied token of a disabled client', async () => {
    const res = await token(
      { grant_type: 'refresh_token', refresh_token: 'ref-off' },
      { authorization: basic('offclient', 'offsecret') }
    );
    expect(res.body.error).toBe('invalid_client');
  });

  it('never refreshes an Ask Moji token', async () => {
    for (const clientId of ['classmoji-ask-moji', 'pubclient']) {
      const res = await token({
        grant_type: 'refresh_token',
        refresh_token: 'askmoji-live-refresh',
        client_id: clientId,
      });
      expect(res.status).not.toBe(200);
      expect(res.body.error).toBe(clientId === 'pubclient' ? 'invalid_grant' : 'invalid_client');
    }
  });

  it('issues a JWT for the MCP resource when the client names no resource', async () => {
    const res = await connect();

    expect(res.status).toBe(200);
    const { access_token, refresh_token, scope } = res.body;
    expect(access_token.split('.')).toHaveLength(3);
    const claims = claimsOf(access_token);
    expect(claims).toMatchObject({
      aud: server.MCP_RESOURCE,
      iss: 'http://localhost:3000',
      azp: 'pubclient',
      sub: 'u-1',
    });
    await expect(verifyJwt(access_token, server.MCP_RESOURCE)).resolves.toMatchObject({
      sub: 'u-1',
    });
    // offline_access was asked for on the client's behalf, so it may refresh.
    expect(scope.split(' ')).toEqual(expect.arrayContaining(['read', 'write', 'offline_access']));
    expect(typeof refresh_token).toBe('string');
    // No opaque access token row: a JWT has none.
    expect(await db.oauthAccessToken.count()).toBe(0);
    // Stored hashed, for the one resource.
    const row = await db.oauthRefreshToken.findUnique({ where: { token: hashed(refresh_token) } });
    expect(row).toMatchObject({
      clientId: 'pubclient',
      userId: 'u-1',
      resources: [server.MCP_RESOURCE],
    });
  });

  it('accepts the bare origin with a trailing slash on authorize, exchange and refresh', async () => {
    const slashed = `${new URL(server.MCP_RESOURCE).origin}/`;
    const res = await connect({
      params: { resource: slashed },
      exchange: { resource: slashed },
    });
    expect(res.status).toBe(200);
    expect(claimsOf(res.body.access_token).aud).toBe(server.MCP_RESOURCE);

    const refreshed = await token({
      grant_type: 'refresh_token',
      refresh_token: res.body.refresh_token,
      client_id: 'pubclient',
      resource: slashed,
    });
    expect(refreshed.status).toBe(200);
    expect(claimsOf(refreshed.body.access_token).aud).toBe(server.MCP_RESOURCE);
  });

  it('refuses a resource that is not the MCP server', async () => {
    const res = await token({
      grant_type: 'refresh_token',
      refresh_token: (await connect()).body.refresh_token,
      client_id: 'pubclient',
      resource: 'https://elsewhere.example/mcp',
    });
    expect(res.body.error).toBe('invalid_target');
  });

  describe('a resource other than the MCP server', () => {
    const USERINFO = `${BASE}/oauth2/userinfo`;

    /** /oauth2/authorize for pubclient with `resource` (one value per entry). */
    const authorizeNaming = (...resources: string[]) => {
      const query = new URLSearchParams({
        client_id: 'pubclient',
        response_type: 'code',
        redirect_uri: PUBLIC_REDIRECT,
        scope: 'read write',
        state: 'st',
        code_challenge: pkce().challenge,
        code_challenge_method: 'S256',
      });
      for (const resource of resources) query.append('resource', resource);
      return server.auth.handler(
        new Request(`${BASE}/oauth2/authorize?${query}`, { headers: { cookie: ownCookie } })
      );
    };

    it.each([
      ['the userinfo URL', () => [USERINFO]],
      ['the userinfo URL and the MCP resource', () => [USERINFO, server.MCP_RESOURCE]],
      ['another server', () => ['https://elsewhere.example/mcp']],
    ])('is refused at authorize: %s', async (_label, resources) => {
      const consentsBefore = await db.oauthConsent.count();
      const res = await authorizeNaming(...resources());
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({
        error: 'invalid_target',
        error_description: server.RESOURCE_REFUSED_MESSAGE,
      });
      expect(res.headers.get('location')).toBeNull();
      expect(await db.oauthConsent.count()).toBe(consentsBefore);
    });

    it('still lets the MCP resource named twice through', async () => {
      const res = await authorizeNaming(server.MCP_RESOURCE, server.MCP_RESOURCE);
      expect(res.status).toBe(302);
      expect(new URL(res.headers.get('location')!, 'http://localhost:3000').pathname).toBe(
        '/oauth/consent'
      );
    });

    it('is refused at the token endpoint for a grant issued for the MCP resource', async () => {
      // So nothing on the token side needs the authorize rule: the provider
      // checks the requested resource against what the code or refresh token
      // was issued for.
      const { verifier, challenge } = pkce();
      const query = new URLSearchParams({
        client_id: 'pubclient',
        response_type: 'code',
        redirect_uri: PUBLIC_REDIRECT,
        scope: 'read write',
        code_challenge: challenge,
        code_challenge_method: 'S256',
      });
      const authorize = await server.auth.handler(
        new Request(`${BASE}/oauth2/authorize?${query}`, { headers: { cookie: ownCookie } })
      );
      const signed = new URL(authorize.headers.get('location')!, 'http://localhost:3000');
      const consent = await server.auth.handler(
        new Request(`${BASE}/oauth2/consent`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            origin: 'http://localhost:3000',
            cookie: ownCookie,
          },
          body: JSON.stringify({ accept: true, oauth_query: signed.searchParams.toString() }),
        })
      );
      const code = new URL(((await consent.json()) as { url: string }).url).searchParams.get(
        'code'
      )!;
      const exchange = await token({
        grant_type: 'authorization_code',
        code,
        redirect_uri: PUBLIC_REDIRECT,
        client_id: 'pubclient',
        code_verifier: verifier,
        resource: USERINFO,
      });
      expect(exchange.body.error).toBe('invalid_target');

      const refresh = await token({
        grant_type: 'refresh_token',
        refresh_token: (await connect()).body.refresh_token,
        client_id: 'pubclient',
        resource: USERINFO,
      });
      expect(refresh.body.error).toBe('invalid_target');
    });
  });

  describe('DPoP: no token is bound to a key', () => {
    /** A DPoP proof (RFC 9449) for POST `htu`, signed with `key` (ES256). */
    const proofKey = () => {
      const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
      const { kty, crv, x, y } = publicKey.export({ format: 'jwk' });
      const b64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
      return (htu: string) => {
        const input = `${b64({ typ: 'dpop+jwt', alg: 'ES256', jwk: { kty, crv, x, y } })}.${b64({
          jti: randomUUID(),
          htm: 'POST',
          htu,
          iat: Math.floor(Date.now() / 1000),
        })}`;
        const signature = sign('sha256', Buffer.from(input), {
          key: privateKey,
          dsaEncoding: 'ieee-p1363',
        });
        return `${input}.${signature.toString('base64url')}`;
      };
    };
    const TOKEN_URL = `${BASE}/oauth2/token`;

    it('a client that sends a proof gets a Bearer token, and refreshes with or without one', async () => {
      const proof = proofKey();
      const res = await connect({ headers: { dpop: proof(TOKEN_URL) } });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(res.body.token_type).toBe('Bearer');
      expect(claimsOf(res.body.access_token)).not.toHaveProperty('cnf');
      await expect(verifyJwt(res.body.access_token, server.MCP_RESOURCE)).resolves.toBeTruthy();

      const withProof = await token(
        {
          grant_type: 'refresh_token',
          refresh_token: res.body.refresh_token,
          client_id: 'pubclient',
        },
        { dpop: proof(TOKEN_URL) }
      );
      expect(withProof.status, JSON.stringify(withProof.body)).toBe(200);
      expect(withProof.body.token_type).toBe('Bearer');
      expect(claimsOf(withProof.body.access_token)).not.toHaveProperty('cnf');

      const without = await token({
        grant_type: 'refresh_token',
        refresh_token: withProof.body.refresh_token,
        client_id: 'pubclient',
      });
      expect(without.status, JSON.stringify(without.body)).toBe(200);
      expect(without.body.token_type).toBe('Bearer');
    });

    it('registration refuses a client asking for DPoP-bound tokens, and stores nothing', async () => {
      const before = await db.oauthClient.count();
      const register = (fields: Record<string, unknown>) =>
        server.auth.handler(
          new Request(`${BASE}/oauth2/register`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              client_name: 'DPoP client',
              redirect_uris: ['http://127.0.0.1:4568/cb'],
              token_endpoint_auth_method: 'none',
              ...fields,
            }),
          })
        );
      const refused = await register({ dpop_bound_access_tokens: true });
      expect(refused.status).toBe(400);
      expect(await refused.json()).toMatchObject({
        error: 'invalid_client_metadata',
        error_description: server.DPOP_REFUSED_MESSAGE,
      });
      expect(await db.oauthClient.count()).toBe(before);
      expect((await register({ dpop_bound_access_tokens: false })).status).toBe(201);
    });

    it('authorization refuses a code bound to a DPoP key (dpop_jkt)', async () => {
      const query = new URLSearchParams({
        client_id: 'pubclient',
        response_type: 'code',
        redirect_uri: PUBLIC_REDIRECT,
        scope: 'read write',
        code_challenge: pkce().challenge,
        code_challenge_method: 'S256',
        dpop_jkt: 'A'.repeat(43),
      });
      const res = await server.auth.handler(
        new Request(`${BASE}/oauth2/authorize?${query}`, { headers: { cookie: ownCookie } })
      );
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({
        error: 'invalid_request',
        error_description: server.DPOP_REFUSED_MESSAGE,
      });
    });

    it('the discovery documents advertise no DPoP', async () => {
      const { withoutUnsupportedMetadata } = await import('../oauthHttp.ts');
      const request = () => new Request('http://localhost:3000/.well-known/openid-configuration');
      for (const serve of [
        () => server.oauthProviderAuthServerMetadata(server.auth)(request()),
        () => server.oauthProviderOpenIdConfigMetadata(server.auth)(request()),
      ]) {
        const served = await serve();
        const raw = (await served.clone().json()) as Record<string, unknown>;
        // What oauth-provider writes, and the reason the routes filter it.
        expect(raw).toHaveProperty('dpop_signing_alg_values_supported');
        const doc = (await (await withoutUnsupportedMetadata(served)).json()) as Record<
          string,
          unknown
        >;
        expect(Object.keys(doc).filter(key => key.startsWith('dpop'))).toEqual([]);
        expect(doc).toMatchObject({ issuer: server.AUTH_ISSUER, token_endpoint: TOKEN_URL });
      }
    });
  });

  it('keeps better-auth’s global limit on token, authorize and register: the 101st request in 10 s from one address is refused', async () => {
    const ctx = await server.auth.$context;
    const enabled = ctx.rateLimit.enabled;
    ctx.rateLimit.enabled = true;
    const run = Date.now();
    try {
      const requests: Record<string, (ip: string) => Request> = {
        token: ip =>
          new Request(`${BASE}/oauth2/token`, {
            method: 'POST',
            headers: {
              'content-type': 'application/x-www-form-urlencoded',
              'x-forwarded-for': ip,
            },
            body: new URLSearchParams({
              grant_type: 'refresh_token',
              refresh_token: 'not-a-token',
              client_id: 'pubclient',
            }).toString(),
          }),
        authorize: ip =>
          new Request(`${BASE}/oauth2/authorize?client_id=no-such-client&response_type=code`, {
            headers: { 'x-forwarded-for': ip },
          }),
        register: ip =>
          new Request(`${BASE}/oauth2/register`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'x-forwarded-for': ip },
            body: JSON.stringify({ redirect_uris: 'not a list' }),
          }),
      };
      let n = 0;
      for (const [name, request] of Object.entries(requests)) {
        // An address of its own for each endpoint and each run (the limiter's
        // memory store lives as long as the process).
        n += 1;
        const ip = `198.51.100.${(run + n) % 250}`;
        const statuses: number[] = [];
        for (let i = 0; i < 101; i++)
          statuses.push((await server.auth.handler(request(ip))).status);
        expect(
          statuses.slice(0, 100).filter(status => status === 429),
          name
        ).toEqual([]);
        expect(statuses[100], name).toBe(429);
      }
    } finally {
      ctx.rateLimit.enabled = enabled;
    }
  });

  it('gives a registered client with only authorization_code a refresh token', async () => {
    const reg = await server.auth.handler(
      new Request(`${BASE}/oauth2/register`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          client_name: 'SDK-style client',
          redirect_uris: ['http://127.0.0.1:4567/cb'],
          grant_types: ['authorization_code'],
          token_endpoint_auth_method: 'none',
        }),
      })
    );
    expect(reg.status).toBe(201);
    const { client_id } = (await reg.json()) as { client_id: string };

    const res = await connect({ clientId: client_id, redirectUri: 'http://127.0.0.1:4567/cb' });

    expect(res.status).toBe(200);
    expect(typeof res.body.refresh_token).toBe('string');
  });

  it('rotates refresh tokens, replays within 30 s, and ends the family after', async () => {
    const first = await connect();
    const r1 = first.body.refresh_token as string;

    const rotated = await token({
      grant_type: 'refresh_token',
      refresh_token: r1,
      client_id: 'pubclient',
    });
    expect(rotated.status).toBe(200);
    const r2 = rotated.body.refresh_token as string;
    expect(r2).not.toBe(r1);

    // Within the reuse interval the same response comes back.
    const replay = await token({
      grant_type: 'refresh_token',
      refresh_token: r1,
      client_id: 'pubclient',
    });
    expect(replay.status).toBe(200);
    expect(replay.body.refresh_token).toBe(r2);

    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 31_000 });
    try {
      const late = await token({
        grant_type: 'refresh_token',
        refresh_token: r1,
        client_id: 'pubclient',
      });
      expect(late.body.error).toBe('invalid_grant');
      // The whole family for (client, user) is gone, the rotated one too.
      const after = await token({
        grant_type: 'refresh_token',
        refresh_token: r2,
        client_id: 'pubclient',
      });
      expect(after.body.error).toBe('invalid_grant');
    } finally {
      vi.useRealTimers();
    }
  });

  it('lets one of two parallel refreshes rotate', async () => {
    const { refresh_token } = (await connect()).body;
    const [a, b] = await Promise.all([
      token({ grant_type: 'refresh_token', refresh_token, client_id: 'pubclient' }),
      token({ grant_type: 'refresh_token', refresh_token, client_id: 'pubclient' }),
    ]);
    const issued = [a, b].filter(r => r.status === 200).map(r => r.body.refresh_token);
    expect(issued.length).toBeGreaterThanOrEqual(1);
    // One rotation: any second answer is the replay of the first.
    expect(new Set(issued).size).toBe(1);
  });

  it('exchanges a code once, even in parallel', async () => {
    const { verifier, challenge } = pkce();
    const query = new URLSearchParams({
      client_id: 'pubclient',
      response_type: 'code',
      redirect_uri: PUBLIC_REDIRECT,
      scope: 'read',
      code_challenge: challenge,
      code_challenge_method: 'S256',
    });
    const authorize = await server.auth.handler(
      new Request(`${BASE}/oauth2/authorize?${query}`, { headers: { cookie: ownCookie } })
    );
    const signedQuery = new URL(authorize.headers.get('location')!, 'http://x').searchParams;
    const consent = await server.auth.handler(
      new Request(`${BASE}/oauth2/consent`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          origin: 'http://localhost:3000',
          cookie: ownCookie,
        },
        body: JSON.stringify({ accept: true, oauth_query: signedQuery.toString() }),
      })
    );
    const code = new URL(((await consent.json()) as { url: string }).url).searchParams.get('code')!;
    const exchange = () =>
      token({
        grant_type: 'authorization_code',
        code,
        redirect_uri: PUBLIC_REDIRECT,
        client_id: 'pubclient',
        code_verifier: verifier,
      });
    const results = await Promise.all([exchange(), exchange()]);
    expect(results.filter(r => r.status === 200)).toHaveLength(1);
  });

  describe('a client known by its metadata document (CIMD)', () => {
    const DOC_PATH = '/oauth/client.json';
    const CLIENT_ID = `https://cimd-client.example.org${DOC_PATH}`;
    const REDIRECT_URI = 'http://127.0.0.1:33418/callback';
    const dns = createRequire(import.meta.url)('node:dns') as typeof import('node:dns');
    /** The document's server, on 127.0.0.1, and what reached it. */
    let docServer: HttpServer;
    let docPort: number;
    const docRequests: { method: string; path: string; accept: string | null }[] = [];
    let connections = 0;

    /** /oauth2/authorize for `clientId`, by u-1; the provider's answer. */
    const authorize = (clientId: string) =>
      server.auth.handler(
        new Request(
          `${BASE}/oauth2/authorize?${new URLSearchParams({
            client_id: clientId,
            response_type: 'code',
            redirect_uri: REDIRECT_URI,
            scope: 'read write',
            state: 'st',
            code_challenge: pkce().challenge,
            code_challenge_method: 'S256',
          })}`,
          { headers: { cookie: ownCookie } }
        )
      );
    const toConsent = (res: Response) =>
      new URL(res.headers.get('location') ?? '/', 'http://localhost:3000').pathname ===
      '/oauth/consent';

    beforeAll(async () => {
      docServer = createHttpServer((req, res) => {
        docRequests.push({
          method: req.method ?? '',
          path: req.url ?? '',
          accept: req.headers.accept ?? null,
        });
        if (req.url !== DOC_PATH) return void res.writeHead(404).end();
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            client_id: CLIENT_ID,
            client_name: 'CIMD test client',
            redirect_uris: [REDIRECT_URI],
            token_endpoint_auth_method: 'none',
            grant_types: ['authorization_code', 'refresh_token'],
            response_types: ['code'],
          })
        );
      });
      docServer.on('connection', () => connections++);
      await new Promise<void>(done => docServer.listen(0, '127.0.0.1', done));
      docPort = (docServer.address() as AddressInfo).port;
    });

    afterAll(async () => {
      cimdTransport.serve = null;
      await new Promise(done => docServer.close(done));
    });

    it('registers a client from its document, fetched over a socket, and connects it', async () => {
      // The real transport connects only to public addresses
      // (cimdTransport.test.ts), so the document's URL is fetched from the
      // server above; the plugin's fetch, checks and storage are the real ones.
      cimdTransport.serve = (url, init) =>
        fetch(`http://127.0.0.1:${docPort}${url.pathname}${url.search}`, {
          headers: init?.headers,
          signal: init?.signal,
          redirect: 'manual',
        });
      try {
        const res = await connect({ clientId: CLIENT_ID, redirectUri: REDIRECT_URI });
        expect(res.status, JSON.stringify(res.body)).toBe(200);
        expect(docRequests).toEqual([
          { method: 'GET', path: DOC_PATH, accept: 'application/json' },
        ]);
        expect(claimsOf(res.body.access_token)).toMatchObject({
          aud: server.MCP_RESOURCE,
          azp: CLIENT_ID,
          sub: 'u-1',
        });
        await expect(mcpAccepts(res.body.access_token)).resolves.toMatchObject({
          clientId: CLIENT_ID,
          userId: 'u-1',
        });
        // Stored as the document describes it, owned by nobody.
        expect(await db.oauthClient.findUnique({ where: { clientId: CLIENT_ID } })).toMatchObject({
          clientDiscoveryId: 'cimd',
          name: 'CIMD test client',
          tokenEndpointAuthMethod: 'none',
          redirectUris: [REDIRECT_URI],
          userId: null,
        });
        const refreshed = await token({
          grant_type: 'refresh_token',
          refresh_token: res.body.refresh_token,
          client_id: CLIENT_ID,
        });
        expect(refreshed.status, JSON.stringify(refreshed.body)).toBe(200);
        expect(claimsOf(refreshed.body.access_token)).toMatchObject({ azp: CLIENT_ID });
      } finally {
        cimdTransport.serve = null;
      }
    });

    it("refuses a document host whose address is this machine: the server's transport connects nowhere", async () => {
      // A public-looking name answered with 127.0.0.1, for both lookup APIs:
      // a transport that fetched without checking would reach the server above.
      const host = 'cimd-loopback.example.org';
      const clientId = `https://${host}:${docPort}${DOC_PATH}`;
      const loopback: LookupAddress = { address: '127.0.0.1', family: 4 };
      const original = { lookup: dns.lookup, promises: dns.promises.lookup };
      dns.promises.lookup = (async (name: string, options: unknown) =>
        name === host
          ? [loopback]
          : original.promises(name, options as never)) as typeof dns.promises.lookup;
      dns.lookup = ((...args: unknown[]) => {
        const [name, options] = args;
        if (name !== host) return (original.lookup as (...a: unknown[]) => void)(...args);
        const cb = args.at(-1) as (...a: unknown[]) => void;
        const all = typeof options === 'object' && (options as { all?: boolean }).all;
        return all ? cb(null, [loopback]) : cb(null, loopback.address, loopback.family);
      }) as typeof dns.lookup;
      syncBuiltinESMExports();
      const before = {
        calls: cimdTransport.calls.length,
        connections,
        requests: docRequests.length,
      };
      let res: Response;
      try {
        res = await authorize(clientId);
      } finally {
        dns.lookup = original.lookup;
        dns.promises.lookup = original.promises;
        syncBuiltinESMExports();
      }
      expect(toConsent(res)).toBe(false);
      expect(res.status).toBeGreaterThanOrEqual(300);
      // The server's own transport was asked, and refused before connecting.
      expect(cimdTransport.calls.slice(before.calls)).toEqual([clientId]);
      expect(connections).toBe(before.connections);
      expect(docRequests).toHaveLength(before.requests);
      expect(await db.oauthClient.findUnique({ where: { clientId } })).toBeNull();
    });

    it('refuses a document URL on a loopback or private address before fetching it', async () => {
      for (const host of [`127.0.0.1:${docPort}`, '10.0.0.7', 'localhost']) {
        const clientId = `https://${host}${DOC_PATH}`;
        const before = { calls: cimdTransport.calls.length, connections };
        const res = await authorize(clientId);
        expect(toConsent(res), host).toBe(false);
        expect(res.status, host).toBeGreaterThanOrEqual(300);
        expect(cimdTransport.calls, host).toHaveLength(before.calls);
        expect(connections, host).toBe(before.connections);
        expect(await db.oauthClient.findUnique({ where: { clientId } }), host).toBeNull();
      }
    });
  });

  describe('approving an app connection writes one audit row', () => {
    const REDIRECT = 'http://127.0.0.1:47123/cb';
    let clientId: string;

    /** The consent page's signed query for a new authorization by `cookie`'s user. */
    async function signedQueryFor(cookie: string): Promise<string> {
      const { challenge } = pkce();
      const query = new URLSearchParams({
        client_id: clientId,
        response_type: 'code',
        redirect_uri: REDIRECT,
        scope: 'read write',
        state: 'st',
        code_challenge: challenge,
        code_challenge_method: 'S256',
      });
      const res = await server.auth.handler(
        new Request(`${BASE}/oauth2/authorize?${query}`, { headers: { cookie } })
      );
      const location = new URL(res.headers.get('location') ?? '', 'http://localhost:3000');
      expect(location.pathname).toBe('/oauth/consent');
      return location.searchParams.toString();
    }

    const answer = (cookie: string, oauthQuery: string, accept: boolean) =>
      server.auth.handler(
        new Request(`${BASE}/oauth2/consent`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', origin: 'http://localhost:3000', cookie },
          body: JSON.stringify({ accept, oauth_query: oauthQuery }),
        })
      );

    const grantRows = () =>
      db.platformAuditLog.findMany({
        where: { action: 'oauth.consent.grant', data: { path: ['clientId'], equals: clientId } },
        orderBy: { created_at: 'asc' },
      });

    beforeAll(async () => {
      const reg = await server.auth.handler(
        new Request(`${BASE}/oauth2/register`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            client_name: 'Audit test client',
            redirect_uris: [REDIRECT],
            token_endpoint_auth_method: 'none',
          }),
        })
      );
      expect(reg.status).toBe(201);
      ({ client_id: clientId } = (await reg.json()) as { client_id: string });
    });

    it('approve: exactly one row, naming the client, the scopes and the user', async () => {
      const res = await answer(ownCookie, await signedQueryFor(ownCookie), true);
      const { url } = (await res.json()) as { url: string };
      const code = new URL(url).searchParams.get('code');
      expect(code).toBeTruthy();

      const rows = await grantRows();
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        actor_id: 'u-1',
        target_type: 'user',
        target_id: 'u-1',
        data: {
          tool: 'auth:oauth.consent.grant',
          path: '/oauth2/consent',
          clientId,
          clientName: 'Audit test client',
          userId: 'u-1',
          actorId: 'u-1',
          viewingAs: false,
        },
      });
      const consent = await db.oauthConsent.findFirstOrThrow({
        where: { clientId, userId: 'u-1' },
      });
      expect((rows[0]!.data as { scopes: string[] }).scopes).toEqual(consent.scopes);
      expect(consent.scopes).toEqual(expect.arrayContaining(['read', 'write', 'offline_access']));
      expect((rows[0]!.data as { consentId: string }).consentId).toBe(consent.id);
      // No code, token or secret in the row.
      expect(JSON.stringify(rows[0])).not.toContain(code!);
    });

    it('a re-approval with the same scopes writes another row (a new code, a new grant)', async () => {
      const consent = await db.oauthConsent.findFirstOrThrow({
        where: { clientId, userId: 'u-1' },
      });
      const res = await answer(ownCookie, await signedQueryFor(ownCookie), true);
      expect(res.status).toBe(200);
      const rows = await grantRows();
      expect(rows).toHaveLength(2);
      // The same consent row, updated in place.
      expect(rows[1]!.data).toMatchObject({ userId: 'u-1', consentId: consent.id });
      expect(await db.oauthConsent.count({ where: { clientId, userId: 'u-1' } })).toBe(1);
    });

    it('deny: no row', async () => {
      const before = (await grantRows()).length;
      const res = await answer(ownCookie, await signedQueryFor(ownCookie), false);
      const { url } = (await res.json()) as { url: string };
      expect(new URL(url).searchParams.get('error')).toBe('access_denied');
      expect(await grantRows()).toHaveLength(before);
    });

    it('an approval refused while viewing as someone: no row, no code', async () => {
      await db.session.create({
        data: {
          id: 'it-session-u1-viewas',
          token: 'it-session-token-u1-viewas',
          user_id: 'u-1',
          impersonatedBy: 'u-2',
          expires_at: new Date(Date.now() + 3_600_000),
        },
      });
      const viewingAs = (
        await serializeSignedCookie(
          `${server.COOKIE_PREFIX}.session_token`,
          'it-session-token-u1-viewas',
          process.env.BETTER_AUTH_SECRET!
        )
      ).split(';')[0]!;
      const before = (await grantRows()).length;

      const res = await answer(viewingAs, await signedQueryFor(ownCookie), true);

      expect(res.status).toBe(403);
      expect(await grantRows()).toHaveLength(before);
      await db.session.delete({ where: { id: 'it-session-u1-viewas' } });
    });

    it('an approval that must sign in again first (prompt=login): no row, no code', async () => {
      // The session is older than the request, so the provider sends the
      // user to sign in instead of saving the consent; an earlier consent of
      // this client and user exists.
      const { challenge } = pkce();
      const query = new URLSearchParams({
        client_id: clientId,
        response_type: 'code',
        redirect_uri: REDIRECT,
        scope: 'read write',
        state: 'st',
        prompt: 'login',
        code_challenge: challenge,
        code_challenge_method: 'S256',
      });
      const authorize = await server.auth.handler(
        new Request(`${BASE}/oauth2/authorize?${query}`, { headers: { cookie: ownCookie } })
      );
      const signed = new URL(authorize.headers.get('location') ?? '', 'http://localhost:3000')
        .searchParams;
      expect(signed.get('sig')).toBeTruthy();
      const before = (await grantRows()).length;

      const res = await answer(ownCookie, signed.toString(), true);

      const { url } = (await res.json()) as { url?: string };
      expect(url && new URL(url, 'http://localhost:3000').searchParams.get('code')).toBeFalsy();
      expect(await grantRows()).toHaveLength(before);
    });

    it('an approval that fails after the consent is saved (client disabled meanwhile): no row', async () => {
      const signed = await signedQueryFor(ownCookie);
      await db.oauthClient.update({ where: { clientId }, data: { disabled: true } });
      const before = (await grantRows()).length;
      try {
        const res = await answer(ownCookie, signed, true);
        const { url } = (await res.json()) as { url: string };
        // The provider saves the consent before it re-runs the authorization,
        // which then fails: an error, no code.
        expect(new URL(url).searchParams.get('error')).toBe('client_disabled');
        expect(new URL(url).searchParams.get('code')).toBeNull();
        expect(await grantRows()).toHaveLength(before);
      } finally {
        await db.oauthClient.update({ where: { clientId }, data: { disabled: false } });
      }
    });

    it('an approval the server refuses (a changed query): no row', async () => {
      const before = (await grantRows()).length;
      const tampered = (await signedQueryFor(ownCookie)).replace('scope=read', 'scope=openid');
      const res = await answer(ownCookie, tampered, true);
      expect(res.status).toBeGreaterThanOrEqual(400);
      expect(await grantRows()).toHaveLength(before);
    });

    it('an approval whose row cannot be written still answers with the code: no row, one audit_miss line', async () => {
      const signed = await signedQueryFor(ownCookie);
      const before = (await grantRows()).length;
      await db.$executeRawUnsafe(`
        CREATE OR REPLACE FUNCTION it_refuse_grant_row() RETURNS trigger AS $$
        BEGIN RAISE EXCEPTION 'audit write refused'; END $$ LANGUAGE plpgsql`);
      await db.$executeRawUnsafe(`
        CREATE TRIGGER it_refuse_grant_row BEFORE INSERT ON platform_audit_logs
        FOR EACH ROW WHEN (NEW.action = 'oauth.consent.grant')
        EXECUTE FUNCTION it_refuse_grant_row()`);
      const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
      let res: Response;
      try {
        res = await answer(ownCookie, signed, true);
      } finally {
        await db.$executeRawUnsafe('DROP TRIGGER it_refuse_grant_row ON platform_audit_logs');
        logged.mockRestore();
      }
      // The consent was stored before the row was tried: the approval stands
      // and the client gets its code.
      expect(res.status).toBe(200);
      const { url } = (await res.json()) as { url: string };
      expect(new URL(url).searchParams.get('code')).toBeTruthy();
      expect(await grantRows()).toHaveLength(before);
      const misses = logged.mock.calls.filter(call => call[0] === 'audit_miss');
      expect(misses).toHaveLength(1);
      expect(JSON.parse(String(misses[0]![1]))).toMatchObject({
        row: { action: 'oauth.consent.grant' },
      });
    });

    it('keeps at most 200 characters of the client’s name in the row', async () => {
      // Registered straight through auth.handler: the webapp's registration
      // guard (@classmoji/auth/oauth-redirect) caps the name, a client stored
      // another way (a copied 1.4 client) may not be.
      const reg = await server.auth.handler(
        new Request(`${BASE}/oauth2/register`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            client_name: `${'N'.repeat(199)}😀${'M'.repeat(100)}`,
            redirect_uris: [REDIRECT],
            token_endpoint_auth_method: 'none',
          }),
        })
      );
      expect(reg.status).toBe(201);
      const { client_id: longNamed } = (await reg.json()) as { client_id: string };
      const { challenge } = pkce();
      const query = new URLSearchParams({
        client_id: longNamed,
        response_type: 'code',
        redirect_uri: REDIRECT,
        scope: 'read',
        code_challenge: challenge,
        code_challenge_method: 'S256',
      });
      const authorize = await server.auth.handler(
        new Request(`${BASE}/oauth2/authorize?${query}`, { headers: { cookie: ownCookie } })
      );
      const signed = new URL(authorize.headers.get('location') ?? '', 'http://localhost:3000');
      const res = await answer(ownCookie, signed.searchParams.toString(), true);
      expect(res.status).toBe(200);

      const [row] = await db.platformAuditLog.findMany({
        where: { action: 'oauth.consent.grant', data: { path: ['clientId'], equals: longNamed } },
      });
      // Cut at 200 UTF-16 units, but never inside the emoji's surrogate pair.
      expect((row!.data as { clientName: string }).clientName).toBe('N'.repeat(199));
    });

    it('refuses an approval from another origin, or from none, once the origin check is on', async () => {
      // vitest runs with NODE_ENV=test, where better-auth skips its origin
      // check (context/create-context.mjs, `skipOriginCheck`); the check reads
      // the flag on every request.
      const ctx = (await server.auth.$context) as unknown as { skipOriginCheck: unknown };
      const skipped = ctx.skipOriginCheck;
      ctx.skipOriginCheck = false;
      try {
        const signed = await signedQueryFor(ownCookie);
        const before = (await grantRows()).length;
        const approve = (headers: Record<string, string>) =>
          server.auth.handler(
            new Request(`${BASE}/oauth2/consent`, {
              method: 'POST',
              headers: { 'content-type': 'application/json', cookie: ownCookie, ...headers },
              body: JSON.stringify({ accept: true, oauth_query: signed }),
            })
          );
        expect((await approve({ origin: 'https://elsewhere.example' })).status).toBe(403);
        expect((await approve({ origin: 'https://sub.localhost:3000' })).status).toBe(403);
        expect((await approve({})).status).toBe(403);
        expect(await grantRows()).toHaveLength(before);

        const same = await approve({ origin: 'http://localhost:3000' });
        expect(same.status).toBe(200);
        const { url } = (await same.json()) as { url: string };
        expect(new URL(url).searchParams.get('code')).toBeTruthy();
      } finally {
        ctx.skipOriginCheck = skipped;
      }
    });
  });

  describe('ending app connections', () => {
    const grantsOf = async (userId: string) => ({
      refresh: await db.oauthRefreshToken.count({ where: { userId } }),
      consents: await db.oauthConsent.count({ where: { userId } }),
    });
    const NONE = { refresh: 0, consents: 0 };
    const revokeRows = (userId: string) =>
      db.platformAuditLog.findMany({ where: { action: 'oauth_grants.revoke', target_id: userId } });

    it('a password reset ends them, with one audit row', async () => {
      await connect();
      expect((await grantsOf('u-1')).refresh).toBeGreaterThan(0);
      const ctx = await server.auth.$context;
      await ctx.internalAdapter.createVerificationValue({
        identifier: 'reset-password:it-reset-token',
        value: 'u-1',
        expiresAt: new Date(Date.now() + 600_000),
      });

      const res = await server.auth.handler(
        new Request(`${BASE}/reset-password`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', origin: 'http://localhost:3000' },
          body: JSON.stringify({ newPassword: 'a-new-password-1', token: 'it-reset-token' }),
        })
      );

      expect(res.status).toBe(200);
      expect(await grantsOf('u-1')).toEqual(NONE);
      const rows = await revokeRows('u-1');
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        actor_id: 'u-1',
        target_type: 'user',
        data: expect.objectContaining({
          tool: 'auth:oauth_grants.revoke',
          reason: 'password_reset',
        }),
      });
    });

    it('writes no audit row when the user has no connection to end', async () => {
      // u-3's copied grant (offclient) already gone.
      await db.oauthRefreshToken.deleteMany({ where: { userId: 'u-3' } });
      await db.oauthConsent.deleteMany({ where: { userId: 'u-3' } });
      expect(await db.oauthAccessToken.count({ where: { userId: 'u-3' } })).toBe(0);
      expect(await grantsOf('u-3')).toEqual(NONE);

      await server.revokeOAuthGrants('u-3', 'password_reset', { actorId: 'u-3' });

      expect(await revokeRows('u-3')).toEqual([]);
    });

    it('a password change that signs out other sessions ends them; one that keeps them does not', async () => {
      // u-1 now has a password ('a-new-password-1') and a fresh session.
      await db.session.create({
        data: {
          id: 'it-session-u1-b',
          token: 'it-session-token-u1-b',
          user_id: 'u-1',
          expires_at: new Date(Date.now() + 86_400_000),
        },
      });
      const cookie = (
        await serializeSignedCookie(
          `${server.COOKIE_PREFIX}.session_token`,
          'it-session-token-u1-b',
          process.env.BETTER_AUTH_SECRET!
        )
      ).split(';')[0]!;
      const change = (body: Record<string, unknown>) =>
        server.auth.handler(
          new Request(`${BASE}/change-password`, {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              origin: 'http://localhost:3000',
              cookie,
            },
            body: JSON.stringify(body),
          })
        );

      await connect({ cookie });
      const kept = await change({
        currentPassword: 'a-new-password-1',
        newPassword: 'a-new-password-2',
      });
      expect(kept.status).toBe(200);
      expect((await grantsOf('u-1')).refresh).toBeGreaterThan(0);

      const ended = await change({
        currentPassword: 'a-new-password-2',
        newPassword: 'a-new-password-3',
        revokeOtherSessions: true,
      });
      expect(ended.status).toBe(200);
      expect(await grantsOf('u-1')).toEqual(NONE);
      expect((await revokeRows('u-1')).map(r => (r.data as { reason?: string }).reason)).toEqual(
        expect.arrayContaining(['password_change'])
      );
    });

    it('a ban ends them', async () => {
      // u-2 holds the copied webclient grant.
      expect((await grantsOf('u-2')).consents).toBeGreaterThan(0);
      const ctx = await server.auth.$context;
      await ctx.internalAdapter.updateUser('u-2', { banned: true });
      expect(await grantsOf('u-2')).toEqual(NONE);
      expect((await revokeRows('u-2')).map(r => (r.data as { reason?: string }).reason)).toEqual([
        'ban',
      ]);
    });
  });
});

describe.skipIf(!DATABASE_URL)('signing in to resume an app connection (real Postgres)', () => {
  type Auth = typeof import('../server.ts');
  let server: Auth;
  let db: PrismaClient;
  let gitlabInstance: Record<string, ReturnType<typeof vi.fn>>;
  const BASE = 'http://localhost:3000/api/auth';
  const GITLAB = 'https://gitlab.example.edu';

  beforeAll(async () => {
    db = createPgPrismaClient(DATABASE_URL!);
    server = await import('../server.ts');
    const { ClassmojiService } = await import('@classmoji/services');
    gitlabInstance = ClassmojiService.gitlabInstance as unknown as typeof gitlabInstance;
  }, 120_000);

  afterAll(async () => {
    await db?.$disconnect();
  });

  /** An authorization started while signed out: the signed query the sign-in page gets. */
  async function signedOutAuthorization(): Promise<string> {
    const query = new URLSearchParams({
      client_id: 'pubclient',
      response_type: 'code',
      redirect_uri: 'http://localhost:33418/callback',
      scope: 'read write',
      state: 'client-state',
      code_challenge: 'x'.repeat(43),
      code_challenge_method: 'S256',
    });
    const res = await server.auth.handler(new Request(`${BASE}/oauth2/authorize?${query}`));
    const location = new URL(res.headers.get('location') ?? '', 'http://localhost:3000');
    expect(location.pathname).toBe('/');
    expect(location.searchParams.get('sig')).toBeTruthy();
    return location.searchParams.toString();
  }

  const post = (path: string, body: unknown, cookie?: string) =>
    server.auth.handler(
      new Request(`${BASE}${path}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          origin: 'http://localhost:3000',
          ...(cookie ? { cookie } : {}),
        },
        body: JSON.stringify(body),
      })
    );

  /** The cookies a response sets, as a request's cookie header. */
  const cookiesOf = (res: Response) =>
    res.headers
      .getSetCookie()
      .map(c => c.split(';')[0]!)
      .join('; ');

  /** Where an answer sends the browser is the consent page, for the same authorization. */
  function expectConsentPage(url: string | null | undefined) {
    const target = new URL(url ?? '', 'http://localhost:3000');
    expect(target.pathname).toBe('/oauth/consent');
    expect(target.searchParams.get('client_id')).toBe('pubclient');
    expect(target.searchParams.get('state')).toBe('client-state');
    expect(target.searchParams.get('prompt')).toBe('consent');
  }

  /** The OAuth state a sign-in stored (database state), by the `state` of its authorize URL. */
  async function storedState(authorizeUrl: string) {
    const state = new URL(authorizeUrl).searchParams.get('state');
    const row = await db.verification.findFirst({ where: { identifier: `auth-state:${state}` } });
    expect(row, 'the OAuth state is stored').toBeTruthy();
    return JSON.parse(row!.value) as Record<string, any>;
  }

  /**
   * A self-managed Gitlab's half of the round trip: what its token and user
   * endpoints answer, then its redirect back to the callback with the code,
   * from the browser that started (its state cookie), as a navigation.
   */
  async function gitlabCallback(
    start: Response,
    profile: Record<string, unknown>,
    { host = GITLAB, session }: { host?: string; session?: string } = {}
  ): Promise<Response> {
    expect(start.status).toBe(200);
    const { url } = (await start.clone().json()) as { url: string };
    expect(new URL(url).origin).toBe(host);
    services.gitlab.set(`${host}/oauth/token`, {
      access_token: `gl-access-${String(profile.id)}`,
      token_type: 'bearer',
      expires_in: 7200,
      scope: 'read_user',
    });
    services.gitlab.set(`${host}/api/v4/user`, { state: 'active', locked: false, ...profile });
    const state = new URL(url).searchParams.get('state');
    return server.auth.handler(
      new Request(`${BASE}/gitlab-instance/callback?code=gl-code&state=${state}`, {
        headers: {
          cookie: [cookiesOf(start), session].filter(Boolean).join('; '),
          'sec-fetch-mode': 'navigate',
          accept: 'text/html',
        },
      })
    );
  }

  it('an email verification code resumes it at the consent page', async () => {
    const email = 'resume-verify@example.org';
    const signUp = await post('/sign-up/email', {
      name: 'Resume Verify',
      email,
      password: 'resume-password-1',
    });
    expect(signUp.status).toBe(200);
    const sent = await post('/email-otp/send-verification-otp', {
      email,
      type: 'email-verification',
    });
    expect(sent.status).toBe(200);
    const { otp } = services.sentCodes.filter(c => c.email === email).at(-1)!;

    const res = await post('/email-otp/verify-email', {
      email,
      otp,
      oauth_query: await signedOutAuthorization(),
    });

    expect(res.status).toBe(200);
    const body = (await res.json()) as { redirect?: boolean; url?: string };
    expect(body.redirect).toBe(true);
    expectConsentPage(body.url);
  });

  it('an email and password sign-in resumes it at the consent page', async () => {
    // Verified by the test above.
    const res = await post('/sign-in/email', {
      email: 'resume-verify@example.org',
      password: 'resume-password-1',
      oauth_query: await signedOutAuthorization(),
    });

    expect(res.status).toBe(200);
    const body = (await res.json()) as { redirect?: boolean; url?: string };
    expect(body.redirect).toBe(true);
    expectConsentPage(body.url);
  });

  it.each([['github'], ['gitlab']])(
    '%s sign-in carries it across the provider round trip (OAuth state)',
    async provider => {
      const oauthQuery = await signedOutAuthorization();

      const res = await post('/sign-in/social', {
        provider,
        callbackURL: '/select-organization',
        oauth_query: oauthQuery,
      });

      expect(res.status).toBe(200);
      const { url } = (await res.json()) as { url: string };
      const carried = new URLSearchParams((await storedState(url)).serverContext?.query);
      // The authorization, without its signature (oauth-provider's own form).
      expect(carried.get('client_id')).toBe('pubclient');
      expect(carried.get('state')).toBe('client-state');
      expect(carried.has('sig')).toBe(false);
    }
  );

  it('a self-managed Gitlab sign-in carries it across the round trip and resumes it', async () => {
    const oauthQuery = await signedOutAuthorization();
    const start = await post('/gitlab-instance/sign-in', {
      instanceId: 'inst-it',
      callbackURL: '/select-organization',
      errorCallbackURL: '/',
      oauth_query: oauthQuery,
    });
    const { url } = (await start.clone().json()) as { url: string };
    const stored = await storedState(url);
    expect(stored.gitlabInstanceId).toBe('inst-it');
    expect(new URLSearchParams(stored.serverContext?.query).get('client_id')).toBe('pubclient');

    const res = await gitlabCallback(start, {
      id: 4242,
      username: 'resume-gl',
      name: 'Resume Gitlab',
      email: 'resume-gl@example.org',
    });

    // Signed in, and on to the consent page rather than the callbackURL.
    expect(res.status).toBe(302);
    expect(cookiesOf(res)).toContain(`${server.COOKIE_PREFIX}.session_token=`);
    expectConsentPage(res.headers.get('location'));
    expect(
      await db.account.count({ where: { provider_id: 'gitlab', account_id: 'inst-it:4242' } })
    ).toBe(1);
  });

  it('a self-managed Gitlab sign-in without one goes to its callbackURL (instance in the state)', async () => {
    const start = await post('/gitlab-instance/sign-in', {
      instanceId: 'inst-it',
      callbackURL: '/select-organization',
      errorCallbackURL: '/',
    });
    const { url } = (await start.clone().json()) as { url: string };
    expect((await storedState(url)).serverContext).toBeUndefined();
    gitlabInstance.oauthClient!.mockClear();

    const res = await gitlabCallback(start, {
      id: 4343,
      username: 'plain-gl',
      name: 'Plain Gitlab',
      email: 'plain-gl@example.org',
    });

    expect(res.status).toBe(302);
    expect(new URL(res.headers.get('location')!).pathname).toBe('/select-organization');
    // The callback resolved the instance the sign-in named.
    expect(gitlabInstance.oauthClient).toHaveBeenCalledWith('inst-it');
  });

  it('a Gitlab setup carries its pending instance across the round trip', async () => {
    gitlabInstance.create!.mockClear();
    const start = await post('/gitlab-instance/setup', {
      host: 'gitlab.setup.example.edu',
      clientId: 'setup-client',
      clientSecret: 'setup-secret',
      note: 'CS 1',
      callbackURL: '/gitlab/setup',
      errorCallbackURL: '/gitlab/setup',
    });
    const { url } = (await start.clone().json()) as { url: string };
    // The secret rides the state sealed.
    expect((await storedState(url)).gitlabSetup).toMatchObject({
      host: 'https://gitlab.setup.example.edu',
      clientId: 'setup-client',
      clientSecret: 'sealed:setup-secret',
      note: 'CS 1',
    });

    const res = await gitlabCallback(
      start,
      { id: 77, username: 'setup-gl', name: 'Setup', email: 'setup-gl@example.org' },
      { host: 'https://gitlab.setup.example.edu' }
    );

    expect(res.status).toBe(302);
    const next = new URL(res.headers.get('location')!);
    expect(`${next.pathname}${next.search}`).toBe('/gitlab/setup?gitlab_setup=pending');
    expect(gitlabInstance.create).toHaveBeenCalledWith(
      expect.objectContaining({
        host: 'https://gitlab.setup.example.edu',
        clientId: 'setup-client',
        clientSecret: 'setup-secret',
      })
    );
    expect(cookiesOf(res)).not.toContain(`${server.COOKIE_PREFIX}.session_token=`);
  });

  it('Connect Gitlab carries the signed-in user across the round trip', async () => {
    const user = await db.user.findFirstOrThrow({ where: { email: 'resume-verify@example.org' } });
    await db.session.create({
      data: {
        id: 'it-session-link',
        token: 'it-session-token-link',
        user_id: user.id,
        expires_at: new Date(Date.now() + 86_400_000),
      },
    });
    const cookie = (
      await serializeSignedCookie(
        `${server.COOKIE_PREFIX}.session_token`,
        'it-session-token-link',
        process.env.BETTER_AUTH_SECRET!
      )
    ).split(';')[0]!;
    const start = await post(
      '/gitlab-instance/link',
      { instanceId: 'inst-it', callbackURL: '/settings/connections' },
      cookie
    );
    const { url } = (await start.clone().json()) as { url: string };
    expect((await storedState(url)).link).toMatchObject({ userId: user.id, email: user.email });

    const res = await gitlabCallback(
      start,
      { id: 5151, username: 'linked-gl', name: 'Linked', email: 'linked-gl@example.org' },
      { session: cookie }
    );

    expect(res.status).toBe(302);
    expect(new URL(res.headers.get('location')!).pathname).toBe('/settings/connections');
    expect(
      await db.account.findFirst({
        where: { provider_id: 'gitlab', account_id: 'inst-it:5151' },
        select: { user_id: true },
      })
    ).toEqual({ user_id: user.id });
  });

  it.each([
    ['its session ended', { ended: true }],
    ['the session is an admin viewing as them', { viewedBy: 'u-1' }],
    ['the session is somebody else’s', { other: true }],
  ])('a self-managed Gitlab link finished once %s connects nothing', async (_, how) => {
    const session = async (userId: string, impersonatedBy?: string) => {
      const token = randomUUID();
      const expires_at = new Date(Date.now() + 3_600_000);
      await db.session.create({ data: { token, user_id: userId, impersonatedBy, expires_at } });
      const name = `${server.COOKIE_PREFIX}.session_token`;
      const signed = await serializeSignedCookie(name, token, process.env.BETTER_AUTH_SECRET!);
      return signed.split(';')[0]!;
    };
    const { id } = await db.user.create({ data: { email: `${randomUUID()}@example.org` } });
    const started = await session(id);
    const start = await post(
      '/gitlab-instance/link',
      { instanceId: 'inst-it', callbackURL: '/settings/connections' },
      started
    );
    await db.session.deleteMany({ where: { user_id: id } });
    const { viewedBy, other } = how as { viewedBy?: string; other?: boolean };
    const finishing = viewedBy
      ? await session(id, viewedBy)
      : other
        ? await session('u-3')
        : started;

    const res = await gitlabCallback(
      start,
      { id: 5252, username: 'late-gl', email: 'late-gl@example.org' },
      { session: finishing }
    );

    expect(res.headers.get('location')).toContain('error=unable_to_link_account');
    expect(await db.account.count({ where: { user_id: id } })).toBe(0);
  });
});

describe.skipIf(!DATABASE_URL)(
  'a sign-up for an address that already has an account (real Postgres)',
  () => {
    type Auth = typeof import('../server.ts');
    let server: Auth;
    let db: PrismaClient;
    const BASE = 'http://localhost:3000/api/auth';

    beforeAll(async () => {
      db = createPgPrismaClient(DATABASE_URL!);
      server = await import('../server.ts');
    }, 120_000);

    afterAll(async () => {
      await db?.$disconnect();
    });

    const post = (path: string, body: unknown) =>
      server.auth.handler(
        new Request(`${BASE}${path}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', origin: 'http://localhost:3000' },
          body: JSON.stringify(body),
        })
      );

    const signUp = (email: string, password: string, extra: Record<string, unknown> = {}) =>
      post('/sign-up/email', { name: 'Someone', email, password, ...extra });

    const signIn = (email: string, password: string) => post('/sign-in/email', { email, password });

    /** Mails a code of `type` to `email` and returns it. */
    async function codeFor(
      email: string,
      type: 'email-verification' | 'forget-password'
    ): Promise<string> {
      const res =
        type === 'email-verification'
          ? await post('/email-otp/send-verification-otp', { email, type })
          : await post('/email-otp/request-password-reset', { email });
      expect(res.status).toBe(200);
      return services.sentCodes.filter(c => c.email === email && c.type === type).at(-1)!.otp;
    }

    const userOf = (email: string) => db.user.findFirstOrThrow({ where: { email } });
    const passwordsOf = (userId: string) =>
      db.account.count({ where: { user_id: userId, provider_id: 'credential' } });
    const resetRows = (userId: string) =>
      db.platformAuditLog.findMany({
        where: { action: 'sign_up.unverified_reset', target_id: userId },
      });

    it('answers with a user of the same shape as a new address gets', async () => {
      const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
      const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
      const PER_ACCOUNT = ['id', 'name', 'email', 'createdAt', 'updatedAt'];
      const picture = (name: string) => `https://pictures.example.org/${name}.png`;
      // The taken account as the first sign-up left it, or changed after it;
      // the repeat sends other values, so an answer echoing stored ones shows.
      const cases: {
        first: Record<string, unknown>;
        repeat: Record<string, unknown>;
        change?: Record<string, unknown>;
      }[] = [
        { first: {}, repeat: {} },
        {
          first: { image: picture('a'), school_id: 'F00001' },
          repeat: { image: picture('c'), school_id: 'F00003' },
        },
        { first: { school_id: 'F00001' }, repeat: {}, change: { emailVerified: true } },
        {
          first: { image: picture('a') },
          repeat: { school_id: 'F00004' },
          change: { role: 'admin', banned: true, ban_reason: 'testing' },
        },
      ];
      for (const [i, { first, repeat: body, change }] of cases.entries()) {
        const taken = `a2-shape-taken-${i}@example.org`;
        const fresh = `a2-shape-new-${i}@example.org`;
        expect((await signUp(taken, 'first-password-1', first)).status).toBe(200);
        const takenUser = await userOf(taken);
        if (change) await db.user.update({ where: { id: takenUser.id }, data: change });

        const created = await signUp(fresh, 'some-password-1', body);
        const repeated = await signUp(taken, 'some-password-1', body);
        expect(repeated.status).toBe(created.status);
        expect(created.headers.getSetCookie()).toEqual([]);
        expect(repeated.headers.getSetCookie()).toEqual([]);
        const [a, b] = [await created.json(), await repeated.json()];

        expect(Object.keys(b)).toEqual(Object.keys(a));
        expect(b.token).toBe(a.token);
        // Same fields in the same order, the same values but for the account's own.
        expect(Object.keys(b.user)).toEqual(Object.keys(a.user));
        const shared = (u: Record<string, unknown>) =>
          Object.fromEntries(Object.entries(u).filter(([k]) => !PER_ACCOUNT.includes(k)));
        expect(shared(b.user)).toEqual(shared(a.user));
        for (const user of [a.user, b.user]) {
          expect(user.id).toMatch(UUID);
          expect(user.name).toBe('Someone');
          expect(user.createdAt).toMatch(ISO);
          expect(user.updatedAt).toMatch(ISO);
        }
        // The new address got an account; the taken one's answer names none.
        expect(a.user.id).toBe((await userOf(fresh)).id);
        expect(a.user.email).toBe(fresh);
        expect(b.user.email).toBe(taken);
        expect(b.user.id).not.toBe(takenUser.id);
        expect(await db.user.count({ where: { id: b.user.id } })).toBe(0);
      }
    });

    it('refuses a malformed name, picture or School ID the same way for every address', async () => {
      const taken = 'a2-malformed-taken@example.org';
      expect((await signUp(taken, 'first-password-1')).status).toBe(200);
      const malformed: Record<string, unknown>[] = [
        { school_id: 123 },
        { school_id: {} },
        { school_id: [] },
        { school_id: true },
        { school_id: 'F00\u000001' },
        { name: 'Some\u0000one' },
        { image: 'https://pictures.example.org/\u0000.png' },
        // Unpaired UTF-16 surrogates, which the database would store replaced.
        { name: 'a\ud800b' },
        { image: 'https://pictures.example.org/a\udc00b.png' },
        { school_id: 'F0\ud800' },
        { name: 123 },
        { image: 123 },
        { image: null },
      ];
      const answers = [];
      for (const [i, extra] of malformed.entries()) {
        const email = `a2-malformed-new-${i}@example.org`;
        const fresh = await signUp(email, 'some-password-1', extra);
        const repeat = await signUp(taken, 'some-password-1', extra);
        const [a, b] = [await fresh.json(), await repeat.json()];
        answers.push({
          input: JSON.stringify(extra),
          statuses: [fresh.status, repeat.status],
          sameBody: JSON.stringify(a) === JSON.stringify(b),
          accounts: await db.user.count({ where: { email } }),
        });
      }
      // Each refused alike, with nothing created.
      expect(answers).toEqual(
        malformed.map(extra => ({
          input: JSON.stringify(extra),
          statuses: [400, 400],
          sameBody: true,
          accounts: 0,
        }))
      );
    });

    it('a repeated sign-up removes the first password', async () => {
      const email = 'a2-first@example.org';
      expect((await signUp(email, 'first-password-1')).status).toBe(200);
      const user = await userOf(email);

      const second = await signUp(email, 'second-password-1');

      // Answered as a new sign-up would be.
      expect(second.status).toBe(200);
      expect(await passwordsOf(user.id)).toBe(0);
      expect((await signIn(email, 'first-password-1')).status).toBe(401);
      // Neither does the second one: a sign-up for an existing address stores nothing.
      expect((await signIn(email, 'second-password-1')).status).toBe(401);
      expect(await resetRows(user.id)).toEqual([
        expect.objectContaining({
          actor_id: null,
          target_type: 'user',
          target_id: user.id,
          data: {
            tool: 'auth:sign_up.unverified_reset',
            path: '/sign-up/email',
            passwordsRemoved: 1,
            sessionsEnded: 0,
            cleared: ['image', 'school_id'],
          },
        }),
      ]);
    });

    it('the owner of the address, after a repeated sign-up, verifies it and sets a password with Forgot password', async () => {
      const email = 'a2-owner@example.org';
      expect((await signUp(email, 'owner-password-1')).status).toBe(200);
      const code = await codeFor(email, 'email-verification');
      expect((await signUp(email, 'other-password-1')).status).toBe(200);
      expect((await signIn(email, 'owner-password-1')).status).toBe(401);

      // The code still verifies the address, and signs its owner in.
      const verified = await post('/email-otp/verify-email', { email, otp: code });
      expect(verified.status).toBe(200);
      expect(verified.headers.getSetCookie().join(';')).toContain(
        `${server.COOKIE_PREFIX}.session_token=`
      );

      const reset = await post('/email-otp/reset-password', {
        email,
        otp: await codeFor(email, 'forget-password'),
        password: 'owner-password-2',
      });
      expect(reset.status).toBe(200);
      expect((await signIn(email, 'owner-password-2')).status).toBe(200);
    });

    it('clears the picture and School ID the first sign-up gave the account', async () => {
      const email = 'a2-profile@example.org';
      await signUp(email, 'first-password-1', {
        image: 'https://pictures.example.org/a.png',
        school_id: 'F00001',
      });
      const before = await userOf(email);
      expect(before).toMatchObject({
        image: 'https://pictures.example.org/a.png',
        school_id: 'F00001',
      });

      await signUp(email, 'second-password-1', {
        image: 'https://pictures.example.org/b.png',
        school_id: 'F00002',
      });

      expect(await userOf(email)).toMatchObject({
        image: null,
        school_id: null,
        emailVerified: false,
      });
    });

    it('ends the account’s sessions, and a "View as" session among them gets its end row', async () => {
      const email = 'a2-sessions@example.org';
      await signUp(email, 'first-password-1');
      const user = await userOf(email);
      await db.session.createMany({
        data: [
          {
            id: 'a2-own',
            token: 'a2-own-token',
            user_id: user.id,
            expires_at: new Date(Date.now() + 86_400_000),
          },
          {
            id: 'a2-viewing',
            token: 'a2-viewing-token',
            user_id: user.id,
            impersonatedBy: 'u-1',
            expires_at: new Date(Date.now() + 3_600_000),
          },
        ],
      });

      await signUp(email, 'second-password-1');

      expect(await db.session.count({ where: { user_id: user.id } })).toBe(0);
      const ends = await db.platformAuditLog.findMany({
        where: { action: 'impersonate.end', target_id: user.id },
      });
      expect(ends).toEqual([
        expect.objectContaining({
          actor_id: 'u-1',
          data: expect.objectContaining({
            sessionId: 'a2-viewing',
            path: '/sign-up/email',
            endedBy: 'system',
          }),
        }),
      ]);
      expect((await resetRows(user.id))[0]?.data).toMatchObject({ sessionsEnded: 2 });
    });

    it('leaves a Github user still in registration as they are: nothing removed, still signed in', async () => {
      const user = await db.user.create({
        data: {
          id: 'a2-github-user',
          email: 'a2-github@example.org',
          name: 'Github User',
          image: 'https://avatars.example.org/g.png',
          emailVerified: false,
        },
      });
      await db.account.create({
        data: {
          id: 'a2-github-account',
          user_id: user.id,
          provider_id: 'github',
          account_id: '909090',
        },
      });
      await db.session.create({
        data: {
          id: 'a2-github-session',
          token: 'a2-github-token',
          user_id: user.id,
          expires_at: new Date(Date.now() + 86_400_000),
        },
      });

      expect((await signUp('a2-github@example.org', 'some-password-1')).status).toBe(200);

      expect(await db.account.count({ where: { user_id: user.id } })).toBe(1);
      expect(await db.session.count({ where: { user_id: user.id } })).toBe(1);
      expect((await userOf('a2-github@example.org')).image).toBe(
        'https://avatars.example.org/g.png'
      );
      expect(await resetRows(user.id)).toEqual([]);
    });

    it('three repeated sign-ups at once remove the password once, with one audit row', async () => {
      const email = 'a2-race@example.org';
      expect((await signUp(email, 'first-password-1')).status).toBe(200);
      const user = await userOf(email);

      const answers = await Promise.all([1, 2, 3].map(i => signUp(email, `race-password-${i}x`)));

      expect(answers.map(a => a.status)).toEqual([200, 200, 200]);
      expect(await passwordsOf(user.id)).toBe(0);
      expect((await resetRows(user.id)).map(r => r.data)).toEqual([
        expect.objectContaining({ passwordsRemoved: 1 }),
      ]);
    });

    it('a repeated sign-up racing the verification never ends the sign-in the verification made', async () => {
      // Sent together, the verification a few milliseconds later each round:
      // either the reset runs first (the designed case: the password goes,
      // then the verification signs the owner in), or the verification does
      // and the reset finds a verified account and changes nothing. Either
      // way the account ends verified and signed in.
      for (const delay of [0, 4, 8, 12, 16, 20, 24, 28]) {
        const email = `a2-verify-race-${delay}@example.org`;
        expect((await signUp(email, 'owner-password-1')).status).toBe(200);
        const code = await codeFor(email, 'email-verification');
        const user = await userOf(email);

        const [, verified] = await Promise.all([
          signUp(email, 'other-password-1'),
          new Promise(resolve => setTimeout(resolve, delay)).then(() =>
            post('/email-otp/verify-email', { email, otp: code })
          ),
        ]);

        expect(verified.status, `delay ${delay}`).toBe(200);
        expect((await userOf(email)).emailVerified, `delay ${delay}`).toBe(true);
        expect(await db.session.count({ where: { user_id: user.id } }), `delay ${delay}`).toBe(1);
        for (const row of await resetRows(user.id)) {
          expect((row.data as { sessionsEnded: number }).sessionsEnded, `delay ${delay}`).toBe(0);
        }
      }
    });

    it('a verification that waits on the reset keeps the sign-in it makes; the earlier session ends', async () => {
      // The window made wide: the reset's password delete sleeps inside its
      // transaction (the user row is locked by then), and the verification is
      // sent once it does, so it waits on that row; and the step after the
      // transaction that ends the sessions waits too, so the verification's
      // own session exists by the time it runs. Only the sessions the
      // transaction listed end.
      const sleep = (ms: number) => new Promise(done => setTimeout(done, ms));
      await db.$executeRawUnsafe(`
        CREATE OR REPLACE FUNCTION it_slow_password_delete() RETURNS trigger AS $$
        BEGIN PERFORM pg_sleep(0.5); RETURN OLD; END $$ LANGUAGE plpgsql`);
      await db.$executeRawUnsafe(`
        CREATE TRIGGER it_slow_password_delete BEFORE DELETE ON accounts
        FOR EACH ROW WHEN (OLD.provider_id = 'credential')
        EXECUTE FUNCTION it_slow_password_delete()`);
      const adapter = (await server.auth.$context).internalAdapter;
      const spies = (['deleteSessions', 'deleteUserSessions'] as const).map(name => {
        const original = adapter[name].bind(adapter) as (...args: unknown[]) => Promise<unknown>;
        return vi.spyOn(adapter, name).mockImplementation((async (...args: unknown[]) => {
          await sleep(300);
          return original(...args);
        }) as never);
      });
      /** Until the reset's transaction is in its (slow) password delete. */
      const resetSleeping = async () => {
        for (const started = Date.now(); Date.now() - started < 10_000; await sleep(5)) {
          const [{ n }] = await db.$queryRawUnsafe<{ n: number }[]>(
            `SELECT count(*)::int AS n FROM pg_stat_activity
             WHERE datname = current_database() AND wait_event = 'PgSleep'
               AND query ILIKE '%DELETE FROM%accounts%'`
          );
          if (n > 0) return;
        }
        throw new Error('the reset never reached its password delete');
      };
      try {
        const email = 'a2-verify-waits@example.org';
        expect((await signUp(email, 'owner-password-1')).status).toBe(200);
        const code = await codeFor(email, 'email-verification');
        const user = await userOf(email);
        const earlier = await db.session.create({
          data: {
            token: `a2-earlier-${randomUUID()}`,
            user_id: user.id,
            expires_at: new Date(Date.now() + 3_600_000),
          },
        });

        const repeated = signUp(email, 'other-password-1');
        await resetSleeping();
        const verified = await post('/email-otp/verify-email', { email, otp: code });
        expect((await repeated).status).toBe(200);

        expect(verified.status).toBe(200);
        // The round hit the window: the reset removed the password and ended
        // the session that was there, and the verification then went through.
        expect((await resetRows(user.id)).map(r => r.data)).toEqual([
          expect.objectContaining({ passwordsRemoved: 1, sessionsEnded: 1 }),
        ]);
        expect((await userOf(email)).emailVerified).toBe(true);
        expect(await passwordsOf(user.id)).toBe(0);
        const sessions = await db.session.findMany({ where: { user_id: user.id } });
        expect(sessions.map(s => s.id)).not.toContain(earlier.id);
        // The verification's own sign-in.
        expect(sessions).toHaveLength(1);
        expect(verified.headers.getSetCookie().join(';')).toContain(sessions[0]!.token);
      } finally {
        for (const spy of spies) spy.mockRestore();
        await db.$executeRawUnsafe('DROP TRIGGER IF EXISTS it_slow_password_delete ON accounts');
      }
    });

    it('a failed audit write still leaves the reset in place, and the sign-up answers as usual', async () => {
      const email = 'a2-audit-fails@example.org';
      expect((await signUp(email, 'first-password-1', { school_id: 'F00009' })).status).toBe(200);
      const user = await userOf(email);
      await db.$executeRawUnsafe(`
        CREATE OR REPLACE FUNCTION it_refuse_reset_row() RETURNS trigger AS $$
        BEGIN RAISE EXCEPTION 'audit write refused'; END $$ LANGUAGE plpgsql`);
      await db.$executeRawUnsafe(`
        CREATE TRIGGER it_refuse_reset_row BEFORE INSERT ON platform_audit_logs
        FOR EACH ROW WHEN (NEW.action = 'sign_up.unverified_reset')
        EXECUTE FUNCTION it_refuse_reset_row()`);
      try {
        expect((await signUp(email, 'second-password-1')).status).toBe(200);
      } finally {
        await db.$executeRawUnsafe('DROP TRIGGER it_refuse_reset_row ON platform_audit_logs');
      }
      expect(await passwordsOf(user.id)).toBe(0);
      expect((await userOf(email)).school_id).toBeNull();
      expect(await resetRows(user.id)).toEqual([]);
    });

    it('leaves a verified account as it is', async () => {
      // Verified (and signed in with) above.
      const user = await userOf('a2-owner@example.org');

      expect((await signUp('a2-owner@example.org', 'another-password-1')).status).toBe(200);

      expect(await passwordsOf(user.id)).toBe(1);
      expect((await signIn('a2-owner@example.org', 'owner-password-2')).status).toBe(200);
      expect(await resetRows(user.id)).toHaveLength(1);
    });
  }
);

describe.skipIf(!DATABASE_URL)(
  'an address belongs to whoever proves it (addressProof.ts, real Postgres)',
  () => {
    type Auth = typeof import('../server.ts');
    let server: Auth;
    // Loaded with the server: its database client reads the environment set above.
    let addressOutcome: typeof import('../addressProof.ts').addressOutcome;
    let db: PrismaClient;
    let classroomId: string;
    let organizationId: string;
    const BASE = 'http://localhost:3000/api/auth';
    /** The Github account that signs in next, as Github's API describes it. */
    let github = { id: 0, login: '', email: '' };

    beforeAll(async () => {
      db = createPgPrismaClient(DATABASE_URL!);
      server = await import('../server.ts');
      ({ addressOutcome } = await import('../addressProof.ts'));
      const organization = await db.gitOrganization.create({
        data: { provider: 'GITHUB', provider_id: 'ap-org', login: 'ap-org' },
      });
      const classroom = await db.classroom.create({
        data: {
          name: 'Proof 101',
          slug: 'proof-101',
          content_namespace: 'proof-101',
          content_repo: 'proof-101-content',
          git_org_id: organization.id,
        },
      });
      classroomId = classroom.id;
      organizationId = organization.id;
      const realFetch = globalThis.fetch;
      vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
        const url = input instanceof Request ? input.url : String(input);
        if (url.startsWith('https://github.com/login/oauth/access_token')) {
          return Response.json({ access_token: `gh-${github.id}`, token_type: 'bearer' });
        }
        if (url === 'https://api.github.com/user') {
          return Response.json({ ...github, name: github.login, avatar_url: null });
        }
        if (url === 'https://api.github.com/user/emails') {
          return Response.json([{ email: github.email, primary: true, verified: true }]);
        }
        return realFetch(input, init);
      });
    }, 120_000);

    afterAll(async () => {
      vi.restoreAllMocks();
      await db?.$disconnect();
    });

    const cookiesOf = (res: Response) =>
      res.headers
        .getSetCookie()
        .filter(c => !/max-age=0/i.test(c))
        .map(c => c.split(';')[0]!)
        .join('; ');

    const post = (path: string, body: unknown, cookie?: string) =>
      server.auth.handler(
        new Request(`${BASE}${path}`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            origin: 'http://localhost:3000',
            ...(cookie ? { cookie } : {}),
          },
          body: JSON.stringify(body),
        })
      );

    /** Signs in with Github as `account`; the browser's cookies afterwards. */
    async function signInWithGithub(account: typeof github): Promise<string> {
      github = account;
      const start = await post('/sign-in/social', { provider: 'github', callbackURL: '/' });
      expect(start.status).toBe(200);
      const { url } = (await start.clone().json()) as { url: string };
      const state = new URL(url).searchParams.get('state');
      const back = await server.auth.handler(
        new Request(`${BASE}/callback/github?code=gh-code&state=${state}`, {
          headers: { cookie: cookiesOf(start) },
        })
      );
      expect(back.status).toBe(302);
      expect(back.headers.get('location')).not.toContain('error');
      return cookiesOf(back);
    }

    /** Whose session these cookies are, as every app reads it; null when signed out. */
    const whoIs = async (cookie: string): Promise<string | null> => {
      const session = await server.auth.api.getSession({ headers: new Headers({ cookie }) });
      return session?.user.id ?? null;
    };

    async function codeFor(email: string, type: 'email-verification' | 'forget-password') {
      const res =
        type === 'email-verification'
          ? await post('/email-otp/send-verification-otp', { email, type })
          : await post('/email-otp/request-password-reset', { email });
      expect(res.status).toBe(200);
      return services.sentCodes.filter(c => c.email === email && c.type === type).at(-1)!.otp;
    }

    const verify = async (email: string, cookie?: string) =>
      post(
        '/email-otp/verify-email',
        { email, otp: await codeFor(email, 'email-verification') },
        cookie
      );
    const reset = async (email: string, cookie?: string) =>
      post(
        '/email-otp/reset-password',
        { email, otp: await codeFor(email, 'forget-password'), password: 'after-password-1' },
        cookie
      );
    const PROOFS = [
      { how: 'a code', path: '/email-otp/verify-email', prove: verify },
      { how: 'a password reset', path: '/email-otp/reset-password', prove: reset },
    ];

    let next = 70_000;
    interface State {
      git?: boolean;
      /** An LMS login linked to it, or one a classroom still pairs it with. */
      lms?: 'linked' | 'paired';
      password?: boolean;
      inClass?: boolean;
      signedIn?: boolean;
      verified?: boolean;
    }
    /** An account in this state, with an open session if it was signed in to. */
    async function accountIn(state: State) {
      const id = String(++next);
      const email = `ap-${id}@example.org`;
      const github = { id: next, login: `ap-${id}`, email: `ap-${id}@users.example.org` };
      const { password } = await server.auth.$context;
      const user = await db.user.create({
        data: {
          id: `ap-user-${id}`,
          name: 'Before',
          email,
          emailVerified: state.verified ?? false,
          first_sign_in_at: state.signedIn ? new Date('2026-11-01') : null,
          accounts: {
            create: [
              ...(state.git
                ? [{ provider_id: 'github', account_id: id, username: github.login }]
                : []),
              ...(state.lms === 'linked'
                ? [{ provider_id: 'lti-linked', account_id: `lms-${id}` }]
                : []),
              ...(state.password
                ? [
                    {
                      provider_id: 'credential',
                      account_id: `ap-user-${id}`,
                      password: await password.hash('before-password-1'),
                    },
                  ]
                : []),
            ],
          },
          lti_classroom_identities:
            state.lms === 'paired'
              ? { create: { classroom_id: classroomId, user_key: `lms-${id}` } }
              : undefined,
          classroom_memberships: state.inClass
            ? { create: { classroom_id: classroomId, role: 'STUDENT' } }
            : undefined,
        },
      });
      const cookie = state.signedIn ? await sessionOf(user.id) : null;
      return { user, email, github, cookie };
    }

    /** A new session of this user, as a cookie; one of an admin viewing as them with `viewedBy`. */
    async function sessionOf(userId: string, viewedBy?: string): Promise<string> {
      const token = randomUUID();
      const expires_at = new Date(Date.now() + 3_600_000);
      await db.session.create({
        data: { token, user_id: userId, impersonatedBy: viewedBy, expires_at },
      });
      const secret = process.env.BETTER_AUTH_SECRET!;
      const name = `${server.COOKIE_PREFIX}.session_token`;
      return (await serializeSignedCookie(name, token, secret)).split(';')[0]!;
    }

    const holderOf = async (email: string) =>
      (await db.user.findUniqueOrThrow({ where: { email } })).id;
    const outcomes = async (userId: string) =>
      (
        await db.platformAuditLog.findMany({
          where: { action: 'address.proven', target_id: userId },
        })
      ).map(row => (row.data as { outcome: string }).outcome);

    // One row per row of the table in ../addressProof.ts, in a class wherever
    // that is possible: the class must never be left where nobody can sign in.
    const ROWS: (State & { row: string; outcome: string })[] = [
      { row: 'an email sign-up', password: true, inClass: true, outcome: 'stays' },
      {
        row: 'a password account, verified',
        password: true,
        inClass: true,
        verified: true,
        outcome: 'stays',
      },
      {
        row: 'no git account, unverified, signed in before',
        password: true,
        inClass: true,
        signedIn: true,
        outcome: 'cleared',
      },
      {
        row: 'a git account, verified and used',
        git: true,
        inClass: true,
        signedIn: true,
        verified: true,
        outcome: 'stays',
      },
      {
        row: 'a git account, unverified, in a class',
        git: true,
        inClass: true,
        signedIn: true,
        outcome: 'moved',
      },
      {
        row: 'a git account nobody has signed in to, in a class',
        git: true,
        inClass: true,
        verified: true,
        outcome: 'moved',
      },
      {
        row: 'a git account, unverified, in no class',
        git: true,
        signedIn: true,
        outcome: 'released',
      },
      {
        row: 'an LMS login, verified, not signed in to yet',
        lms: 'linked',
        inClass: true,
        verified: true,
        outcome: 'stays',
      },
      {
        row: 'an LMS login, unverified',
        lms: 'linked',
        password: true,
        inClass: true,
        signedIn: true,
        outcome: 'moved',
      },
      { row: 'an LMS login, unverified, in no class', lms: 'linked', outcome: 'moved' },
      {
        row: 'an LMS login only a classroom names',
        lms: 'paired',
        inClass: true,
        signedIn: true,
        outcome: 'moved',
      },
      {
        row: 'a git account and an LMS login, unverified, in no class',
        git: true,
        lms: 'linked',
        signedIn: true,
        outcome: 'moved',
      },
    ];
    describe.each(PROOFS)('proven by $how', ({ how, prove }) => {
      it.each(ROWS)('$row: $outcome', async ({ row: _row, outcome, ...state }) => {
        const { user, email, github: account, cookie } = await accountIn(state);

        expect((await prove(email)).status).toBe(200);

        const moves = outcome === 'moved' || outcome === 'released';
        const owner = await holderOf(email);
        expect(owner === user.id).toBe(!moves);
        expect(await outcomes(user.id)).toEqual(outcome === 'stays' ? [] : [outcome]);

        // What was there before opens the account it was on, or nothing.
        if (state.git) {
          const git = await whoIs(await signInWithGithub(account));
          if (outcome === 'released') expect([user.id, owner]).not.toContain(git);
          else expect(git).toBe(user.id);
        }
        if (cookie) {
          const open = outcome === 'moved' || (outcome === 'stays' && how === 'a code');
          expect(await whoIs(cookie)).toBe(open ? user.id : null);
        }
        const signIn = (password: string) => post('/sign-in/email', { email, password });
        if (state.password) {
          const kept = outcome === 'stays' && how === 'a code';
          expect((await signIn('before-password-1')).status).toBe(kept ? 200 : 401);
        }
        if (how !== 'a code') {
          expect(await whoIs(cookiesOf(await signIn('after-password-1')))).toBe(owner);
        }

        // The class stays where it was, on an account somebody can sign in to.
        const classes = await db.classroomMembership.findMany({
          where: { user_id: { in: [user.id, owner] } },
          select: { user_id: true },
        });
        expect(classes).toEqual(state.inClass ? [{ user_id: user.id }] : []);
        if (state.inClass) expect(!moves || state.git || state.lms).toBeTruthy();
        // The LMS login opens the account it always did.
        expect(
          await db.account.count({ where: { user_id: user.id, provider_id: 'lti-linked' } })
        ).toBe(state.lms === 'linked' ? 1 : 0);
        // A changed account is read from its rows again.
        const { session_epoch } = await db.user.findUniqueOrThrow({ where: { id: user.id } });
        if (outcome !== 'stays') expect(session_epoch).toBeGreaterThan(user.session_epoch);
      });

      it('from the account’s own session: it keeps everything', async () => {
        const {
          user,
          email,
          github: account,
          cookie,
        } = await accountIn({
          git: true,
          signedIn: true,
        });
        expect((await prove(email, cookie!)).status).toBe(200);
        expect(await holderOf(email)).toBe(user.id);
        expect(await whoIs(await signInWithGithub(account))).toBe(user.id);
        expect(await outcomes(user.id)).toEqual([]);
      });

      it('from a "View as" session of it: not its own, and ended by the system', async () => {
        const { user, email } = await accountIn({ git: true });
        await prove(email, await sessionOf(user.id, 'u-1'));
        expect(await outcomes(user.id)).toEqual(['released']);
        const ends = await db.platformAuditLog.findMany({
          where: { action: 'impersonate.end', target_id: user.id },
        });
        expect(ends.map(row => (row.data as { endedBy: string }).endedBy)).toEqual(['system']);
      });
    });

    it('registration, which verifies the account it is signed in as, ends nothing in either browser', async () => {
      const account = { id: ++next, login: `ap-${next}`, email: `ap-${next}@example.org` };
      const [here, there] = [await signInWithGithub(account), await signInWithGithub(account)];
      const id = (await whoIs(here))!;
      // What the registration action writes once its own code is right.
      await db.user.update({ where: { id }, data: { emailVerified: true } });
      expect([await whoIs(here), await whoIs(there)]).toEqual([id, id]);
    });

    /** The `cleared` row, with an app connection and a Gitlab one. */
    async function clearable() {
      const made = await accountIn({ password: true, inClass: true, signedIn: true });
      const { id } = made.user;
      const now = new Date();
      await db.oauthConsent.create({
        data: {
          id: `ap-consent-${id}`,
          clientId: 'pubclient',
          userId: id,
          scopes: ['read'],
          createdAt: now,
          updatedAt: now,
        },
      });
      await db.gitLabConnection.create({
        data: { user_id: id, gitlab_user_id: '1', gitlab_username: 'ap', access_token: 'x' },
      });
      return made;
    }
    const resetTo = async (email: string, password: string, otp: string) =>
      (await post('/email-otp/reset-password', { email, otp, password })).status;
    const signInWith = async (email: string, password: string) =>
      (await post('/sign-in/email', { email, password })).status;

    it('clearing happens once: a retry after a password that is too short keeps the new one', async () => {
      const { user, email } = await clearable();
      const viewing = await sessionOf(user.id, 'u-1');
      const otp = await codeFor(email, 'forget-password');
      expect(await resetTo(email, 'short', otp)).toBe(400);
      expect(await resetTo(email, 'after-password-1', otp)).toBe(200);

      expect(await signInWith(email, 'after-password-1')).toBe(200);
      expect(await whoIs(viewing)).toBeNull();
      expect(await db.gitLabConnection.count({ where: { user_id: user.id } })).toBe(0);
      const rows = await db.platformAuditLog.findMany({ where: { target_id: user.id } });
      const data = (action: string) => rows.filter(r => r.action === action).map(r => r.data);
      expect(data('address.proven')).toEqual([
        expect.objectContaining({ outcome: 'cleared', appConnectionsRemoved: 2, sessionsEnded: 2 }),
      ]);
      // The viewed person by the name they had, never by the address.
      expect(data('impersonate.end')).toEqual([expect.objectContaining({ targetName: 'Before' })]);
    });

    it('a reset and a verification at once clear once, and the new password works', async () => {
      for (let round = 0; round < 6; round++) {
        const { user, email } = await clearable();
        const verifyCode = await codeFor(email, 'email-verification');
        const resetCode = await codeFor(email, 'forget-password');
        const [status] = await Promise.all([
          resetTo(email, 'after-password-1', resetCode),
          post('/email-otp/verify-email', { email, otp: verifyCode }),
        ]);
        expect(status).toBe(200);
        expect(await outcomes(user.id)).toEqual(['cleared']);
        expect(await signInWith(email, 'after-password-1')).toBe(200);
      }
    }, 20_000);

    it('isSessionOpen reads the session’s row, and passes no launch or link session', async () => {
      const { user, email } = await accountIn({ password: true, verified: true });
      const signedIn = await post('/sign-in/email', { email, password: 'before-password-1' });
      const cookie = cookiesOf(signedIn);
      const open = (who: string) =>
        server.isSessionOpen(new Request('http://localhost:3000/', { headers: { cookie } }), who);
      expect([await open(user.id), await open('u-1')]).toEqual([true, false]);
      // Held to one classroom: a launch session, and a link session with its mark.
      for (const lti_link_nonce of [null, 'mark']) {
        await db.session.updateMany({
          where: { user_id: user.id },
          data: { lti_classroom_id: classroomId, lti_link_nonce },
        });
        expect(await open(user.id)).toBe(false);
      }
      await db.session.updateMany({
        where: { user_id: user.id },
        data: { lti_classroom_id: null, lti_link_nonce: null },
      });
      expect(await open(user.id)).toBe(true);
      await db.session.deleteMany({ where: { user_id: user.id } });
      expect(await open(user.id)).toBe(false);
    });

    it('each sign of use keeps a verified address where it is', async () => {
      const signs: Prisma.UserUpdateInput[] = [
        { last_seen_at: new Date() },
        { onboarding_completed_at: new Date() },
        { stripe_customer_id: 'cus_ap' },
        { accounts: { updateMany: { where: {}, data: { access_token: 'gh' } } } },
        // What clearing a refused token leaves.
        { accounts: { updateMany: { where: {}, data: { access_token_expires_at: new Date(0) } } } },
      ];
      for (const data of signs) {
        const { user, email } = await accountIn({ git: true, verified: true });
        expect((await addressOutcome(db, email))?.outcome).toBe('released');
        await db.user.update({ where: { id: user.id }, data });
        expect((await addressOutcome(db, email))?.outcome, JSON.stringify(data)).toBe('stays');
      }
    });

    it('what an account holds outside a membership keeps its git sign-in too', async () => {
      const repository = await db.repository.create({
        data: {
          title: 'ap',
          slug: 'ap',
          classroom_id: classroomId,
          template: '',
          type: 'INDIVIDUAL',
        },
      });
      const holdings: ((id: string) => Promise<unknown>)[] = [
        id =>
          db.gitRepo.create({
            data: {
              provider: 'GITHUB',
              provider_id: `ap-${id}`,
              name: 'ap',
              classroom_id: classroomId,
              repository_id: repository.id,
              student_id: id,
            },
          }),
        id => db.classroom.update({ where: { id: classroomId }, data: { created_by: id } }),
        id => db.classroom.update({ where: { id: classroomId }, data: { plan_owner_id: id } }),
        id => db.user.update({ where: { id }, data: { stripe_customer_id: 'cus_ap_held' } }),
        id =>
          db.gitLabConnection.create({
            data: {
              user_id: id,
              gitlab_user_id: '1',
              gitlab_username: 'ap',
              access_token: 'x',
              git_organizations: { connect: { id: organizationId } },
            },
          }),
      ];
      for (const [i, hold] of holdings.entries()) {
        const { user, email } = await accountIn({ git: true });
        await hold(user.id);
        expect((await addressOutcome(db, email))?.outcome, `holding ${i}`).toBe('moved');
      }
    });

    it('a wrong code changes nothing, and answers as it does for any address', async () => {
      const { user, email } = await accountIn({ git: true });
      const plain = (await accountIn({ password: true })).email;
      const answers = [];
      for (const address of [email, plain]) {
        const right = await codeFor(address, 'email-verification');
        const otp = right === '000000' ? '111111' : '000000';
        const res = await post('/email-otp/verify-email', { email: address, otp });
        answers.push([res.status, await res.json()]);
      }
      expect(answers[0]).toEqual(answers[1]);
      expect(answers[0]![0]).toBe(400);
      expect(await holderOf(email)).toBe(user.id);
    });

    it('the same code sent twice at once moves the address once', async () => {
      const { user, email } = await accountIn({ git: true });
      const otp = await codeFor(email, 'email-verification');
      await Promise.all([1, 2].map(() => post('/email-otp/verify-email', { email, otp })));
      expect(await outcomes(user.id)).toEqual(['released']);
      expect(await holderOf(email)).not.toBe(user.id);
    });
  }
);
