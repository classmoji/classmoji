/* eslint-disable @typescript-eslint/no-explicit-any -- the Prisma stand-in below
   accepts whatever argument shape the code under test passes. */
/**
 * The platform rows the auth server writes after a change that already
 * stands, through the REAL exported `auth` over a stand-in Prisma client:
 * the ended app connections of a password reset or change
 * (`revokeOAuthGrants`, `oauth_grants.revoke`) and the reset of an
 * unverified account by a second sign-up (`sign_up.unverified_reset`).
 *
 * Each row is written once after its change; a write that fails is tried
 * once more and then leaves one `audit_miss` line, and the change and the
 * request's answer stand either way. (The consent grant's row is pinned in
 * ./appConnection.integration.test.ts; the same rows on a real database in
 * ./oauth2.integration.test.ts.)
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

process.env.WEBAPP_URL = 'http://localhost:3000';
process.env.BETTER_AUTH_SECRET = 'test-secret-that-is-at-least-32-chars!!';

const mocks = vi.hoisted(() => ({ client: {} as Record<string, any> }));

vi.mock('@classmoji/database', async () => {
  const { standInClient } = await import('./support/prismaStandIn.ts');
  const client = standInClient(mocks.client);
  return { default: () => client };
});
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
  },
}));

const server = await import('../server.ts');
const client = mocks.client;

const platformRows = () => client.platformAuditLog.create.mock.calls.map(([a]: any[]) => a.data);
let logged: ReturnType<typeof vi.spyOn>;
const misses = () => logged.mock.calls.filter((call: unknown[]) => call[0] === 'audit_miss');

beforeEach(() => {
  vi.clearAllMocks();
  client.platformAuditLog.create.mockImplementation(({ data }: any) => Promise.resolve(data));
  for (const model of [
    'oauthRefreshToken',
    'oauthAccessToken',
    'oauthConsent',
    'legacyOauthAccessToken',
    'legacyOauthConsent',
  ]) {
    client[model].deleteMany.mockResolvedValue({ count: 0 });
  }
  logged = vi.spyOn(console, 'error').mockImplementation(() => {});
});

describe('revokeOAuthGrants: the ended app connections', () => {
  const withGrants = () => {
    client.oauthRefreshToken.deleteMany.mockResolvedValue({ count: 2 });
    client.oauthConsent.deleteMany.mockResolvedValue({ count: 1 });
  };

  it('one row after the deletions, with their counts', async () => {
    withGrants();

    await server.revokeOAuthGrants('user-a', 'password_change', { actorId: 'user-a' });

    expect(platformRows()).toEqual([
      {
        actor_id: 'user-a',
        action: 'oauth_grants.revoke',
        target_type: 'user',
        target_id: 'user-a',
        classroom_id: null,
        data: {
          tool: 'auth:oauth_grants.revoke',
          reason: 'password_change',
          path: null,
          refreshTokens: 2,
          accessTokens: 0,
          consents: 1,
          legacyTokens: 0,
          legacyConsents: 0,
        },
      },
    ]);
    expect(client.platformAuditLog.create.mock.invocationCallOrder[0]).toBeGreaterThan(
      client.oauthConsent.deleteMany.mock.invocationCallOrder[0]
    );
    expect(misses()).toEqual([]);
  });

  it('nothing deleted: no row', async () => {
    await server.revokeOAuthGrants('user-a', 'password_reset');
    expect(client.platformAuditLog.create).not.toHaveBeenCalled();
  });

  it('a row that cannot be written: tried twice, one audit_miss line, no throw', async () => {
    withGrants();
    client.platformAuditLog.create.mockRejectedValue(new Error('database away'));

    await expect(
      server.revokeOAuthGrants('user-a', 'password_reset', { actorId: 'user-a' })
    ).resolves.toBeUndefined();

    expect(client.platformAuditLog.create).toHaveBeenCalledTimes(2);
    expect(misses()).toHaveLength(1);
    expect(JSON.parse(String(misses()[0][1]))).toMatchObject({
      reason: 'platform audit write failed: database away',
      row: { action: 'oauth_grants.revoke', target_id: 'user-a', data: { refreshTokens: 2 } },
    });
  });

  it('a failure the retry gets past: the row is written, nothing logged', async () => {
    withGrants();
    client.platformAuditLog.create.mockRejectedValueOnce(new Error('connection reset'));

    await server.revokeOAuthGrants('user-a', 'password_reset');

    expect(client.platformAuditLog.create).toHaveBeenCalledTimes(2);
    expect(misses()).toEqual([]);
  });

  it('a password reset still goes through when its row cannot be written', async () => {
    withGrants();
    client.platformAuditLog.create.mockRejectedValue(new Error('database away'));

    await expect(
      server.auth.options.emailAndPassword!.onPasswordReset!({ user: { id: 'user-a' } } as any)
    ).resolves.toBeUndefined();

    // The connections were ended all the same.
    expect(client.oauthRefreshToken.deleteMany).toHaveBeenCalledWith({
      where: { userId: 'user-a' },
    });
    expect(misses()).toHaveLength(1);
  });
});

describe('a sign-up for an unverified account: the reset row', () => {
  const unverified = { id: 'user-b', emailVerified: false };
  const signUpAgain = () =>
    server.auth.options.emailAndPassword!.onExistingUserSignUp!({ user: unverified } as any);

  beforeEach(() => {
    client.user.updateMany.mockResolvedValue({ count: 1 });
    client.account.deleteMany.mockResolvedValue({ count: 1 });
    client.session.findMany.mockResolvedValue([]);
  });

  it('one row once the passwords are removed', async () => {
    await signUpAgain();

    expect(platformRows()).toEqual([
      {
        actor_id: null,
        action: 'sign_up.unverified_reset',
        target_type: 'user',
        target_id: 'user-b',
        classroom_id: null,
        data: {
          tool: 'auth:sign_up.unverified_reset',
          path: '/sign-up/email',
          passwordsRemoved: 1,
          sessionsEnded: 0,
          cleared: ['image', 'school_id'],
        },
      },
    ]);
  });

  it('nothing removed (verified meanwhile, or no password): no row', async () => {
    client.user.updateMany.mockResolvedValue({ count: 0 });
    await signUpAgain();
    expect(client.platformAuditLog.create).not.toHaveBeenCalled();
  });

  it('a row that cannot be written: the reset stands, tried twice, one audit_miss line', async () => {
    client.platformAuditLog.create.mockRejectedValue(new Error('database away'));

    await expect(signUpAgain()).resolves.toBeUndefined();

    expect(client.account.deleteMany).toHaveBeenCalledWith({
      where: { user_id: 'user-b', provider_id: 'credential' },
    });
    expect(client.platformAuditLog.create).toHaveBeenCalledTimes(2);
    expect(misses()).toHaveLength(1);
    expect(JSON.parse(String(misses()[0][1]))).toMatchObject({
      row: { action: 'sign_up.unverified_reset', target_id: 'user-b' },
    });
  });
});
