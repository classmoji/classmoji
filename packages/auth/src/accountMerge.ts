/**
 * Merging an empty old account into the one a person is signed in to, so the
 * Github account the old one holds can be used on the current one.
 *
 * How a person gets here: they signed up with Github (or a personal email)
 * first, then made the account their class is on, and "Connect Github" there
 * answers that the Github account belongs to another Classmoji account.
 *
 * The rule, in three steps:
 *
 *   1. Proof. The person signs in to Github again, from the session they are
 *      in. The state of that sign-in is stored (hashed) on a row of their
 *      session, used once, and good for a few minutes. When Github answers,
 *      the row names the Github account that signed in: that row is the
 *      proof. Nothing the browser sends (a username, an id, an email) ever
 *      names the account to merge.
 *   2. Decision. The account that holds that Github account is merged only
 *      when it is empty (`accountContent`), is not the current account, and
 *      the current account has no Github account of its own. Anything else
 *      changes nothing and sends the person to support.
 *   3. Merge, in one transaction, decided again under locks on the Github
 *      account's row and both users' rows: the Github account moves to the
 *      current account, the old account is deleted (its sessions and
 *      password go with it), and one PlatformAuditLog row (`account.merge`)
 *      is written. The proof is deleted by the same transaction whatever it
 *      decides, so it is used once.
 *
 * Lives outside ./server.ts, like ./addressProof.ts, so the rules run against
 * a database without standing up betterAuth.
 */

import { createHash, randomBytes } from 'node:crypto';

import { Prisma, type PrismaClient } from '@classmoji/database/client';
import { equalsIgnoringCase } from '@classmoji/database/text-match';

type Tx = Prisma.TransactionClient;

/** Our Github sign-ins carry this prefix in `state`; better-auth's never do. */
export const MERGE_STATE_PREFIX = 'cmerge.';

/** How long a started Github sign-in may take. */
export const MERGE_STATE_TTL_MS = 10 * 60 * 1000;
/** How long a proof is good for once Github has answered. */
export const MERGE_PROOF_TTL_MS = 10 * 60 * 1000;

/** Where the person started, and so where they are sent back to. */
export type MergeReturnTo = 'settings' | 'picker';

export const MERGE_RETURN_PATHS: Record<MergeReturnTo, string> = {
  settings: '/settings/connections',
  picker: '/select-organization',
};

export const isMergeReturnTo = (value: unknown): value is MergeReturnTo =>
  value === 'settings' || value === 'picker';

/**
 * Why nothing was merged.
 *
 *   no_proof            no proof for this session (none, used, or expired);
 *   not_linked          no Classmoji account holds that Github account;
 *   same_account        the current account holds it already;
 *   current_has_github  the current account has another Github account;
 *   not_empty           the old account holds something that would be lost;
 *   unavailable         the old account may not be merged at all (an admin's,
 *                       or a banned one).
 */
export type MergeRefusal =
  | 'no_proof'
  | 'not_linked'
  | 'same_account'
  | 'current_has_github'
  | 'not_empty'
  | 'unavailable';

const hashState = (state: string) => createHash('sha256').update(state).digest('hex');

// ─── Proof ──────────────────────────────────────────────────────────────────

/**
 * Starts a proof for `sessionId`: returns the `state` to send to Github. An
 * earlier row of the session, proof or not, is replaced.
 */
export async function beginMergeProof(
  prisma: PrismaClient,
  input: { sessionId: string; userId: string; returnTo: MergeReturnTo; now?: Date }
): Promise<string> {
  const now = input.now ?? new Date();
  const state = `${MERGE_STATE_PREFIX}${randomBytes(32).toString('base64url')}`;
  const row = {
    user_id: input.userId,
    state_hash: hashState(state),
    provider_account_id: null,
    return_to: input.returnTo,
    expires_at: new Date(now.getTime() + MERGE_STATE_TTL_MS),
  };
  await prisma.accountMergeProof.upsert({
    where: { session_id: input.sessionId },
    create: { session_id: input.sessionId, ...row },
    update: { ...row, created_at: now },
  });
  return state;
}

/**
 * Takes the `state` Github sent back: it must be the one this session
 * started, not yet used and not expired. It is cleared in the same statement,
 * so it works once. Null when it is not this session's.
 */
export async function claimMergeState(
  prisma: PrismaClient,
  input: { state: string; sessionId: string; userId: string; now?: Date }
): Promise<{ id: string; returnTo: MergeReturnTo } | null> {
  const now = input.now ?? new Date();
  const rows = await prisma.$queryRaw<{ id: string; return_to: string }[]>`
    UPDATE "account_merge_proofs"
       SET "state_hash" = NULL
     WHERE "state_hash" = ${hashState(input.state)}
       AND "session_id" = ${input.sessionId}
       AND "user_id" = ${input.userId}
       AND "expires_at" > ${now}
    RETURNING "id", "return_to"`;
  const row = rows[0];
  if (!row) return null;
  return { id: row.id, returnTo: isMergeReturnTo(row.return_to) ? row.return_to : 'settings' };
}

/** Github answered: the claimed row becomes the proof for that Github account. */
export async function storeMergeProof(
  prisma: PrismaClient,
  input: { id: string; githubAccountId: string; now?: Date }
): Promise<void> {
  const now = input.now ?? new Date();
  await prisma.accountMergeProof.updateMany({
    where: { id: input.id, state_hash: null, provider_account_id: null },
    data: {
      provider_account_id: input.githubAccountId,
      expires_at: new Date(now.getTime() + MERGE_PROOF_TTL_MS),
    },
  });
}

/** The claimed row is dropped: Github did not name an account. */
export async function dropMergeProof(prisma: PrismaClient, id: string): Promise<void> {
  await prisma.accountMergeProof.deleteMany({ where: { id } });
}

// ─── Github ─────────────────────────────────────────────────────────────────

const GITHUB_TIMEOUT_MS = 10_000;

/** Where a person is sent to sign in to Github for a proof. */
export function githubProofUrl(input: {
  clientId: string;
  redirectUri: string;
  state: string;
}): string {
  const url = new URL('https://github.com/login/oauth/authorize');
  url.searchParams.set('client_id', input.clientId);
  url.searchParams.set('redirect_uri', input.redirectUri);
  url.searchParams.set('state', input.state);
  // Github asks which account, every time: the person acts, and can pick
  // another account than the one the browser happens to be signed in to.
  url.searchParams.set('prompt', 'select_account');
  return url.toString();
}

/**
 * The id of the Github account a sign-in's `code` is for, asked of Github
 * itself; null when Github does not name one. The token is used for that one
 * question and never stored.
 */
export async function githubAccountForCode(input: {
  code: string;
  clientId: string;
  clientSecret: string;
  redirectUri: string;
  fetch?: typeof fetch;
}): Promise<string | null> {
  const send = input.fetch ?? fetch;
  try {
    const exchanged = await send('https://github.com/login/oauth/access_token', {
      method: 'POST',
      headers: { accept: 'application/json', 'content-type': 'application/json' },
      body: JSON.stringify({
        client_id: input.clientId,
        client_secret: input.clientSecret,
        code: input.code,
        redirect_uri: input.redirectUri,
      }),
      signal: AbortSignal.timeout(GITHUB_TIMEOUT_MS),
    });
    if (!exchanged.ok) return null;
    const token = ((await exchanged.json()) as { access_token?: unknown } | null)?.access_token;
    if (typeof token !== 'string' || !token) return null;

    const answered = await send('https://api.github.com/user', {
      headers: {
        accept: 'application/vnd.github+json',
        authorization: `Bearer ${token}`,
        'user-agent': 'classmoji',
      },
      signal: AbortSignal.timeout(GITHUB_TIMEOUT_MS),
    });
    if (!answered.ok) return null;
    const id = ((await answered.json()) as { id?: unknown } | null)?.id;
    return typeof id === 'number' && Number.isSafeInteger(id) && id > 0 ? String(id) : null;
  } catch {
    return null;
  }
}

// ─── Is the old account empty? ──────────────────────────────────────────────

/**
 * The rows an account has only because somebody signed in to it. They hold
 * nothing a person made or was given, and go with the account:
 *
 *   sessions.user_id                  its sessions (ended by the merge);
 *   accounts.user_id                  its sign-ins, judged row by row below:
 *                                     only the Github account being moved and
 *                                     a password may be there;
 *   user_activity_days.user_id        the days it was signed in on;
 *   notification_preferences.user_id  made with the defaults the first time
 *                                     the settings page or a notice reads
 *                                     them; an account with no class gets no
 *                                     notice;
 *   account_merge_proofs.user_id      its own unfinished proofs;
 *   survey_responses.user_id          the "how did you hear of us" prompt
 *                                     every account with no class is shown:
 *                                     a skip holds nothing, and an answer
 *                                     moves to the account that stays
 *                                     (carrySurveyAnswers).
 *
 * Every other foreign key to `users` counts: one row and the account is not
 * empty. That includes a key added after this was written, since the keys
 * are read from the database's catalog, not listed here.
 */
export const SIGN_IN_LEFTOVERS: ReadonlySet<string> = new Set([
  'sessions.user_id',
  'accounts.user_id',
  'user_activity_days.user_id',
  'notification_preferences.user_id',
  'account_merge_proofs.user_id',
  'survey_responses.user_id',
]);

/**
 * Columns that hold a user id without a foreign key. A row in any of them
 * counts too.
 */
export const UNKEYED_USER_COLUMNS: readonly (readonly [table: string, column: string])[] = [
  ['import_jobs', 'requested_by'],
  ['media_objects', 'uploaded_by'],
  ['quiz_attempt_events', 'actor_user_id'],
  ['mcp_internal_tokens', 'impersonated_by'],
];

const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** Every foreign key that references `users`, as the database has them. */
export async function userForeignKeys(
  db: Pick<Tx, '$queryRaw'>
): Promise<{ schema: string; table: string; column: string; width: number }[]> {
  return db.$queryRaw`
    SELECT ns.nspname AS "schema",
           cl.relname AS "table",
           att.attname AS "column",
           cardinality(con.conkey)::int AS "width"
      FROM pg_constraint con
      JOIN pg_class cl ON cl.oid = con.conrelid
      JOIN pg_namespace ns ON ns.oid = cl.relnamespace
      JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = con.conkey[1]
     WHERE con.contype = 'f'
       AND con.confrelid = '"users"'::regclass
     ORDER BY 1, 2, 3`;
}

/**
 * What `userId`'s account holds that deleting it would lose, as short names
 * (`table.column`, or a word for a rule of its own); empty when the account
 * is empty. `movingAccountId` is the Github account row that would move.
 *
 * When a relation cannot be judged (a key over several columns, a name that
 * is not a plain identifier), the account counts as not empty.
 */
export async function accountContent(
  db: Tx,
  userId: string,
  movingAccountId: string,
  now: Date = new Date()
): Promise<string[]> {
  const found: string[] = [];
  const user = await db.user.findUnique({
    where: { id: userId },
    select: { email: true, stripe_customer_id: true },
  });
  if (!user) return ['user'];
  if (user.stripe_customer_id) found.push('billing');

  // Sign-ins: only the Github account that moves, and a password.
  const otherSignIns = await db.account.count({
    where: { user_id: userId, id: { not: movingAccountId }, provider_id: { not: 'credential' } },
  });
  if (otherSignIns > 0) found.push('accounts');

  // Classes waiting for the address: an invitation finds a person by it.
  if (user.email) {
    const email = equalsIgnoringCase(user.email);
    if (await db.classroomInvite.count({ where: { school_email: email }, take: 1 })) {
      found.push('classroom_invites');
    }
    if (await db.staffInvite.count({ where: { email, expires_at: { gt: now } }, take: 1 })) {
      found.push('staff_invites');
    }
  }

  const checks: Prisma.Sql[] = [];
  const keys = await userForeignKeys(db);
  // Fewer keys than the schema has ever had means the catalog was not read.
  if (keys.length < 40) found.push('catalog');
  for (const key of keys) {
    const name = `${key.table}.${key.column}`;
    if (SIGN_IN_LEFTOVERS.has(name)) continue;
    if (
      key.width !== 1 ||
      ![key.schema, key.table, key.column].every(part => IDENTIFIER.test(part))
    ) {
      found.push(name);
      continue;
    }
    checks.push(Prisma.sql`
      SELECT ${name} AS "relation"
       WHERE EXISTS (SELECT 1 FROM ${Prisma.raw(`"${key.schema}"."${key.table}"`)}
                      WHERE ${Prisma.raw(`"${key.column}"`)} = ${userId})`);
  }
  for (const [table, column] of UNKEYED_USER_COLUMNS) {
    checks.push(Prisma.sql`
      SELECT ${`${table}.${column}`} AS "relation"
       WHERE EXISTS (SELECT 1 FROM ${Prisma.raw(`"${table}"`)}
                      WHERE ${Prisma.raw(`"${column}"`)} = ${userId})`);
  }
  // Pages and decks it edited since their last push name it in a list.
  checks.push(Prisma.sql`
    SELECT 'collab_docs.editors' AS "relation"
     WHERE EXISTS (SELECT 1 FROM "collab_docs"
                    WHERE "editors" @> ${JSON.stringify([{ userId }])}::jsonb)`);
  const rows = await db.$queryRaw<{ relation: string }[]>(Prisma.join(checks, ' UNION ALL '));
  for (const row of rows) found.push(row.relation);
  return found;
}

// ─── Decision ───────────────────────────────────────────────────────────────

export interface MergeRules {
  /** Platform admins' user ids (PLATFORM_ADMIN_USER_IDS). */
  adminIds: readonly string[];
  /** Whether a `users.role` value is an admin's. */
  isAdminRole: (role: unknown) => boolean;
}

interface MergePlan {
  account: { id: string; username: string | null; image: string | null };
  oldUser: { id: string; email: string | null; name: string | null; created_at: Date };
  /** The old account's other sign-ins that go with it (a password). */
  signInsRemoved: number;
}

type MergeDecision =
  | ({ ok: true } & MergePlan)
  | { ok: false; reason: MergeRefusal; content?: string[]; otherUserId?: string };

/** What merging the holder of Github account `githubAccountId` into `userId` would do. */
async function decideMerge(
  db: Tx,
  input: { userId: string; githubAccountId: string; now: Date },
  rules: MergeRules
): Promise<MergeDecision> {
  const refuse = (
    reason: MergeRefusal,
    extra: { content?: string[]; otherUserId?: string } = {}
  ): MergeDecision => ({ ok: false, reason, ...extra });

  const account = await db.account.findUnique({
    where: {
      provider_id_account_id: { provider_id: 'github', account_id: input.githubAccountId },
    },
    select: { id: true, user_id: true, username: true, image: true },
  });
  if (!account) return refuse('not_linked');
  if (account.user_id === input.userId) return refuse('same_account');
  const otherUserId = account.user_id;

  const ownGithub = await db.account.count({
    where: { user_id: input.userId, provider_id: 'github' },
  });
  if (ownGithub > 0) return refuse('current_has_github', { otherUserId });

  const oldUser = await db.user.findUnique({
    where: { id: account.user_id },
    select: { id: true, email: true, name: true, created_at: true, role: true, banned: true },
  });
  if (!oldUser) return refuse('unavailable', { otherUserId });
  if (oldUser.banned || rules.isAdminRole(oldUser.role) || rules.adminIds.includes(oldUser.id)) {
    return refuse('unavailable', { otherUserId });
  }

  const content = await accountContent(db, oldUser.id, account.id, input.now);
  if (content.length > 0) return refuse('not_empty', { content, otherUserId });

  const signInsRemoved = await db.account.count({
    where: { user_id: oldUser.id, id: { not: account.id } },
  });
  return {
    ok: true,
    account: { id: account.id, username: account.username, image: account.image },
    oldUser: {
      id: oldUser.id,
      email: oldUser.email,
      name: oldUser.name,
      created_at: oldUser.created_at,
    },
    signInsRemoved,
  };
}

// ─── Preview ────────────────────────────────────────────────────────────────

export type MergePreview =
  | {
      status: 'ready';
      /** The Github username the old account signs in with. */
      github: string | null;
      /** The account that would be deleted, as the person who proved it is theirs may see it. */
      oldAccount: { email: string | null; name: string | null; createdAt: string };
      expiresAt: string;
    }
  | { status: 'refused'; reason: MergeRefusal };

/**
 * What a confirm would do for this session's proof, without changing
 * anything. The old account's details are returned only when the merge would
 * go ahead: the proof is a sign-in to that account.
 */
export async function previewMerge(
  prisma: PrismaClient,
  input: { sessionId: string; userId: string; now?: Date },
  rules: MergeRules
): Promise<MergePreview> {
  const now = input.now ?? new Date();
  const proof = await prisma.accountMergeProof.findFirst({
    where: {
      session_id: input.sessionId,
      user_id: input.userId,
      provider_account_id: { not: null },
      expires_at: { gt: now },
    },
    select: { provider_account_id: true, expires_at: true },
  });
  const githubAccountId = proof?.provider_account_id;
  if (!proof || !githubAccountId) return { status: 'refused', reason: 'no_proof' };

  const decision = await prisma.$transaction(
    tx => decideMerge(tx, { userId: input.userId, githubAccountId, now }, rules),
    { timeout: 20_000 }
  );
  if (!decision.ok) return { status: 'refused', reason: decision.reason };
  return {
    status: 'ready',
    github: decision.account.username,
    oldAccount: {
      email: decision.oldUser.email,
      name: decision.oldUser.name,
      createdAt: decision.oldUser.created_at.toISOString(),
    },
    expiresAt: proof.expires_at.toISOString(),
  };
}

// ─── Merge ──────────────────────────────────────────────────────────────────

export type MergeResult =
  | {
      merged: true;
      oldUserId: string;
      github: string | null;
      /** "View as" sessions of the old account that ended, for the caller to record. */
      viewAs: { id: string; impersonatedBy: string | null; expires_at: Date }[];
    }
  | { merged: false; reason: MergeRefusal };

/**
 * Uses this session's proof, once, and merges when the rule allows it.
 *
 * One transaction. The proof is deleted first, by a statement that returns
 * it, so of two requests at once only one holds it; the transaction commits
 * that deletion whatever it decides (an error rolls everything back, the
 * proof's use included, and nothing is changed). Then the Github account's row and both
 * users' rows are locked (users in id order) and the decision is made again:
 * a row that references the old account cannot be added while its row is
 * locked. A refusal changes nothing else and writes one `account.merge.refused`
 * row; a merge writes `account.merge`.
 */
/**
 * The old account's answers to the sign-up survey go to the account that
 * stays, for each question that account has not answered itself (a skip is
 * not an answer, and gives way). What is left goes with the old account.
 */
async function carrySurveyAnswers(tx: Tx, oldUserId: string, userId: string): Promise<number> {
  await tx.$executeRaw`
    DELETE FROM "survey_responses" mine
     WHERE mine."user_id" = ${userId} AND mine."answer" = 'skipped'
       AND EXISTS (SELECT 1 FROM "survey_responses" theirs
                    WHERE theirs."user_id" = ${oldUserId}
                      AND theirs."question_key" = mine."question_key"
                      AND theirs."answer" <> 'skipped')`;
  return tx.$executeRaw`
    UPDATE "survey_responses" theirs SET "user_id" = ${userId}
     WHERE theirs."user_id" = ${oldUserId} AND theirs."answer" <> 'skipped'
       AND NOT EXISTS (SELECT 1 FROM "survey_responses" mine
                        WHERE mine."user_id" = ${userId}
                          AND mine."question_key" = theirs."question_key")`;
}

export async function applyMerge(
  prisma: PrismaClient,
  input: { sessionId: string; userId: string; path?: string | null; now?: Date },
  rules: MergeRules
): Promise<MergeResult> {
  const now = input.now ?? new Date();
  return prisma.$transaction(
    async tx => {
      const used = await tx.$queryRaw<{ provider_account_id: string | null }[]>`
        DELETE FROM "account_merge_proofs"
         WHERE "session_id" = ${input.sessionId}
           AND "user_id" = ${input.userId}
           AND "provider_account_id" IS NOT NULL
           AND "expires_at" > ${now}
        RETURNING "provider_account_id"`;
      const githubAccountId = used[0]?.provider_account_id;
      if (!githubAccountId) return { merged: false, reason: 'no_proof' } as const;

      const locked = await tx.$queryRaw<{ user_id: string }[]>`
        SELECT "user_id" FROM "accounts"
         WHERE "provider_id" = 'github' AND "account_id" = ${githubAccountId}
           FOR UPDATE`;
      const userIds = [input.userId, ...locked.map(row => row.user_id)];
      await tx.$queryRaw`
        SELECT "id" FROM "users" WHERE "id" IN (${Prisma.join(userIds)}) ORDER BY "id" FOR UPDATE`;

      const audit = (action: string, data: Prisma.InputJsonObject) =>
        tx.platformAuditLog.create({
          data: {
            actor_id: input.userId,
            action,
            target_type: 'user',
            target_id: input.userId,
            classroom_id: null,
            data: {
              tool: 'web:account.merge',
              provider: 'github',
              path: input.path ?? null,
              ...data,
            },
          },
        });

      const decision = await decideMerge(tx, { userId: input.userId, githubAccountId, now }, rules);
      if (!decision.ok) {
        await audit('account.merge.refused', {
          reason: decision.reason,
          provider_account_id: githubAccountId,
          // The account the Github account is on, when there is one.
          other_user_id: decision.otherUserId ?? null,
          // Which relations held rows, never the rows.
          ...(decision.content ? { content: decision.content.slice(0, 20) } : {}),
        });
        return { merged: false, reason: decision.reason } as const;
      }
      const { account, oldUser } = decision;
      // The account judged must be one whose row is locked: a Github account
      // connected between the lock and the decision is not.
      if (!locked.some(row => row.user_id === oldUser.id)) {
        throw new Error('account merge: the Github account changed hands meanwhile');
      }

      const sessions = await tx.session.findMany({
        where: { user_id: oldUser.id },
        select: { id: true, impersonatedBy: true, expires_at: true },
      });

      // The move names the old owner, so it changes nothing unless the row is
      // still the one judged.
      const moved = await tx.account.updateMany({
        where: { id: account.id, user_id: oldUser.id },
        data: { user_id: input.userId },
      });
      if (moved.count !== 1) throw new Error('account merge: the Github account moved meanwhile');
      // The displayed avatar is the Github one.
      if (account.image) {
        await tx.user.update({ where: { id: input.userId }, data: { image: account.image } });
      }
      // Its sessions, password and sign-in leftovers go with it (cascades); a
      // row anywhere else would have refused the merge above, and a key that
      // restricts refuses the delete.
      const surveyAnswersMoved = await carrySurveyAnswers(tx, oldUser.id, input.userId);
      await tx.session.deleteMany({ where: { user_id: oldUser.id } });
      await tx.user.delete({ where: { id: oldUser.id } });

      await audit('account.merge', {
        deleted_user_id: oldUser.id,
        provider_account_id: githubAccountId,
        sessions_ended: sessions.length,
        sign_ins_removed: decision.signInsRemoved,
        survey_answers_moved: surveyAnswersMoved,
      });
      return {
        merged: true,
        oldUserId: oldUser.id,
        github: account.username,
        viewAs: sessions.filter(session => session.impersonatedBy),
      } as const;
    },
    { timeout: 20_000 }
  );
}
