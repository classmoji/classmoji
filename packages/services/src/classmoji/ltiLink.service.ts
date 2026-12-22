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
 * Two paths:
 *  - sign in: an account that is set up (an address, verified) signs in on
 *    the link screen (password, Github or Gitlab) and gets a `link` code at
 *    its verified address; the confirm takes only its link session. A Github
 *    or Gitlab account with unfinished registration is told to finish it
 *    first, and a provider sign-in there makes no new account.
 *  - create: an email and password sign-up on the link screen (no session:
 *    `autoSignIn` is off) records the address it typed on the state. The
 *    state's user is then the unverified account holding that address (the
 *    one the sign-up made, or one it reset). A `link` code goes to that
 *    address; it verifies it (refused if another account holds it), finishes
 *    the account and confirms the link in one step. The code step answers
 *    the same whether or not an account holds the address.
 *
 * Whose LMS login it is (`linkAskFor`, ./ltiClaims.ts): unless the launch's
 * email is the Classmoji account's own verified address, and its login names
 * the user its token does, the learner types the LMS login's email, its name
 * or both before anything is linked, seeing both accounts: with the confirm on the
 * sign-in path, and before the sign-up on the create path (`confirmIdentity`,
 * kept on the state for the one address it was typed beside). Checked here
 * against the verified claims, at the sign-up and again at the step that
 * links, once the address is proven.
 */

import { randomBytes, randomUUID } from 'node:crypto';
import { tasks } from '@trigger.dev/sdk';
import getPrisma from '@classmoji/database';
import type { Prisma } from '@classmoji/database/client';
import { equalsIgnoringCase } from '@classmoji/database/text-match';
import { reportError } from '@classmoji/utils/error-report';
import {
  burnPendingAddressCodes,
  checkAddressCode,
  sendAddressCode,
} from './addressCode.service.ts';
import { recordForActor, recordPlatformAudit } from './audit.service.ts';
import { linkNoticeEmail } from './authEmail.service.ts';
import { isBlocked } from './ltiBlock.service.ts';
import {
  askAnswered,
  linkAskFor,
  lmsIdentity,
  type LaunchClaims,
  type LinkAnswer,
  type LinkAsk,
} from './ltiClaims.ts';
import { platformStamp } from './lti.service.ts';
import {
  classroomTakesNewcomers,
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
type Tx = Prisma.TransactionClient;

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
  /** The address a sign-up on this link screen typed (lower case): the create path. */
  typedAddress?: string;
  /** The name that sign-up typed: the finished account's name. */
  typedName?: string;
  /** The account that sign-up made (`user.create.after`), when it made one. */
  createdUserId?: string;
  /**
   * The unfinished password account that sign-up found at the address, whose
   * password it removed (`resetUnverifiedPasswordAccount`), when it found one.
   */
  resetUserId?: string;
  /**
   * The address the learner answered `linkAskFor` beside, on the create path
   * (`confirmIdentity`).
   */
  confirmedAddress?: string;
  /** The git provider that opens the classes of the account the proven address was on. */
  classesWith?: 'github' | 'gitlab';
  /** Set once the create form's address was prefilled from the launch's email claim. */
  prefillTaken?: boolean;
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

/**
 * Whether the platform still has the stamp the launch was verified under,
 * read FOR SHARE in `tx` (so an edit in progress is waited for, and one after
 * it finds this write done). A launch verified before a platform edit writes
 * nothing.
 */
async function platformStampHolds(tx: Tx, claims: LaunchClaims): Promise<boolean> {
  const [platform] = await tx.$queryRaw<{ updated_at: Date }[]>`
    SELECT updated_at FROM lti_platforms WHERE id = ${claims.platformId} FOR SHARE`;
  return platform !== undefined && platformStamp(platform) === claims.platformStamp;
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

/**
 * Whether the create path may go on with `address`: linking it asks nothing
 * (`linkAskFor`), or the learner answered beside that address on this state.
 */
const addressConfirmed = (state: LinkState, address: string) =>
  linkAskFor(state.claims, address) === null || state.confirmedAddress === address;

/** Whether a session row is a link session (by id or by token). */
export async function isLinkSession(
  where: { id: string } | { token: string },
  db: Db = getPrisma()
): Promise<boolean> {
  const row = await db.session.findUnique({ where, select: { lti_link_nonce: true } });
  return Boolean(row?.lti_link_nonce);
}

/**
 * The launch's email claim for the create form's address box, once: the
 * state's one-use prefill mark is set as it is handed out, so a reload, Back
 * or a typed address shows the box empty. Null when there is no claim or the
 * mark is already set.
 */
export async function takePrefill(
  stateId: string,
  nonce: string,
  state: LinkState,
  db: Db = getPrisma()
): Promise<string | null> {
  const email = lmsIdentity(state.claims)?.email;
  if (state.prefillTaken || !email) return null;
  const taken = await rewriteState('link', stateId, nonce, { ...state, prefillTaken: true }, db);
  return taken ? email : null;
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
 * the classroom unpublished, the mode, a block on the key), and the key pairs
 * with no one there yet. A LOCKED or archived class still leads here: its
 * confirm links only a member.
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
  | 'viewing_as'
  | 'not_signed_in'
  | 'launch_only'
  | 'unfinished'
  | 'other_identity'
  | 'blocked'
  | 'not_verified'
  | 'send_limit'
  | 'wrong_code'
  | 'wrong_name'
  | 'too_many_tries'
  | 'address_taken'
  | OpenRefusal;

/**
 * What each refusal says: the reason only. A wrong code or a wrong name
 * leaves the link screen asking again; every other refusal of a link endpoint ends the link
 * flow (its state and cookie), and the screen then says to open the class
 * from Canvas again. The link screen's own view shows some of them beside
 * the sign-in options (another account may still be linked).
 */
export const LINK_REFUSAL_MESSAGES: Record<LinkRefusal, string> = {
  expired: 'This link has expired.',
  viewing_as: "This can't be done while viewing as someone.",
  not_signed_in: 'Your sign-in ended.',
  launch_only: "This account can't be linked. Use your own Classmoji account.",
  unfinished: 'Finish setting up this Classmoji account first (sign in at Classmoji).',
  other_identity: 'This account is already linked to another LMS account in this class.',
  blocked: 'Ask your instructor to add you back to this class.',
  not_verified: "The code wasn't checked.",
  send_limit: 'Too many codes requested. Try again later.',
  wrong_code: "That code didn't work. Try again, or send a new code.",
  wrong_name: "That doesn't match. Type it as it's shown.",
  too_many_tries: 'Too many tries. Try again later.',
  address_taken:
    'This address is on another Classmoji account. To confirm it is yours, choose Forgot password ' +
    'on Classmoji’s sign-in page, then use that account here.',
  not_set_up: 'This class is not set up for this link.',
  class_not_open: 'This class is not open.',
  ask_instructor: 'Ask your instructor to add you back to this class.',
  refused: "This account can't be linked here.",
  staff_account: "This account can't be linked here.",
  needs_join: "This account can't be linked here.",
};

interface Candidate {
  id: string;
  name: string | null;
  email: string;
  masked: string;
  maskedAddress: string;
  /** What the class's staff will see of this account. */
  staffSee: string;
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
      name: true,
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
    isBlocked(db, { classroomId: state.classroomId, userId }),
  ]);
  if (otherKey) return { refused: 'other_identity' };
  if (block) return { refused: 'blocked' };
  const login = maskLogin(user.accounts);
  return {
    id: user.id,
    name: user.name,
    email: user.email,
    masked: maskAccount({ login, email: user.email }),
    maskedAddress: maskAddress(user.email) ?? 'your address',
    staffSee: staffSeeFor(login !== null),
  };
}

/** What a class's staff see of a student: the name, the address, and the git login if any. */
const staffSeeFor = (hasLogin: boolean) =>
  hasLogin
    ? 'your name, your Classmoji address and your git username'
    : 'your name and your Classmoji address';

/** What the link screen shows for a signed-in user: both sides, masked. */
export async function linkView(
  state: LinkState,
  userId: string | null,
  db: Db = getPrisma()
): Promise<{
  classroomName: string;
  lmsName: string | null;
  lmsEmail: string | null;
  /** What to type before the link (`linkAskFor`), once the code was verified; null: nothing. */
  ask: LinkAsk | null;
  /** `name`: the account's own, only once its code was verified. */
  account: {
    masked: string;
    maskedAddress: string;
    staffSee: string;
    name: string | null;
  } | null;
  refusal: LinkRefusal | null;
  member: boolean;
  codeSent: boolean;
  verified: boolean;
  /** The create path (no session): the typed address, masked, and whether its code went out. */
  create: { maskedAddress: string; codeSent: boolean } | null;
  /**
   * Whether the screen offers "Create a Classmoji account": not in a LOCKED or
   * archived class, whose confirm links only an account already in it.
   */
  createOffered: boolean;
}> {
  const classroom = await db.classroom.findUnique({
    where: { id: state.classroomId },
    select: { name: true, status: true, is_archived: true },
  });
  const createOffered = classroom ? classroomTakesNewcomers(classroom) : false;
  const identity = lmsIdentity(state.claims);
  const base = {
    classroomName: classroom?.name ?? 'this class',
    lmsName: identity?.name ?? null,
    lmsEmail: identity?.email ?? null,
    ask: null,
    create: null,
    createOffered,
  };
  if (!userId) {
    return {
      ...base,
      // Built from the typed address alone, whether or not an account holds it.
      create:
        state.typedAddress && createOffered
          ? {
              maskedAddress: maskAddress(state.typedAddress) ?? 'your address',
              codeSent: state.codeAddress === state.typedAddress,
            }
          : null,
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
  const verified = state.verifiedUserId === userId && state.codeAddress === candidate.email;
  return {
    ...base,
    ask: verified ? linkAskFor(state.claims, candidate.email) : null,
    account: {
      masked: candidate.masked,
      maskedAddress: candidate.maskedAddress,
      staffSee: candidate.staffSee,
      name: verified ? candidate.name : null,
    },
    refusal: null,
    member: Boolean(member),
    codeSent: state.codeUserId === userId && state.codeAddress === candidate.email,
    verified,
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
    lmsIdentity: lmsIdentity(state.claims),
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
 * was verified, and who answered `linkAskFor` when it asks (`typed`), is paired with the LMS user here and enrolled (`openLaunch`,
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
    typed,
    token,
    ip,
    userAgent,
  }: {
    stateId: string;
    nonce: string;
    state: LinkState;
    userId: string;
    /** The LMS login's email and name as typed (read only when the link asks). */
    typed?: LinkAnswer;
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
  // The account's own address, which the code has just proven.
  const ask = linkAskFor(state.claims, candidate.email);
  if (ask && !askAnswered(ask, typed)) return { refused: 'wrong_name' };
  return pairAndOpen({ stateId, nonce, state, candidate, token, ip, userAgent }, db);
}

/** The confirm's write: pair and enrol (under the launch's locks), end the flow, send the notices. */
async function pairAndOpen(
  {
    stateId,
    nonce,
    state,
    candidate,
    token,
    ip,
    userAgent,
  }: {
    stateId: string;
    nonce: string;
    state: LinkState;
    candidate: Candidate;
    token: string;
    ip: string | null;
    userAgent: string | null;
  },
  db: Db
): Promise<OpenedSession | { refused: LinkRefusal }> {
  const userId = candidate.id;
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
 * The notices of a new link. The account's own address always gets one: no
 * cap holds it back. The launch's email claim, when it differs, gets one too,
 * capped per LMS user key and per address (an HMAC of it), since the LMS alone
 * says whose it is.
 */
async function sendLinkNotices(state: LinkState, account: Candidate, db: Db) {
  const classroom = await db.classroom.findUnique({
    where: { id: state.classroomId },
    select: { name: true },
  });
  const email = linkNoticeEmail({
    classroomName: classroom?.name ?? 'your class',
    maskedAccount: account.masked,
    lmsIdentity: lmsIdentity(state.claims),
  });
  const send = (to: string) =>
    tasks.trigger('send_email', { to, subject: email.subject, html: email.html });
  await send(account.email);
  const claim = lmsIdentity(state.claims)?.email;
  if (!claim || claim.toLowerCase() === account.email.toLowerCase()) return;
  if (!(await hitLimit('link_notice_key', ltiHmac('link-notice', state.userKey), db))) return;
  const addressKey = ltiHmac('link-notice-address', claim.toLowerCase());
  if (await hitLimit('link_notice_address', addressKey, db)) await send(claim);
}

// ─── The create path ──────────────────────────────────────────────────────────

const normalizeAddress = (address: string) => address.trim().toLowerCase();

/**
 * Whether the state's class takes a new account: a LOCKED or archived one
 * takes its members only, so the create path (whose account is in no class)
 * is not offered there and its steps are refused.
 */
async function createPathOpen(state: LinkState, db: Db): Promise<boolean> {
  const classroom = await db.classroom.findUnique({
    where: { id: state.classroomId },
    select: { status: true, is_archived: true },
  });
  return classroom !== null && classroomTakesNewcomers(classroom);
}

/** The longest name the create path keeps from a sign-up. */
const TYPED_NAME_MAX = 200;

const isAddress = (address: unknown): address is string =>
  typeof address === 'string' && address.length <= 320 && address.includes('@');

/**
 * Before the create path's sign-up: whether linking the address the learner is
 * about to use asks anything (`linkAskFor`; `ask`, when nothing was typed), or
 * whether `typed` answers it; the state then keeps that address as the one the
 * sign-up may name. Nothing is made or linked here.
 */
export async function confirmIdentity(
  {
    stateId,
    nonce,
    state,
    address,
    typed,
  }: { stateId: string; nonce: string; state: LinkState; address: unknown; typed?: LinkAnswer },
  db: Db = getPrisma()
): Promise<{ confirmed: true } | { ask: LinkAsk } | { refused: LinkRefusal }> {
  if (!isAddress(address)) return { refused: 'wrong_name' };
  const confirmedAddress = normalizeAddress(address);
  const ask = linkAskFor(state.claims, confirmedAddress);
  if (!ask) return { confirmed: true };
  if (typed === undefined) return { ask };
  if (!askAnswered(ask, typed)) return { refused: 'wrong_name' };
  const next: LinkState = { ...state, confirmedAddress };
  if (!(await rewriteState('link', stateId, nonce, next, db))) return { refused: 'expired' };
  return { confirmed: true };
}

/**
 * Records the address (and the name) an email sign-up on this link screen
 * typed, before the sign-up runs; better-auth answers it the same whether or
 * not an account holds the address. `gone` when the state is gone or the
 * address is not one; `closed` when the class takes no new account; `unnamed`
 * when the link asks whose LMS login it is and this address was not confirmed
 * (`confirmIdentity`).
 */
export async function noteTypedAddress(
  stateId: string,
  nonce: string,
  address: unknown,
  db: Db = getPrisma(),
  name?: unknown
): Promise<'noted' | 'gone' | 'closed' | 'unnamed'> {
  if (!isAddress(address)) return 'gone';
  const state = await readLink(stateId, nonce, db);
  if (!state) return 'gone';
  if (!(await createPathOpen(state, db))) return 'closed';
  const typedAddress = normalizeAddress(address);
  if (!addressConfirmed(state, typedAddress)) return 'unnamed';
  const sameAddress = typedAddress === state.typedAddress;
  const resetUserId = await passwordOnlyHolder(typedAddress, db);
  const typedName =
    typeof name === 'string' && name.trim() && name.trim().length <= TYPED_NAME_MAX
      ? name.trim()
      : undefined;
  const next: LinkState = {
    ...state,
    typedAddress,
    typedName,
    // A second sign-up for the same address makes no account (it resets the
    // first one's password): the account this state made stays its own.
    createdUserId: sameAddress ? state.createdUserId : undefined,
    resetUserId: resetUserId ?? (sameAddress ? state.resetUserId : undefined),
    codeUserId: undefined,
    codeAddress: undefined,
    verifiedUserId: undefined,
  };
  return (await rewriteState('link', stateId, nonce, next, db)) ? 'noted' : 'gone';
}

/**
 * Records the account a sign-up on this link screen made (`user.create.after`),
 * only when it holds the address the sign-up typed. False otherwise.
 */
export async function noteCreatedUser(
  stateId: string,
  nonce: string,
  user: { id: string; email: string | null | undefined },
  db: Db = getPrisma()
): Promise<boolean> {
  const state = await readLink(stateId, nonce, db);
  if (!state?.typedAddress || !user.email) return false;
  if (normalizeAddress(user.email) !== state.typedAddress) return false;
  return rewriteState('link', stateId, nonce, { ...state, createdUserId: user.id }, db);
}

/**
 * The one account holding `address` that the sign-up about to run will strip
 * of its password: unverified, not launch-only, its sign-in methods passwords
 * only. Undefined otherwise.
 */
async function passwordOnlyHolder(address: string, db: Db): Promise<string | undefined> {
  const holders = await db.user.findMany({
    where: { email: equalsIgnoringCase(address) },
    select: {
      id: true,
      emailVerified: true,
      lti_created_at: true,
      accounts: { select: { provider_id: true } },
    },
    take: 2,
  });
  const [holder] = holders;
  if (holders.length !== 1 || !holder || holder.emailVerified || holder.lti_created_at) {
    return undefined;
  }
  const { accounts } = holder;
  if (accounts.length === 0 || accounts.some(a => a.provider_id !== 'credential')) return undefined;
  return holder.id;
}

/**
 * Whether the create path may finish this unverified account:
 *  - the one this state's sign-up made (`noteCreatedUser`), with no sign-in
 *    method but its password (or none, once a second sign-up reset it);
 *  - the password-only one this state's sign-up found at the address
 *    (`passwordOnlyHolder`), once that sign-up removed its password: no
 *    sign-in method at all, so whoever set that password has no way in.
 * Either way, only an account nobody has used: never signed in
 * (`first_sign_in_at`, set by every real sign-in), no session, no
 * membership, no app connection (an OAuth consent, refresh or access token,
 * or an internal agent token), no Gitlab connection, no subscription and no
 * Stripe customer. Whoever made an account that has any of these could keep
 * acting as it once it is finished. Any other unverified account holding the
 * address (one made elsewhere, by anyone, with any sign-in method) is never
 * finished here.
 */
async function finishable(
  userId: string,
  state: Pick<LinkState, 'createdUserId' | 'resetUserId'>,
  db: Db | Tx
): Promise<boolean> {
  const own = state.createdUserId === userId;
  const reset = state.resetUserId === userId;
  if (!own && !reset) return false;
  const [
    user,
    accounts,
    sessions,
    memberships,
    consents,
    refreshTokens,
    accessTokens,
    agentTokens,
    gitlab,
    subscriptions,
  ] = await Promise.all([
    db.user.findUnique({
      where: { id: userId },
      select: { first_sign_in_at: true, stripe_customer_id: true },
    }),
    db.account.findMany({ where: { user_id: userId }, select: { provider_id: true } }),
    db.session.count({ where: { user_id: userId } }),
    db.classroomMembership.count({ where: { user_id: userId } }),
    db.oauthConsent.count({ where: { userId } }),
    db.oauthRefreshToken.count({ where: { userId } }),
    db.oauthAccessToken.count({ where: { userId } }),
    db.mcpInternalToken.count({ where: { user_id: userId } }),
    db.gitLabConnection.count({ where: { user_id: userId } }),
    db.subscription.count({ where: { user_id: userId } }),
  ]);
  if (!user || user.first_sign_in_at || user.stripe_customer_id) return false;
  if (
    sessions + memberships + consents + refreshTokens + accessTokens + agentTokens + gitlab > 0 ||
    subscriptions > 0
  ) {
    return false;
  }
  if (own) return accounts.every(account => account.provider_id === 'credential');
  return accounts.length === 0;
}

/**
 * The create path's user: the unverified regular account holding the typed
 * address that the create path may finish (`finishable`), when no verified
 * account holds it. Null otherwise (nothing is sent or verified then, and the
 * answers are the same).
 */
async function createdUser(state: LinkState, db: Db): Promise<Candidate | null> {
  if (!state.typedAddress) return null;
  const holders = await db.user.findMany({
    where: { email: equalsIgnoringCase(state.typedAddress) },
    select: { id: true, email: true, emailVerified: true, lti_created_at: true },
    take: 3,
  });
  if (holders.length !== 1) return null;
  const [user] = holders;
  if (!user || user.emailVerified || user.lti_created_at || !user.email) return null;
  if (!(await finishable(user.id, state, db))) return null;
  const [otherKey, block] = await Promise.all([
    db.ltiClassroomIdentity.findFirst({
      where: {
        classroom_id: state.classroomId,
        user_id: user.id,
        user_key: { not: state.userKey },
      },
      select: { id: true },
    }),
    isBlocked(db, { classroomId: state.classroomId, userId: user.id }),
  ]);
  if (otherKey || block) return null;
  const masked = maskAddress(state.typedAddress) ?? 'your address';
  return {
    id: user.id,
    name: state.typedName ?? null,
    email: state.typedAddress,
    masked,
    maskedAddress: masked,
    staffSee: staffSeeFor(false),
  };
}

/** An address that went to a new account, and what opens the classes left on the old one. */
export interface MovedAddress {
  newUserId: string;
  classesWith: 'github' | 'gitlab' | null;
}

/** The link state ended before the address moved: nothing moves. */
class LinkStateGone extends Error {}

/**
 * The rule for a proven address that an account opened another way (Github,
 * Gitlab, an LMS login) holds unconfirmed (@classmoji/auth's addressProof.ts,
 * handed in by the endpoints): it goes to a new account, which the create path
 * finishes as its own.
 */
export interface LinkAddressProof {
  /** Whether proving `address` moves it off the account that holds it. */
  moves(address: string): Promise<boolean>;
  /**
   * Moves it, with its audit row: the new account's id, or null (nothing
   * moved). `store` runs in the move's own transaction; when it throws,
   * nothing moves.
   */
  settle(
    address: string,
    store: (tx: Tx, moved: MovedAddress) => Promise<void>
  ): Promise<string | null>;
}

/**
 * The create path's code: to the typed address when the state's user holds
 * it, or when proving it moves it here (`LinkAddressProof`); the same answer
 * when no account (or a verified one) does. Capped per LMS user key. The
 * answer depends on nothing about the address: the account is read, and its
 * code sent, after it, not awaited.
 */
export async function sendCreateCode(
  {
    stateId,
    nonce,
    state,
    addressProof,
  }: { stateId: string; nonce: string; state: LinkState; addressProof?: LinkAddressProof },
  db: Db = getPrisma()
): Promise<{ sent: true; maskedAddress: string } | { refused: LinkRefusal }> {
  if (!state.typedAddress) return { refused: 'not_signed_in' };
  if (!(await linkStillLeads(state, db))) return { refused: 'not_set_up' };
  if (!(await createPathOpen(state, db))) return { refused: 'class_not_open' };
  if (!(await hitLimit('link_send_key', ltiHmac('link-send', state.userKey), db))) {
    return { refused: 'send_limit' };
  }
  const maskedAddress = maskAddress(state.typedAddress) ?? 'your address';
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
  // The code names its account (`checkAddressCode` binds the user id): the
  // state records only the address it went to.
  const next: LinkState = {
    ...state,
    codeUserId: undefined,
    codeAddress: state.typedAddress,
    verifiedUserId: undefined,
  };
  if (!(await rewriteState('link', stateId, nonce, next, db))) return { refused: 'expired' };
  // Not awaited, and the address's own send limit is not answered.
  const address = state.typedAddress;
  void (async () => {
    const user = await createdUser(state, db);
    if (!user && !(await addressProof?.moves(address))) return;
    await sendAddressCode({
      purpose: 'link',
      // With no account of its own yet, the state's stand-in.
      userId: user?.id ?? createCodeUserId(stateId, state),
      address,
      binding: codeBinding(stateId, nonce),
      classroomName: link.classroom.name,
      lmsIdentity: lmsIdentity(state.claims),
    });
  })().catch(error => reportError(error, { surface: 'lti.link_create_send' }));
  return { sent: true, maskedAddress };
}

/**
 * The account a create-path code is checked against: the one this state's
 * sign-up made or found at the typed address, else a stand-in, which a code
 * is made for only when proving the address moves it. Read from the state
 * alone.
 */
const createCodeUserId = (stateId: string, state: LinkState) =>
  state.createdUserId ?? state.resetUserId ?? `lti-create:${ltiHmac('link-create-none', stateId)}`;

/**
 * The create path's one step: the `link` code to the typed address verifies
 * it, finishes the account (its address verified; a FREE subscription when it
 * has none) and confirms the link. The code is checked first, against the
 * account the state names (`createCodeUserId`), so a wrong code takes the
 * same steps whatever the address; the account is read only once the code
 * matched. An address that an account opened another way holds unconfirmed
 * then goes to a new account, which is finished (`LinkAddressProof`). An
 * account that can no longer be finished (`createdUser`, or another one
 * holding the address by then) ends the link (`address_taken`).
 */
export async function verifyCreateCode(
  {
    stateId,
    nonce,
    state,
    code,
    ip,
    token,
    userAgent,
    addressProof,
  }: {
    stateId: string;
    nonce: string;
    state: LinkState;
    code: unknown;
    ip: string | null;
    token: string;
    userAgent: string | null;
    addressProof?: LinkAddressProof;
  },
  db: Db = getPrisma()
): Promise<(OpenedSession & Pick<LinkState, 'classesWith'>) | { refused: LinkRefusal }> {
  if (!state.typedAddress || state.codeAddress !== state.typedAddress) {
    return { refused: 'wrong_code' };
  }
  // Asked again of the address the code proves: nothing is finished or linked otherwise.
  if (!addressConfirmed(state, state.typedAddress)) return { refused: 'wrong_name' };
  if (!(await linkStillLeads(state, db))) return { refused: 'not_set_up' };
  if (!(await createPathOpen(state, db))) return { refused: 'class_not_open' };
  // Counted before anything depends on the address, and the code check's own
  // refusals answer as a wrong code: the answers never tell whether an
  // account holds it.
  if (!(await hitLimit('link_create_verify', ltiHmac('link-create-verify', state.userKey), db))) {
    return { refused: 'too_many_tries' };
  }
  const codeUserId = createCodeUserId(stateId, state);
  const check = await checkAddressCode({
    purpose: 'link',
    userId: codeUserId,
    address: state.typedAddress,
    binding: codeBinding(stateId, nonce),
    code,
    ip,
    mode: 'consume',
  });
  if (!check.ok) return { refused: 'wrong_code' };
  const own = await createdUser(state, db);
  if (own && own.id !== codeUserId) return { refused: 'address_taken' };
  if (!own) {
    // The new account's id is stored with the move: a finish that fails after
    // it leaves a state whose next code finishes that account.
    const before = state;
    let moved: LinkState | null = null;
    const settled = await addressProof
      ?.settle(state.typedAddress, async (tx, to) => {
        const next: LinkState = {
          ...before,
          createdUserId: to.newUserId,
          resetUserId: undefined,
          classesWith: to.classesWith ?? undefined,
        };
        if (!(await rewriteState('link', stateId, nonce, next, tx))) throw new LinkStateGone();
        moved = next;
      })
      .catch((error: unknown) => {
        if (error instanceof LinkStateGone) return 'gone' as const;
        throw error;
      });
    if (settled === 'gone') return { refused: 'expired' };
    if (!moved) return { refused: 'address_taken' };
    state = moved;
  }
  const user = own ?? (await createdUser(state, db));
  if (!user) return { refused: 'address_taken' };
  type Finish = { done: false; expired?: true } | { done: true; ended: Record<string, number> };
  const finished = await db.$transaction(async (tx): Promise<Finish> => {
    // The platform first (the order a platform edit takes it, before the
    // users whose sessions it ends): a launch verified before an edit
    // finishes no account.
    if (!(await platformStampHolds(tx, state.claims))) return { done: false, expired: true };
    await tx.$queryRaw`SELECT id FROM users WHERE id = ${user.id} FOR UPDATE`;
    const row = await tx.user.findUnique({
      where: { id: user.id },
      select: { email: true, emailVerified: true, lti_created_at: true },
    });
    if (!row || row.lti_created_at || !row.email) return { done: false };
    if (normalizeAddress(row.email) !== state.typedAddress) return { done: false };
    const other = await tx.user.findFirst({
      where: { email: equalsIgnoringCase(state.typedAddress!), NOT: { id: user.id } },
      select: { id: true },
    });
    if (other) return { done: false };
    if (row.emailVerified || !(await finishable(user.id, state, tx))) return { done: false };
    // Checked above under the row lock; ended here too, in the same
    // transaction, as `revokeOAuthGrants` ends them: no app or Gitlab
    // connection made before the finish outlives it.
    const [refreshTokens, accessTokens, consents, agentTokens, gitlabConnections] =
      await Promise.all([
        tx.oauthRefreshToken.deleteMany({ where: { userId: user.id } }),
        tx.oauthAccessToken.deleteMany({ where: { userId: user.id } }),
        tx.oauthConsent.deleteMany({ where: { userId: user.id } }),
        tx.mcpInternalToken.deleteMany({ where: { user_id: user.id } }),
        tx.gitLabConnection.deleteMany({ where: { user_id: user.id } }),
      ]);
    // The name this sign-up typed: a stripped account's name, set by whoever
    // made it, does not carry over (registration asks for one when there is none).
    const name = state.typedName ?? (state.resetUserId === user.id ? null : undefined);
    await tx.user.update({ where: { id: user.id }, data: { emailVerified: true, name } });
    await tx.subscription.create({ data: { id: randomUUID(), tier: 'FREE', user_id: user.id } });
    await burnPendingAddressCodes(user.id, tx);
    return {
      done: true,
      ended: {
        refreshTokens: refreshTokens.count,
        accessTokens: accessTokens.count,
        consents: consents.count,
        agentTokens: agentTokens.count,
        gitlabConnections: gitlabConnections.count,
      },
    };
  });
  if (!finished.done) return { refused: finished.expired ? 'expired' : 'address_taken' };
  if (Object.values(finished.ended).some(count => count > 0)) {
    await recordPlatformAudit({
      actor_id: null,
      action: 'oauth_grants.revoke',
      target_type: 'user',
      target_id: user.id,
      classroom_id: null,
      data: { tool: 'lti:link.finish', reason: 'lti_link_finish', ...finished.ended },
    });
  }
  const next: LinkState = { ...state, verifiedUserId: user.id };
  if (!(await rewriteState('link', stateId, nonce, next, db))) return { refused: 'expired' };
  const opened = await pairAndOpen(
    { stateId, nonce, state: next, candidate: user, token, ip, userAgent },
    db
  );
  return 'refused' in opened ? opened : { ...opened, classesWith: next.classesWith };
}

// ─── The Join screen ──────────────────────────────────────────────────────────

export interface JoinState extends Record<string, unknown> {
  claims: LaunchClaims;
  linkId: string;
  userId: string;
  /**
   * A linked account with staff powers elsewhere, in its own full session
   * (`staffJoinOffer`): the Join enrols it and it goes on in that session.
   * `paired`: the key already pairs with it in this classroom (the link's
   * confirm made it), so there is no link of another account to disown.
   */
  staff?: { paired: boolean };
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
    staffSee: staffSeeFor(login !== null),
  };
}

/**
 * "This isn't my account" on the Join screen: the key's `lti-linked` Account
 * naming that user is deleted (audited); no classroom changes. The key's
 * next launch shows the link screen. `expired` (nothing deleted) when the
 * platform was edited after the launch was verified.
 */
export async function disownLinkedAccount(
  {
    userKey,
    userId,
    classroomId,
    claims,
  }: { userKey: string; userId: string; classroomId: string; claims: LaunchClaims },
  db: Db = getPrisma()
): Promise<'deleted' | 'none' | 'expired'> {
  const count = await db.$transaction(async tx => {
    if (!(await platformStampHolds(tx, claims))) return null;
    const deleted = await tx.account.deleteMany({
      where: { provider_id: 'lti-linked', account_id: userKey, user_id: userId },
    });
    return deleted.count;
  });
  if (count === null) return 'expired';
  if (count === 0) return 'none';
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
  return 'deleted';
}
