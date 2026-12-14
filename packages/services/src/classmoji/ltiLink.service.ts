/**
 * Linking an LMS identity to a Classmoji account (a Classmoji-accounts
 * classroom on a `canvas` platform): the link screen's state, its code and
 * confirm, the Join screen, and the notices of a new link.
 *
 * The link state: a row under the LTI prefix (kind `link`, 30 minutes) holding
 * the rest of the launch (its claims, course link, classroom and LMS user
 * key) and, as the flow goes, the user a `link` code was sent to and the user
 * whose code was verified. It is bound to the browser by a nonce, kept in a
 * `__Host-` cookie with the state's id (`<state id>.<nonce>`, Lax, so it
 * survives the Github or Gitlab round trip).
 *
 * The link session: a sign-in that names the link screen of the state the
 * cookie holds gets its session row stamped (`linkStamp`): the classroom,
 * course link and LMS user key of the state, an HMAC of the nonce
 * (`lti_link_nonce`), and the state's expiry. Every session reader refuses a
 * stamped row (`liveConfinedSession` answers null for it, and better-auth's
 * confined rules reach only `/get-session`, which answers no session, and
 * `/sign-out`); only this flow's endpoints read it, through `linkSessionUser`.
 *
 * Every step that links or enrols runs the launch's branches again
 * (`linkStillLeads`, a fresh `decideLaunch` that must still lead to the link
 * screen of the same course link), and the confirm's enrolment checks them
 * once more under the launch's locks (`openLaunch` with `pairWith`).
 *
 * This flow links accounts that are already set up (an address, verified).
 * An account with unfinished registration is told to finish it first; none is
 * made here (better-auth's `user.create.before` refuses a new user on a link
 * sign-in).
 */

import { randomBytes } from 'node:crypto';
import { tasks } from '@trigger.dev/sdk';
import getPrisma from '@classmoji/database';
import { reportError } from '@classmoji/utils/error-report';
import { checkAddressCode, sendAddressCode } from './addressCode.service.ts';
import { recordForActor } from './audit.service.ts';
import { linkNoticeEmail } from './authEmail.service.ts';
import type { LaunchClaims } from './ltiClaims.ts';
import {
  decideLaunch,
  dropState,
  hitLimit,
  ltiHmac,
  openLaunch,
  readState,
  rewriteState,
  storeState,
  type OpenedSession,
  type OpenRefusal,
} from './ltiLaunch.service.ts';
import { maskAccount, maskAddress, maskLogin, MASK_LOGIN_PROVIDERS } from './ltiMask.ts';

type Db = ReturnType<typeof getPrisma>;

/** The link state's lifetime (and its cookie's, and a link session's at most). */
export const LINK_STATE_TTL_MS = 30 * 60 * 1000;

/** The link state's data. */
export interface LinkState extends Record<string, unknown> {
  claims: LaunchClaims;
  linkId: string;
  classroomId: string;
  userKey: string;
  /** When the state ends (ms since the epoch): a link session ends with it. */
  expiresAt: number;
  /** The user a `link` code was last sent to, and the address it went to. */
  codeUserId?: string;
  codeAddress?: string;
  /** The user whose `link` code was verified: only they may confirm. */
  verifiedUserId?: string;
}

const STATE_ID_RE = /^[A-Za-z0-9_-]{32}$/;
const NONCE_RE = /^[A-Za-z0-9_-]{43}$/;

/** The link cookie's value for a state: `<state id>.<nonce>`. */
export const linkCookieValue = (stateId: string, nonce: string) => `${stateId}.${nonce}`;

/** A link cookie's state id and nonce, or null when it is not one. */
export function parseLinkCookie(
  value: string | null | undefined
): { stateId: string; nonce: string } | null {
  if (!value) return null;
  const [stateId, nonce, extra] = value.split('.');
  if (extra !== undefined || !stateId || !nonce) return null;
  if (!STATE_ID_RE.test(stateId) || !NONCE_RE.test(nonce)) return null;
  return { stateId, nonce };
}

/** What a link session's row stores of the nonce (never the nonce itself). */
export const linkSessionMark = (nonce: string) => ltiHmac('link-session', nonce);

/** The binding a state's `link` codes are made under: that state and its browser only. */
const codeBinding = (stateId: string, nonce: string) => ltiHmac('link-code', stateId, nonce);

/** Starts a link state for a launch the link screen answers. */
export async function startLink(
  claims: LaunchClaims,
  { linkId, classroomId, userKey }: { linkId: string; classroomId: string; userKey: string },
  db: Db = getPrisma()
): Promise<{ stateId: string; nonce: string; expiresAt: Date }> {
  const nonce = randomBytes(32).toString('base64url');
  const expiresAt = Date.now() + LINK_STATE_TTL_MS;
  const data: LinkState = { claims, linkId, classroomId, userKey, expiresAt };
  const stateId = await storeState('link', data, nonce, LINK_STATE_TTL_MS, db);
  return { stateId, nonce, expiresAt: new Date(expiresAt) };
}

/** The link state a browser's cookie holds, or null. */
export async function readLink(
  stateId: string,
  nonce: string,
  db: Db = getPrisma()
): Promise<LinkState | null> {
  const data = await readState<LinkState>('link', stateId, nonce, { consume: false }, db);
  if (!data || typeof data.expiresAt !== 'number' || data.expiresAt <= Date.now()) return null;
  return data;
}

/** Whether a session row is a link session (by id or by token). */
export async function isLinkSession(
  where: { id: string } | { token: string },
  db: Db = getPrisma()
): Promise<boolean> {
  const row = await db.session.findUnique({ where, select: { lti_link_nonce: true } });
  return Boolean(row?.lti_link_nonce);
}

/** Ends a link state and every link session stamped with its nonce. */
export async function endLink(stateId: string, nonce: string, db: Db = getPrisma()) {
  await dropState('link', stateId, db);
  await db.session.deleteMany({ where: { lti_link_nonce: linkSessionMark(nonce) } });
}

/**
 * The stamp a sign-in's new session gets when it names the link screen of
 * the state the browser's cookie holds (`session.create.before`), or null.
 */
export async function linkStamp(
  stateId: string,
  nonce: string,
  db: Db = getPrisma()
): Promise<{
  lti_classroom_id: string;
  lti_course_link_id: string;
  lti_user_key: string;
  lti_link_nonce: string;
  expiresAt: Date;
} | null> {
  const state = await readLink(stateId, nonce, db);
  if (!state) return null;
  return {
    lti_classroom_id: state.classroomId,
    lti_course_link_id: state.linkId,
    lti_user_key: state.userKey,
    lti_link_nonce: linkSessionMark(nonce),
    expiresAt: new Date(state.expiresAt),
  };
}

/**
 * The user of the browser's link session for this state: the row the token
 * names, live, not View as, stamped with this state's nonce and classroom.
 * Null otherwise (no session, a full or confined one, another state's).
 */
export async function linkSessionUser(
  token: string | null,
  state: LinkState,
  nonce: string,
  db: Db = getPrisma()
): Promise<string | null> {
  if (!token) return null;
  const row = await db.session.findUnique({
    where: { token },
    select: {
      user_id: true,
      expires_at: true,
      impersonatedBy: true,
      lti_classroom_id: true,
      lti_course_link_id: true,
      lti_user_key: true,
      lti_link_nonce: true,
    },
  });
  if (
    !row ||
    row.expires_at <= new Date() ||
    row.impersonatedBy ||
    row.lti_link_nonce !== linkSessionMark(nonce) ||
    row.lti_classroom_id !== state.classroomId ||
    row.lti_course_link_id !== state.linkId ||
    row.lti_user_key !== state.userKey
  ) {
    return null;
  }
  return row.user_id;
}

/**
 * Whether the launch still leads to this state's link screen: its branches
 * run again, signed out (the platform's kind, the platform, install or link
 * switched off, unapproved or unbound, the replay check, the rollout list,
 * the classroom closed, the mode, a block on the key), and the key pairs with
 * no one there yet.
 */
export async function linkStillLeads(state: LinkState, db: Db = getPrisma()): Promise<boolean> {
  const outcome = await decideLaunch(
    state.claims,
    { userId: null, confined: false, viewingAs: false },
    db
  );
  return (
    outcome.kind === 'link' &&
    outcome.linkId === state.linkId &&
    outcome.classroomId === state.classroomId &&
    outcome.userKey === state.userKey
  );
}

export type LinkRefusal =
  | 'expired'
  | 'not_signed_in'
  | 'launch_only'
  | 'unfinished'
  | 'other_identity'
  | 'blocked'
  | 'not_verified'
  | 'send_limit'
  | 'wrong_code'
  | 'too_many_tries'
  | OpenRefusal;

export const LINK_REFUSAL_MESSAGES: Record<LinkRefusal, string> = {
  expired: 'This link has expired. Open the class from Canvas again.',
  not_signed_in: 'Sign in to your Classmoji account to link it.',
  launch_only: "This account can't be linked. Sign in to your own Classmoji account.",
  unfinished:
    'Finish setting up this Classmoji account first (sign in at Classmoji), then open the class from Canvas again.',
  other_identity: 'This account is already linked to another LMS account in this class.',
  blocked: 'Ask your instructor to add you back to this class.',
  not_verified: 'Enter the code we sent first.',
  send_limit: 'Too many codes requested. Try again later.',
  wrong_code: 'Invalid or expired code. Try resending.',
  too_many_tries: 'Too many tries. Try again later.',
  not_set_up: 'This class is not set up for this link. Open it from Canvas again.',
  class_not_open: 'This class is not open.',
  ask_instructor: 'Ask your instructor to add you back to this class.',
  refused: "This account can't be linked here.",
  staff_account: "This account can't be linked here.",
  needs_join: "This account can't be linked here.",
};

interface Candidate {
  id: string;
  email: string;
  masked: string;
  maskedAddress: string;
}

/** The account a link would name, or why it can't be linked in this classroom. */
async function linkCandidate(
  userId: string,
  state: LinkState,
  db: Db
): Promise<Candidate | { refused: LinkRefusal }> {
  const user = await db.user.findUnique({
    where: { id: userId },
    select: {
      id: true,
      email: true,
      emailVerified: true,
      lti_created_at: true,
      accounts: {
        where: { provider_id: { in: [...MASK_LOGIN_PROVIDERS] } },
        select: { provider_id: true, username: true },
      },
    },
  });
  if (!user) return { refused: 'not_signed_in' };
  if (user.lti_created_at) return { refused: 'launch_only' };
  if (!user.email || !user.emailVerified) return { refused: 'unfinished' };
  const [otherKey, block] = await Promise.all([
    db.ltiClassroomIdentity.findFirst({
      where: {
        classroom_id: state.classroomId,
        user_id: userId,
        user_key: { not: state.userKey },
      },
      select: { id: true },
    }),
    db.ltiLaunchBlock.findFirst({
      where: { classroom_id: state.classroomId, user_id: userId },
      select: { id: true },
    }),
  ]);
  if (otherKey) return { refused: 'other_identity' };
  if (block) return { refused: 'blocked' };
  return {
    id: user.id,
    email: user.email,
    masked: maskAccount({ login: maskLogin(user.accounts), email: user.email }),
    maskedAddress: maskAddress(user.email) ?? 'your address',
  };
}

/** What the link screen shows for a signed-in user: both sides, masked. */
export async function linkView(
  state: LinkState,
  userId: string | null,
  db: Db = getPrisma()
): Promise<{
  classroomName: string;
  lmsName: string | null;
  lmsEmail: string | null;
  account: { masked: string; maskedAddress: string } | null;
  refusal: LinkRefusal | null;
  member: boolean;
  codeSent: boolean;
  verified: boolean;
}> {
  const classroom = await db.classroom.findUnique({
    where: { id: state.classroomId },
    select: { name: true },
  });
  const base = {
    classroomName: classroom?.name ?? 'this class',
    lmsName: state.claims.name,
    lmsEmail: state.claims.email,
  };
  if (!userId) {
    return {
      ...base,
      account: null,
      refusal: null,
      member: false,
      codeSent: false,
      verified: false,
    };
  }
  const candidate = await linkCandidate(userId, state, db);
  if ('refused' in candidate) {
    return {
      ...base,
      account: null,
      refusal: candidate.refused,
      member: false,
      codeSent: false,
      verified: false,
    };
  }
  const member = await db.classroomMembership.findFirst({
    where: { classroom_id: state.classroomId, user_id: userId, has_accepted_invite: true },
    select: { id: true },
  });
  return {
    ...base,
    account: { masked: candidate.masked, maskedAddress: candidate.maskedAddress },
    refusal: null,
    member: Boolean(member),
    codeSent: state.codeUserId === userId && state.codeAddress === candidate.email,
    verified: state.verifiedUserId === userId,
  };
}

/**
 * Sends a `link` code to the verified address of the link session's user,
 * made under this state (its binding is the state and its nonce). Capped per
 * LMS user key; past the per-install ceiling the admins are alerted and
 * nothing is refused.
 */
export async function sendLinkCode(
  {
    stateId,
    nonce,
    state,
    userId,
  }: { stateId: string; nonce: string; state: LinkState; userId: string },
  db: Db = getPrisma()
): Promise<{ sent: true; maskedAddress: string } | { refused: LinkRefusal }> {
  if (!(await linkStillLeads(state, db))) return { refused: 'not_set_up' };
  const candidate = await linkCandidate(userId, state, db);
  if ('refused' in candidate) return candidate;
  if (!(await hitLimit('link_send_key', ltiHmac('link-send', state.userKey), db))) {
    return { refused: 'send_limit' };
  }
  const link = await db.ltiCourseLink.findUnique({
    where: { id: state.linkId },
    select: { install_id: true, classroom: { select: { name: true } } },
  });
  if (!link) return { refused: 'not_set_up' };
  if (!(await hitLimit('link_send_install', link.install_id, db))) {
    reportError(new Error('LTI link codes over the per-install ceiling'), {
      surface: 'lti.link_send_install',
      tags: { install_id: link.install_id },
    });
  }
  const sent = await sendAddressCode({
    purpose: 'link',
    userId,
    address: candidate.email,
    binding: codeBinding(stateId, nonce),
    classroomName: link.classroom.name,
  });
  if (!sent.sent) return { refused: 'send_limit' };
  const next: LinkState = {
    ...state,
    codeUserId: userId,
    codeAddress: candidate.email,
    verifiedUserId: undefined,
  };
  if (!(await rewriteState('link', stateId, nonce, next, db))) return { refused: 'expired' };
  return { sent: true, maskedAddress: candidate.maskedAddress };
}

/**
 * Checks a `link` code: only one made under this state, for the link
 * session's user and the address it was sent to (an address changed since
 * refuses). A match records the user as verified on the state.
 */
export async function verifyLinkCode(
  {
    stateId,
    nonce,
    state,
    userId,
    code,
    ip,
  }: {
    stateId: string;
    nonce: string;
    state: LinkState;
    userId: string;
    code: unknown;
    ip: string | null;
  },
  db: Db = getPrisma()
): Promise<{ verified: true } | { refused: LinkRefusal }> {
  if (!(await linkStillLeads(state, db))) return { refused: 'not_set_up' };
  if (state.codeUserId !== userId || !state.codeAddress) return { refused: 'wrong_code' };
  const candidate = await linkCandidate(userId, state, db);
  if ('refused' in candidate) return candidate;
  if (candidate.email !== state.codeAddress) return { refused: 'wrong_code' };
  const check = await checkAddressCode({
    purpose: 'link',
    userId,
    address: candidate.email,
    binding: codeBinding(stateId, nonce),
    code,
    ip,
    mode: 'consume',
  });
  if (!check.ok) {
    return { refused: check.reason === 'too_many_tries' ? 'too_many_tries' : 'wrong_code' };
  }
  const next: LinkState = { ...state, verifiedUserId: userId };
  if (!(await rewriteState('link', stateId, nonce, next, db))) return { refused: 'expired' };
  return { verified: true };
}

/**
 * The confirm: the link session's user, whose `link` code under this state
 * was verified, is paired with the LMS user here and enrolled (`openLaunch`,
 * which runs the launch's branches again under its locks). Then every link
 * session of this state and the state itself end, and the notices go out.
 * A staff user is linked and opens no launch session (`opened.staff`).
 */
export async function confirmLink(
  {
    stateId,
    nonce,
    state,
    userId,
    token,
    ip,
    userAgent,
  }: {
    stateId: string;
    nonce: string;
    state: LinkState;
    userId: string;
    token: string;
    ip: string | null;
    userAgent: string | null;
  },
  db: Db = getPrisma()
): Promise<OpenedSession | { refused: LinkRefusal }> {
  if (state.verifiedUserId !== userId) return { refused: 'not_verified' };
  if (!(await linkStillLeads(state, db))) return { refused: 'not_set_up' };
  const candidate = await linkCandidate(userId, state, db);
  if ('refused' in candidate) return candidate;
  if (candidate.email !== state.codeAddress) return { refused: 'not_verified' };
  const opened = await openLaunch(
    state.claims,
    { linkId: state.linkId, test: false, token, ip, userAgent, pairWith: userId, joined: true },
    db
  );
  if ('refused' in opened) return opened;
  await endLink(stateId, nonce, db);
  await sendLinkNotices(state, candidate, db).catch(error =>
    reportError(error, { surface: 'lti.link_notice' })
  );
  return opened;
}

/**
 * The notices of a new link: to the account's address and, once, to the
 * launch's email claim when it differs. Capped per LMS user key and per
 * address (an HMAC of it).
 */
async function sendLinkNotices(state: LinkState, account: Candidate, db: Db) {
  const classroom = await db.classroom.findUnique({
    where: { id: state.classroomId },
    select: { name: true },
  });
  const email = linkNoticeEmail({
    classroomName: classroom?.name ?? 'your class',
    maskedAccount: account.masked,
  });
  const addresses = [account.email];
  const claim = state.claims.email?.trim();
  if (claim && claim.toLowerCase() !== account.email.toLowerCase()) addresses.push(claim);
  for (const to of addresses) {
    if (!(await hitLimit('link_notice_key', ltiHmac('link-notice', state.userKey), db))) return;
    const addressKey = ltiHmac('link-notice-address', to.toLowerCase());
    if (!(await hitLimit('link_notice_address', addressKey, db))) continue;
    await tasks.trigger('send_email', { to, subject: email.subject, html: email.html });
  }
}

// ─── The Join screen ──────────────────────────────────────────────────────────

export interface JoinState extends Record<string, unknown> {
  claims: LaunchClaims;
  linkId: string;
  userId: string;
}

/** What the Join screen shows: the class, the account masked, and what its staff will see. */
export async function joinView(state: JoinState, db: Db = getPrisma()) {
  const [link, user] = await Promise.all([
    db.ltiCourseLink.findUnique({
      where: { id: state.linkId },
      select: { classroom: { select: { name: true } } },
    }),
    db.user.findUnique({
      where: { id: state.userId },
      select: {
        email: true,
        accounts: {
          where: { provider_id: { in: [...MASK_LOGIN_PROVIDERS] } },
          select: { provider_id: true, username: true },
        },
      },
    }),
  ]);
  const login = user ? maskLogin(user.accounts) : null;
  return {
    classroomName: link?.classroom.name ?? 'this class',
    account: maskAccount({ login, email: user?.email }),
    // Staff of a class see a student's name, address and git login.
    staffSee: login
      ? 'your name, your Classmoji address and your git username'
      : 'your name and your Classmoji address',
  };
}

/**
 * "This isn't my account" on the Join screen: the key's `lti-linked` Account
 * naming that user is deleted (audited); no classroom changes. The key's
 * next launch shows the link screen.
 */
export async function disownLinkedAccount(
  { userKey, userId, classroomId }: { userKey: string; userId: string; classroomId: string },
  db: Db = getPrisma()
): Promise<boolean> {
  const { count } = await db.account.deleteMany({
    where: { provider_id: 'lti-linked', account_id: userKey, user_id: userId },
  });
  if (count === 0) return false;
  // The person acting is the LMS user, who holds no role in the classroom:
  // the row names the account the link was removed from.
  await recordForActor(
    { userId, role: 'STUDENT', tool: 'lti:join' },
    {
      classroomId,
      resourceType: 'LTI_CONNECTION',
      resourceId: userId,
      action: 'DELETE',
      data: { kind: 'linked_account', reason: 'not_mine', user_id: userId },
    }
  );
  return true;
}
