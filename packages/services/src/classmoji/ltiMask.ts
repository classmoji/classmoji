/**
 * How a Classmoji account is shown to the LMS side of a Classmoji-accounts
 * link (the link screen, the Join screen, the notices, the account menu of a
 * launch): its git login when it has one, else its address cut to its first
 * two letters and its domain (`ti…@dartmouth.edu`). The one function every
 * such surface reads, so none shows more of an account than the others.
 */

/** The masked form of an address: its first two letters, an ellipsis, and its domain. */
export function maskAddress(address: string | null | undefined): string | null {
  const value = (address ?? '').trim();
  const at = value.lastIndexOf('@');
  if (at <= 0 || at === value.length - 1) return null;
  const local = value.slice(0, at);
  const domain = value.slice(at + 1);
  return `${Array.from(local).slice(0, 2).join('')}…@${domain}`;
}

/**
 * An account as the LMS side sees it: `login` (its Github or Gitlab
 * username) when it has one, else its masked address, else "a Classmoji
 * account".
 */
export function maskAccount(account: { login?: string | null; email?: string | null }): string {
  const login = account.login?.trim();
  if (login) return login;
  return maskAddress(account.email) ?? 'a Classmoji account';
}

/** The git logins an account holds, Github first (the order `maskAccount` reads). */
export const MASK_LOGIN_PROVIDERS = ['github', 'gitlab'] as const;

/** The login `maskAccount` shows, from an account's sign-in Accounts (Github first). */
export function maskLogin(
  accounts: { provider_id: string; username: string | null }[]
): string | null {
  for (const provider of MASK_LOGIN_PROVIDERS) {
    const username = accounts.find(a => a.provider_id === provider)?.username?.trim();
    if (username) return username;
  }
  return null;
}
