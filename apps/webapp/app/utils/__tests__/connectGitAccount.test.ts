/**
 * A failed Github connect comes back marked `connect=github`: Gitlab's
 * refusals carry the same error codes, and only a Github account that is on
 * another Classmoji account gets the merge offer.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const linkSocial = vi.hoisted(() => vi.fn());
vi.mock('@classmoji/auth/client', () => ({ authClient: { linkSocial } }));

const { connectDefaultGitlab, connectGithub, isGithubConnectError } =
  await import('../connectGitAccount');

const CODE = 'account_already_linked_to_different_user';

beforeEach(() => vi.clearAllMocks());

describe('connectGithub', () => {
  it.each([
    ['/settings/connections', '/settings/connections?connect=github'],
    ['/join/abc?step=2', '/join/abc?step=2&connect=github'],
  ])('marks where a failure comes back to: %s', async (callbackURL, errorCallbackURL) => {
    await connectGithub(callbackURL);
    expect(linkSocial).toHaveBeenCalledExactlyOnceWith({
      provider: 'github',
      callbackURL,
      errorCallbackURL,
    });
  });

  it('leaves a Gitlab failure unmarked', async () => {
    await connectDefaultGitlab('/settings/connections');
    expect(linkSocial.mock.calls[0]![0].errorCallbackURL).toBe('/settings/connections');
  });
});

describe('isGithubConnectError', () => {
  const is = (query: string) => isGithubConnectError(new URLSearchParams(query), CODE);

  it('is true only for that error from a Github connect', () => {
    expect(is(`connect=github&error=${CODE}`)).toBe(true);
    // Gitlab's connect answers with the same code.
    expect(is(`error=${CODE}`)).toBe(false);
    expect(is(`connect=gitlab&error=${CODE}`)).toBe(false);
    expect(is('connect=github&error=unable_to_link_account')).toBe(false);
    expect(is('connect=github')).toBe(false);
  });
});
