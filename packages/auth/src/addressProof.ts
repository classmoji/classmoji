/**
 * What an emailed code does to the account its address is on.
 *
 * `users.email` can hold an address nobody has confirmed yet: a provider
 * reported it, or a sign-up typed it. An emailed code (to verify the address
 * or reset a password) decides which account the address belongs with. Entered
 * from a session of the account itself, nothing here applies. Otherwise:
 *
 *   a way in   the address on it                               outcome
 *   none       verified, or never signed in with               stays
 *   none       unverified, signed in before                    cleared
 *   git        verified, and the account was used              stays
 *   git        otherwise, and the account holds a class        moved
 *   git        otherwise                                       released
 *   LMS        verified                                        stays
 *   LMS        otherwise                                       moved
 *
 * The way in is one that needs no address: a Github or Gitlab account, or an
 * LMS login whose launches open the account. An account with both follows the
 * LMS rows: a linked login's address was proven when it was linked. An
 * account an LMS launch made has no address, so nothing here reaches it.
 *
 *   stays     nothing changes;
 *   cleared   the address stays, since nothing else opens the account, and the
 *             earlier password, sessions and app connections go;
 *   moved     the address goes to a new account. The class stays on this one,
 *             and so does what opens it: a role is given to a Github or
 *             Gitlab user or an LMS login, not to an address;
 *   released  as moved, and the sign-ins go too, so that the git account can be
 *             connected to the new account.
 *
 * So no account that holds a class is left without a way to sign in.
 */

import type { Prisma, PrismaClient } from '@classmoji/database/client';
import { burnPendingAddressCodes } from '@classmoji/services/address-code';
import { bumpSessionEpoch } from '@classmoji/services/session-epoch';

const GIT_PROVIDERS = ['github', 'gitlab'];
/** The accounts of an LMS login: one an LMS launch made, and one linked to it. */
const LMS_PROVIDERS = ['lti', 'lti-linked'];
/** The accounts a person signs in with (the LMS logins and the repo accounts are none). */
export const SIGN_IN_PROVIDERS: ReadonlySet<string> = new Set(['credential', ...GIT_PROVIDERS]);

type GitProvider = 'github' | 'gitlab';

/** What a move does in its own transaction (`applyProvenAddress`). */
export type OnMove = (
  tx: Prisma.TransactionClient,
  moved: { newUserId: string; classesWith: GitProvider | null }
) => Promise<void>;

export type AddressOutcome = 'stays' | 'cleared' | 'moved' | 'released';

const one = { take: 1, select: { id: true } } as const;
const runsAClass = { classrooms: { some: {} } };

/** The account `email` is on, and what a code entered for it does; null when there is none. */
export async function addressOutcome(
  db: Pick<PrismaClient, 'user'>,
  email: string
): Promise<{
  id: string;
  outcome: AddressOutcome;
  /** The git provider that opens the account's classes, when it has any. */
  classesWith: GitProvider | null;
} | null> {
  const user = await db.user.findUnique({
    where: { email },
    include: {
      accounts: { where: { provider_id: { in: [...SIGN_IN_PROVIDERS, ...LMS_PROVIDERS] } } },
      // A classroom an LMS login opens it in, its linked account since removed.
      lti_classroom_identities: one,
      classroom_memberships: one,
      git_repos: one,
      classrooms_created: one,
      classrooms_plan_owned: one,
      gitlab_connection: { select: { git_organizations: { ...one, where: runsAClass } } },
    },
  });
  if (!user) return null;
  // A placeholder with no username is one no Github sign-in can claim.
  const git = user.accounts.filter(
    a =>
      GIT_PROVIDERS.includes(a.provider_id) &&
      (a.username || !a.account_id.startsWith('unresolved:'))
  );
  const hasGit = git.length > 0;
  const classesWith: GitProvider | null =
    !hasGit || user.classroom_memberships.length === 0
      ? null
      : git.some(a => a.provider_id === 'github')
        ? 'github'
        : 'gitlab';
  const hasLms =
    user.lti_classroom_identities.length > 0 ||
    user.accounts.some(a => LMS_PROVIDERS.includes(a.provider_id));
  const answer = (outcome: AddressOutcome) => ({ id: user.id, outcome, classesWith });
  if (hasLms) return answer(user.emailVerified ? 'stays' : 'moved');

  const signedIn = Boolean(
    user.first_sign_in_at || user.last_seen_at || user.onboarding_completed_at
  );
  if (!hasGit) return answer(signedIn && !user.emailVerified ? 'cleared' : 'stays');

  const used =
    signedIn ||
    user.stripe_customer_id ||
    user.accounts.some(
      a => a.provider_id === 'credential' || a.access_token || a.access_token_expires_at
    );
  if (user.emailVerified && used) return answer('stays');

  const holds =
    user.stripe_customer_id ||
    [
      user.classroom_memberships,
      user.git_repos,
      user.classrooms_created,
      user.classrooms_plan_owned,
      user.gitlab_connection?.git_organizations ?? [],
    ].some(rows => rows.length > 0);
  return answer(holds ? 'moved' : 'released');
}

/**
 * Applies the outcome in one transaction, decided again under a lock on the
 * account's row, so two at once apply it once. Null when nothing changes.
 * An account it changes is read again from its rows everywhere (its session
 * epoch), and its pending address codes go. `onMove`: nothing but a move or a
 * release is applied, and it runs in the same transaction, given the new
 * account's id; when it throws, nothing changes. `viewAs`: the "View as" sessions ended, for the
 * caller to record, with the name the account had.
 */
export async function applyProvenAddress(
  prisma: PrismaClient,
  email: string,
  role: string,
  onMove?: OnMove
) {
  return prisma.$transaction(async tx => {
    await tx.$queryRaw`SELECT "id" FROM "users" WHERE "email" = ${email} FOR UPDATE`;
    const found = await addressOutcome(tx, email);
    if (!found || found.outcome === 'stays') return null;
    const { id, outcome, classesWith } = found;
    if (onMove && outcome === 'cleared') return null;

    let signInsRemoved = 0;
    let appConnectionsRemoved = 0;
    let sessions: { id: string; impersonatedBy: string | null; expires_at: Date }[] = [];
    if (outcome !== 'moved') {
      const signIns = { user_id: id, provider_id: { in: [...SIGN_IN_PROVIDERS] } };
      signInsRemoved = (await tx.account.deleteMany({ where: signIns })).count;
      await tx.oauthRefreshToken.deleteMany({ where: { userId: id } });
      await tx.oauthAccessToken.deleteMany({ where: { userId: id } });
      // One consent per connected app.
      const consents = await tx.oauthConsent.deleteMany({ where: { userId: id } });
      const gitlab = await tx.gitLabConnection.deleteMany({
        where: { user_id: id, git_organizations: { none: runsAClass } },
      });
      appConnectionsRemoved = consents.count + gitlab.count;
      await tx.mcpInternalToken.deleteMany({ where: { user_id: id } });
      sessions = await tx.session.findMany({
        where: { user_id: id },
        select: { id: true, impersonatedBy: true, expires_at: true },
      });
      await tx.session.deleteMany({ where: { user_id: id } });
    }
    await bumpSessionEpoch(id, tx);
    await burnPendingAddressCodes(id, tx);
    const { name } = await tx.user.findUniqueOrThrow({ where: { id }, select: { name: true } });
    let newUserId: string | null = null;
    if (outcome === 'cleared') {
      // As new: registration asks for the name, and a second code finds an
      // account never signed in to, which stays.
      const profile = { name: null, image: null, school_id: null };
      const use = { first_sign_in_at: null, last_seen_at: null, onboarding_completed_at: null };
      await tx.user.update({ where: { id }, data: { ...profile, ...use } });
    } else {
      await tx.user.update({ where: { id }, data: { email: null, emailVerified: false } });
      newUserId = (await tx.user.create({ data: { email, role }, select: { id: true } })).id;
      await onMove?.(tx, { newUserId, classesWith });
    }
    return {
      id,
      name,
      changes: {
        outcome,
        newUserId,
        signInsRemoved,
        appConnectionsRemoved,
        sessionsEnded: sessions.length,
      },
      viewAs: sessions.filter(session => session.impersonatedBy),
    };
  });
}
