/**
 * Leaving an organization on Github is two calls: a member is removed at
 * `/members`, and an open invitation is cancelled at `/memberships`.
 */
import { expect, it, vi } from 'vitest';
import { GitHubProvider } from '../GitHubProvider.ts';

const providerWith = (request: ReturnType<typeof vi.fn>) => {
  const provider = new GitHubProvider('1');
  (provider as unknown as { _octokit: unknown })._octokit = { request };
  return provider;
};

it('withdraws an open invitation', async () => {
  const request = vi.fn(async () => ({}));
  await providerWith(request).withdrawOrganizationInvitation('org', 'ada');
  expect(request).toHaveBeenCalledExactlyOnceWith('DELETE /orgs/{org}/memberships/{username}', {
    org: 'org',
    username: 'ada',
  });
});

it('removes a member', async () => {
  const request = vi.fn(async () => ({}));
  await providerWith(request).removeFromOrganization('org', 'ada');
  expect(request).toHaveBeenCalledExactlyOnceWith('DELETE /orgs/{org}/members/{username}', {
    org: 'org',
    username: 'ada',
  });
});

it('says where someone stands, and at which role', async () => {
  const answer = (data: object) => providerWith(vi.fn(async () => ({ data })));
  const pendingOwner = answer({ state: 'pending', role: 'admin' });
  expect(await pendingOwner.orgMembership('org', 'ada')).toEqual({
    state: 'pending',
    role: 'admin',
  });
  expect(await pendingOwner.orgMembershipState('org', 'ada')).toBe('pending');
  expect(await answer({ state: 'active', role: 'member' }).orgMembershipState('org', 'a')).toBe(
    'active'
  );

  const nobody = providerWith(
    vi.fn(async () => {
      throw Object.assign(new Error('Not Found'), { status: 404 });
    })
  );
  expect(await nobody.orgMembership('org', 'ada')).toBeNull();
  expect(await nobody.orgMembershipState('org', 'ada')).toBe('none');
});
