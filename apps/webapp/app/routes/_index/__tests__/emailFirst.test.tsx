/**
 * The order of the sign-in options: Github first as a rule, email first for a
 * visitor from an invite to a class whose students need no git account
 * (`?email_first=1`, set by `join.$code`). Every option stays either way.
 */
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

vi.mock('@classmoji/auth/client', () => ({ authClient: {} }));
vi.mock('~/components', () => ({ Emoji: () => null, BackNavLink: () => null }));
vi.mock('~/utils/sentry.client', () => ({ captureHandledError: vi.fn() }));

const { default: SignInPage } = await import('../SignInPage');

const page = (emailFirst?: boolean) =>
  renderToStaticMarkup(
    <SignInPage
      handleGitHubLogin={async () => {}}
      callbackURL="/join/abc"
      gitlabSignIn={<button type="button">Continue with Gitlab</button>}
      emailFirst={emailFirst}
    />
  );
const order = (html: string) =>
  ['email', 'Github', 'Gitlab'].sort(
    (a, b) => html.indexOf(`Continue with ${a}`) - html.indexOf(`Continue with ${b}`)
  );

describe('the sign-in options', () => {
  it('lead with Github on a plain visit', () => {
    expect(order(page())).toEqual(['Github', 'Gitlab', 'email']);
    expect(page()).toContain('Use the account your class runs on.');
  });

  it('lead with email from an invite to a class that needs no git account', () => {
    const html = page(true);
    expect(order(html)).toEqual(['email', 'Github', 'Gitlab']);
    expect(html).toContain('need a Github account');
  });
});
