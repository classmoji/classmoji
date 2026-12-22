/**
 * Reading a verified LTI 1.3 launch: the claims Classmoji uses, each checked
 * and capped, and the rules that read them (roles, act-as, the course key,
 * the tenant). Pure: the signature, issuer, audience and nonce are checked
 * before any of this runs (@classmoji/auth's launch verifier).
 */

import type { LtiPlatformKind } from '@classmoji/database/client';
import { isValidEmail } from '@classmoji/utils/email';

const LTI = 'https://purl.imsglobal.org/spec/lti/claim/';
/** The AGS scope that lets a tool post scores to a line item. */
export const AGS_SCORE_SCOPE = 'https://purl.imsglobal.org/spec/lti-ags/scope/score';
export const CLAIM = {
  messageType: `${LTI}message_type`,
  version: `${LTI}version`,
  deploymentId: `${LTI}deployment_id`,
  targetLinkUri: `${LTI}target_link_uri`,
  roles: `${LTI}roles`,
  context: `${LTI}context`,
  resourceLink: `${LTI}resource_link`,
  toolPlatform: `${LTI}tool_platform`,
  launchPresentation: `${LTI}launch_presentation`,
  custom: `${LTI}custom`,
  ags: 'https://purl.imsglobal.org/spec/lti-ags/claim/endpoint',
  nrps: 'https://purl.imsglobal.org/spec/lti-nrps/claim/namesroleservice',
} as const;

const MEMBERSHIP = 'http://purl.imsglobal.org/vocab/lis/v2/membership#';
/** Every Instructor sub-role's URI starts with this (TeachingAssistant, Grader, Lecturer…). */
const INSTRUCTOR_SUB_ROLE = 'http://purl.imsglobal.org/vocab/lis/v2/membership/Instructor#';
const TA_SUB_ROLE = `${INSTRUCTOR_SUB_ROLE}TeachingAssistant`;
const TEST_USER = 'http://purl.imsglobal.org/vocab/lti/system/person#TestUser';

/** The context roles that count, by their short name. */
const CONTEXT_ROLES = [
  'Administrator',
  'ContentDeveloper',
  'Instructor',
  'Learner',
  'Mentor',
] as const;
type ContextRole = (typeof CONTEXT_ROLES)[number];

export interface LaunchRoles {
  /** Context roles present (whole URIs or LTI's short forms only). */
  context: ContextRole[];
  /** The Instructor sub-role TeachingAssistant. */
  teachingAssistant: boolean;
  /** Any Instructor sub-role (`…/membership/Instructor#<name>`), TeachingAssistant included. */
  instructorSubRole: boolean;
  /** The system role TestUser (only a course's fake student has it). */
  testUser: boolean;
}

/**
 * Roles matched as whole URIs, or as LTI's short context forms (`Instructor`),
 * never by suffix: `institution/person#Administrator` (a Canvas account admin)
 * and `system/person#User` count for nothing.
 */
export function readRoles(value: unknown): LaunchRoles {
  const roles = Array.isArray(value) ? value.filter((r): r is string => typeof r === 'string') : [];
  const context = new Set<ContextRole>();
  let teachingAssistant = false;
  let instructorSubRole = false;
  let testUser = false;
  for (const role of roles.slice(0, 100)) {
    if (role.startsWith(INSTRUCTOR_SUB_ROLE) && role.length > INSTRUCTOR_SUB_ROLE.length) {
      instructorSubRole = true;
      if (role === TA_SUB_ROLE) teachingAssistant = true;
    } else if (role === TEST_USER) testUser = true;
    else {
      for (const name of CONTEXT_ROLES) {
        if (role === `${MEMBERSHIP}${name}` || role === name) context.add(name);
      }
    }
  }
  return { context: [...context], teachingAssistant, instructorSubRole, testUser };
}

/** A Learner launch: `#Learner` and no other context role (no Instructor sub-role either). */
export const isLearnerLaunch = (roles: LaunchRoles) =>
  roles.context.length === 1 && roles.context[0] === 'Learner' && !roles.instructorSubRole;

/** A principal Instructor or Administrator: with no Instructor sub-role. */
export const isPrincipalInstructor = (roles: LaunchRoles) =>
  (roles.context.includes('Instructor') || roles.context.includes('Administrator')) &&
  !roles.instructorSubRole;

/** What a Canvas launch's act-as field is when no one is acting as anyone. */
export const CANVAS_MASQUERADING_UNEXPANDED = '$Canvas.masqueradingUser.userId';

/**
 * `product_family_code` a platform's launches carry. An `other` platform takes
 * a launch with no code or any code but these two: a Canvas or Coursera launch
 * arrives only on a platform of its kind.
 */
const PRODUCT_FAMILY: Record<Exclude<LtiPlatformKind, 'other'>, string> = {
  canvas: 'canvas',
  coursera: 'Coursera',
};
const KNOWN_FAMILIES = new Set(Object.values(PRODUCT_FAMILY).map(code => code.toLowerCase()));

/** Whether a launch's `product_family_code` matches the platform's kind. */
export function productFamilyMatches(kind: LtiPlatformKind, code: unknown): boolean {
  if (kind !== 'other') return code === PRODUCT_FAMILY[kind];
  if (code === undefined || code === null) return true;
  return typeof code === 'string' && !KNOWN_FAMILIES.has(code.trim().toLowerCase());
}

const text = (value: unknown, max: number): string | null =>
  typeof value === 'string' && value.length > 0 ? value.slice(0, max) : null;

/** How many characters of a name "Continue as …?" shows (`launchDisplayName`). */
export const DISPLAY_NAME_MAX = 80;

/**
 * The control and format characters a shown name loses outright: every
 * control but white space, and every format character (bidi marks, embeddings,
 * overrides and isolates, zero-width space, BOM, word joiner…) but the three
 * that spell real names and reorder nothing: the soft hyphen (U+00AD), the
 * zero-width non-joiner (U+200C, Persian among others) and joiner (U+200D,
 * conjuncts and emoji sequences).
 */
const DROPPED_FROM_NAME = /(?![\t\n\v\f\r\u0085\u00AD\u200C\u200D])[\p{Cc}\p{Cf}]/gu;

/**
 * Text as shown: `DROPPED_FROM_NAME` removed (never made a space, which would
 * split a word), runs of white space (the next-line control U+0085 among
 * them) made one space, trimmed; null when nothing is left but white space
 * and the three kept format characters.
 */
const shownText = (value: unknown): string | null => {
  if (typeof value !== 'string') return null;
  const shown = value
    .replace(DROPPED_FROM_NAME, '')
    .replace(/[\s\u0085]+/gu, ' ')
    .trim();
  return /[^\s\u00AD\u200C\u200D]/u.test(shown) ? shown : null;
};

/**
 * The name a verified token gives its user, for "Continue as …?": its `name`,
 * else its `given_name` and `family_name`, as `shownText` shows it, cut to
 * `DISPLAY_NAME_MAX` characters (ending "…" when cut); null when it gives
 * none. Only shown, never stored (the claims keep `name` alone).
 */
export function launchDisplayName(payload: Record<string, unknown>): string | null {
  const name =
    shownText(payload.name) ??
    shownText(
      [shownText(payload.given_name), shownText(payload.family_name)].filter(Boolean).join(' ')
    );
  if (!name) return null;
  const chars = Array.from(name);
  return chars.length > DISPLAY_NAME_MAX
    ? `${chars
        .slice(0, DISPLAY_NAME_MAX - 1)
        .join('')
        .trimEnd()}…`
    : name;
}

const LTI11_USER_ID = `${LTI}lti11_legacy_user_id`;
const LTI1P1 = `${LTI}lti1p1`;

/**
 * Whether a verified Canvas token names, by its LTI 1.1 user id, the user its
 * login was started for: `isLoginHint` tells whether a value is the login's
 * own `login_hint`, which Canvas sets to that id. Every LTI 1.1 id the token
 * carries must be it, and it must carry one: a token with none, or with
 * another (a merged Canvas user's differ too), answers false. Read by the
 * link step alone (`LaunchClaims.loginMatches`).
 */
export function loginNamesUser(
  payload: Record<string, unknown>,
  isLoginHint: (value: string) => boolean
): boolean {
  const ids = [payload[LTI11_USER_ID], record(payload[LTI1P1]).user_id].filter(
    value => value !== undefined && value !== null
  );
  return ids.length > 0 && ids.every(id => typeof id === 'string' && isLoginHint(id));
}

/** Who a launch's LMS login belongs to, as its screens, codes and notices name them. */
export interface LmsIdentity {
  /** The name as shown (`launchDisplayName`), or null. */
  name: string | null;
  /** The email, or null: none given, or not a plausible address (`linkIdentityRefusal`). */
  email: string | null;
}

/** The launch's LMS identity, or null when the LMS gave neither a name nor an email to show. */
export function lmsIdentity(claims: Pick<LaunchClaims, 'shownName' | 'email'>): LmsIdentity | null {
  const name = claims.shownName;
  const given = (claims.email ?? '').trim();
  // As given only when it is shown whole (`shownText` drops characters no screen shows).
  const email = isValidEmail(given) && shownText(given) === given ? given : null;
  return name || email ? { name, email } : null;
}

/**
 * Why a launch may not link by its LMS identity (the notice it gets), or null:
 *  - `unusable_email`: the LMS gave an email that is not a plausible address;
 *  - `no_identity`: it gave neither a name nor an email, or only an email and
 *    the login names another user than the token does (`loginMatches`), so
 *    only a name would do.
 */
export function linkIdentityRefusal(
  claims: Pick<LaunchClaims, 'shownName' | 'email' | 'loginMatches'>
): 'no_identity' | 'unusable_email' | null {
  const identity = lmsIdentity(claims);
  if (claims.email?.trim() && !identity?.email) return 'unusable_email';
  return identity?.name || (identity && claims.loginMatches === true) ? null : 'no_identity';
}

/** A name as compared: letters and numbers only, no case, accents, spacing or punctuation. */
const comparable = (value: string) => {
  const folded = value.normalize('NFKD').toLowerCase().normalize('NFKD').replace(/\p{M}/gu, '');
  // A name with no letter or number at all is compared as it is, less its spacing.
  return folded.replace(/[^\p{L}\p{N}]/gu, '') || folded.replace(/\s/gu, '');
};

/** What the link step asks to type before it links: the LMS login's email, its name, or both. */
export interface LinkAsk {
  /** The email as shown and as typed, or null: not asked. */
  email: string | null;
  name: string | null;
}

const lowered = (value: string) => value.trim().toLowerCase();

/**
 * What linking the launch's LMS login to the account at `address` (that
 * account's own verified address) asks to be typed first, or null:
 *  - its email, when that is another one;
 *  - its name, when the LMS gave no email or the login does not name the user
 *    the token does (`loginMatches`).
 */
export function linkAskFor(
  claims: Pick<LaunchClaims, 'shownName' | 'email' | 'loginMatches'>,
  address: string
): LinkAsk | null {
  const { name = null, email = null } = lmsIdentity(claims) ?? {};
  const otherEmail = email !== null && lowered(email) !== lowered(address);
  const byName = email === null || claims.loginMatches !== true;
  if (!otherEmail && !byName) return null;
  // With no name to ask for, a launch never gets here (`linkIdentityRefusal`),
  // and an empty one is answered by nothing.
  return { email: otherEmail ? email : null, name: byName ? (name ?? '') : null };
}

/** What was typed for a `LinkAsk`, as posted. */
export interface LinkAnswer {
  email?: unknown;
  name?: unknown;
}

/** Whether `typed` answers all of `ask`: the email in any case, the name as `comparable` reads it. */
export function askAnswered(ask: LinkAsk, typed: LinkAnswer | undefined): boolean {
  const matches = (
    asked: string | null,
    given: unknown,
    read: (value: string) => string
  ): boolean =>
    asked === null ||
    (asked !== '' &&
      typeof given === 'string' &&
      given.trim() !== '' &&
      given.length <= 400 &&
      read(given) === read(asked));
  return matches(ask.email, typed?.email, lowered) && matches(ask.name, typed?.name, comparable);
}

/**
 * A key the launch is looked up by (`sub`, `context.id`, the deployment id,
 * the tenant guid) or stored under (the resource link's id): the value whole, or `'too_long'` past `max`. Never cut,
 * since two values sharing their first `max` characters would name one key.
 */
const keyText = (value: unknown, max: number): string | null | 'too_long' => {
  if (typeof value !== 'string' || value.length === 0) return null;
  return value.length > max ? 'too_long' : value;
};

const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};

/**
 * How long a launch's verified claims lead anywhere: past the longest chain of
 * states a person may pass through after one launch, each used to its last
 * second. That chain is 76 minutes: the launch's ticket and, inside the LMS's
 * frame, its frame check (two minutes each), a handoff to a new tab (ten) and
 * that tab's ticket (two), then a Join's ten minutes, the link screen's
 * thirty, and the staff landing's and a Join's ten each. Past it they are
 * answered as an expired launch, so nothing an LMS vouched for once enrols
 * anyone long after.
 */
export const LAUNCH_CLAIMS_MAX_AGE_MS = 90 * 60 * 1000;

/** Whether `claims` were verified within `LAUNCH_CLAIMS_MAX_AGE_MS` (claims with no time: no). */
export function launchClaimsFresh(
  claims: { verifiedAt?: unknown },
  now: number = Date.now()
): boolean {
  const at = claims.verifiedAt;
  // A time a little ahead (another server's clock) counts as fresh.
  return typeof at === 'number' && now - at <= LAUNCH_CLAIMS_MAX_AGE_MS;
}

/** What a verified launch carries forward, every field capped. */
export interface LaunchClaims {
  platformId: string;
  /**
   * The platform's stamp (`platformStamp`) its id_token was verified under. A
   * launch opens a session only while the platform still has it: an edit
   * after the verification (its keys URL or issuer among others) refuses it.
   */
  platformStamp: number;
  /**
   * When its id_token was verified (ms since the epoch). Every step after the
   * launch carries the claims forward; past `LAUNCH_CLAIMS_MAX_AGE_MS` they
   * open, enrol and lead nowhere (`launchClaimsFresh`).
   */
  verifiedAt: number;
  clientId: string;
  deploymentId: string;
  sub: string;
  /** The tenant (multi-tenant platforms): the pinned host or guid. */
  tenant: string | null;
  /** The host of the signed return URL (Canvas), for the proof's record. */
  returnHost: string | null;
  name: string | null;
  /** The name as screens show it (`launchDisplayName`), or null. */
  shownName: string | null;
  email: string | null;
  /**
   * Canvas: whether the login this launch answers was started for the user its
   * token names (`loginNamesUser`), set by the launch from its signed login
   * state. The link step alone reads it (`linkAskFor`).
   */
  loginMatches: boolean;
  roles: LaunchRoles;
  contextId: string;
  courseKey: string;
  contextTitle: string | null;
  resourceLinkId: string | null;
  custom: {
    page: string | null;
    /** A slide deck's slug. */
    deck: string | null;
    assignment: string | null;
    pageId: string | null;
    quizId: string | null;
  };
  /** Canvas: the expanded act-as field (a TestUser launch only). */
  actingId: string | null;
  agsLineitems: string | null;
  /**
   * The resource link's own line item, only when the launch grants the AGS
   * score scope (a score can be posted to it); else null.
   */
  agsLineitem: string | null;
  nrpsMemberships: string | null;
}

export type ClaimRefusal =
  | 'bad_message'
  | 'bad_version'
  | 'bad_target'
  | 'no_sub'
  | 'no_context'
  | 'no_deployment'
  | 'product_family'
  | 'act_as'
  | 'no_act_as_field'
  | 'no_tenant'
  | 'no_course_role'
  | 'key_too_long';

/**
 * The course key: `context.id`, except on a `coursera` platform, whose
 * `ondemand~<course id>!~<session id>` changes every two weeks as a public
 * course starts a new hidden session, so its course id alone.
 */
export function courseKeyFor(kind: LtiPlatformKind, contextId: string): string {
  if (kind !== 'coursera') return contextId;
  const match = /^ondemand~([^!]+)!~/.exec(contextId);
  return match ? match[1]! : contextId;
}

/** The lowercased host of an https URL, else null. */
export const hostOf = (value: string | null): string | null => {
  if (!value) return null;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' ? url.hostname.toLowerCase() : null;
  } catch {
    return null;
  }
};

/**
 * Reads a verified payload for `platform`, or names the first check it fails:
 * message type, version, target link URI (ours), sub, context id, deployment
 * id, `product_family_code` matching the platform's kind, the Canvas act-as
 * field, a course role (a context role or an Instructor sub-role), and a
 * tenant on a multi-tenant platform.
 */
export function readLaunchClaims(
  payload: Record<string, unknown>,
  platform: { id: string; kind: LtiPlatformKind; multi_tenant: boolean },
  {
    clientId,
    launchUrl,
    platformStamp,
    isLoginHint = () => false,
  }: {
    clientId: string;
    launchUrl: string;
    platformStamp: number;
    /** Whether a value is the login's own `login_hint` (`loginNamesUser`). */
    isLoginHint?: (value: string) => boolean;
  }
): LaunchClaims | { refused: ClaimRefusal } {
  if (payload[CLAIM.messageType] !== 'LtiResourceLinkRequest') return { refused: 'bad_message' };
  if (payload[CLAIM.version] !== '1.3.0') return { refused: 'bad_version' };
  if (payload[CLAIM.targetLinkUri] !== launchUrl) return { refused: 'bad_target' };
  const sub = keyText(payload.sub, 255);
  if (!sub) return { refused: 'no_sub' };
  const context = record(payload[CLAIM.context]);
  const contextId = keyText(context.id, 255);
  if (!contextId) return { refused: 'no_context' };
  const deploymentId = keyText(payload[CLAIM.deploymentId], 255);
  if (!deploymentId) return { refused: 'no_deployment' };
  if (sub === 'too_long' || contextId === 'too_long' || deploymentId === 'too_long') {
    return { refused: 'key_too_long' };
  }

  const toolPlatform = record(payload[CLAIM.toolPlatform]);
  if (!productFamilyMatches(platform.kind, toolPlatform.product_family_code)) {
    return { refused: 'product_family' };
  }

  const roles = readRoles(payload[CLAIM.roles]);
  const custom = record(payload[CLAIM.custom]);
  let actingId: string | null = null;
  if (platform.kind === 'canvas') {
    const field = custom.masquerading_user;
    // A tool set up without the field (no one is shown acting).
    if (typeof field !== 'string') return { refused: 'no_act_as_field' };
    if (field !== CANVAS_MASQUERADING_UNEXPANDED) {
      // Only a course's fake student (Student View) may arrive acting.
      if (!(roles.testUser && isLearnerLaunch(roles))) return { refused: 'act_as' };
      actingId = field.slice(0, 64);
    }
  }

  // No course role at all (Canvas launches a concluded enrollment with only
  // `system/person#User`): neither a learner nor staff, so nothing here acts on it.
  if (roles.context.length === 0 && !roles.instructorSubRole) return { refused: 'no_course_role' };

  const presentation = record(payload[CLAIM.launchPresentation]);
  const returnHost = hostOf(text(presentation.return_url, 2048));
  let tenant: string | null = null;
  if (platform.multi_tenant) {
    // Canvas: the host of the signed return URL, never Origin or Referer.
    const guid = platform.kind === 'canvas' ? returnHost : keyText(toolPlatform.guid, 255);
    if (guid === 'too_long') return { refused: 'key_too_long' };
    tenant = guid;
    if (!tenant) return { refused: 'no_tenant' };
  }

  const ags = record(payload[CLAIM.ags]);
  const nrps = record(payload[CLAIM.nrps]);
  // The resource link's id keys a grade target: never cut either.
  const resourceLink = record(payload[CLAIM.resourceLink]);
  const resourceLinkId = keyText(resourceLink.id, 255);
  if (resourceLinkId === 'too_long') return { refused: 'key_too_long' };
  const customText = (key: string) => text(custom[key], 255);
  return {
    platformId: platform.id,
    platformStamp,
    verifiedAt: Date.now(),
    clientId,
    deploymentId,
    sub,
    tenant,
    returnHost,
    name: text(payload.name, 200),
    shownName: launchDisplayName(payload),
    email: text(payload.email, 320),
    loginMatches: platform.kind === 'canvas' && loginNamesUser(payload, isLoginHint),
    roles,
    contextId,
    courseKey: courseKeyFor(platform.kind, contextId),
    contextTitle: text(context.title, 200),
    resourceLinkId,
    custom: {
      page: customText('page'),
      deck: customText('deck'),
      assignment: customText('assignment'),
      pageId: customText('page_id'),
      quizId: customText('quiz_id'),
    },
    actingId,
    agsLineitems: text(ags.lineitems, 2048),
    agsLineitem:
      // A URL scores are posted to: one too long is refused, never cut.
      Array.isArray(ags.scope) &&
      ags.scope.slice(0, 20).includes(AGS_SCORE_SCOPE) &&
      typeof ags.lineitem === 'string' &&
      ags.lineitem.length <= 2048
        ? text(ags.lineitem, 2048)
        : null,
    nrpsMemberships: text(nrps.context_memberships_url, 2048),
  };
}

// ─── Deep linking ─────────────────────────────────────────────────────────────

/** The deep linking settings claim (LTI Deep Linking 2.0). */
export const DEEP_LINKING_SETTINGS =
  'https://purl.imsglobal.org/spec/lti-dl/claim/deep_linking_settings';

/** The longest `data` a deep linking request may carry (echoed back unchanged). */
export const DEEP_LINK_DATA_MAX = 4096;

/** What a verified deep linking request carries forward, every field capped. */
export interface DeepLinkClaims {
  platformId: string;
  platformStamp: number;
  clientId: string;
  deploymentId: string;
  /** The tenant (multi-tenant platforms): the pinned host or guid. */
  tenant: string | null;
  contextId: string;
  courseKey: string;
  contextTitle: string | null;
  roles: LaunchRoles;
  /** Where the response is posted: the request's own `deep_link_return_url` (https). */
  returnUrl: string;
  acceptMultiple: boolean;
  /** The request's opaque `data`, echoed in the response; null when it sent none. */
  data: string | null;
}

export type DeepLinkRefusal =
  | 'bad_message'
  | 'bad_version'
  | 'no_context'
  | 'no_deployment'
  | 'product_family'
  | 'no_tenant'
  | 'key_too_long'
  | 'learner'
  | 'bad_settings'
  | 'no_return_url'
  | 'bad_data';

/**
 * Reads a verified deep linking request for `platform` (its own path: a
 * resource link launch is never read here, nor this one by
 * `readLaunchClaims`): message type `LtiDeepLinkingRequest`, version,
 * deployment id, context id, `product_family_code` matching the platform's
 * kind, a tenant on a multi-tenant platform, a staff role (no Learner-only
 * request), and settings that accept `ltiResourceLink` (`bad_settings`) with
 * an https return URL of at most 2048 characters (`no_return_url`). `data`
 * must be a string when present (`bad_data`; it is echoed unchanged).
 */
export function readDeepLinkingClaims(
  payload: Record<string, unknown>,
  platform: { id: string; kind: LtiPlatformKind; multi_tenant: boolean },
  { clientId, platformStamp }: { clientId: string; platformStamp: number }
): DeepLinkClaims | { refused: DeepLinkRefusal } {
  if (payload[CLAIM.messageType] !== 'LtiDeepLinkingRequest') return { refused: 'bad_message' };
  if (payload[CLAIM.version] !== '1.3.0') return { refused: 'bad_version' };
  const context = record(payload[CLAIM.context]);
  const contextId = keyText(context.id, 255);
  if (!contextId) return { refused: 'no_context' };
  const deploymentId = keyText(payload[CLAIM.deploymentId], 255);
  if (!deploymentId) return { refused: 'no_deployment' };
  if (contextId === 'too_long' || deploymentId === 'too_long') return { refused: 'key_too_long' };
  const toolPlatform = record(payload[CLAIM.toolPlatform]);
  if (!productFamilyMatches(platform.kind, toolPlatform.product_family_code)) {
    return { refused: 'product_family' };
  }
  const roles = readRoles(payload[CLAIM.roles]);
  if (roles.context.length === 0 || isLearnerLaunch(roles)) return { refused: 'learner' };

  const settings = record(payload[DEEP_LINKING_SETTINGS]);
  // A return URL too long is refused, never cut.
  const rawReturn = settings.deep_link_return_url;
  const returnUrl = typeof rawReturn === 'string' && rawReturn.length <= 2048 ? rawReturn : null;
  const returnHost = hostOf(returnUrl);
  if (!returnUrl || !returnHost) return { refused: 'no_return_url' };
  const acceptTypes = Array.isArray(settings.accept_types)
    ? settings.accept_types.slice(0, 20)
    : [];
  if (!acceptTypes.includes('ltiResourceLink')) return { refused: 'bad_settings' };
  let data: string | null = null;
  if (settings.data !== undefined && settings.data !== null) {
    if (typeof settings.data !== 'string' || settings.data.length > DEEP_LINK_DATA_MAX) {
      return { refused: 'bad_data' };
    }
    data = settings.data;
  }

  let tenant: string | null = null;
  if (platform.multi_tenant) {
    // Canvas: the host of a signed return URL (the launch's, else the deep
    // link's own), never Origin or Referer.
    const presentation = record(payload[CLAIM.launchPresentation]);
    const guid =
      platform.kind === 'canvas'
        ? (hostOf(text(presentation.return_url, 2048)) ?? returnHost)
        : keyText(toolPlatform.guid, 255);
    if (guid === 'too_long') return { refused: 'key_too_long' };
    tenant = guid;
    if (!tenant) return { refused: 'no_tenant' };
  }

  return {
    platformId: platform.id,
    platformStamp,
    clientId,
    deploymentId,
    tenant,
    contextId,
    courseKey: courseKeyFor(platform.kind, contextId),
    contextTitle: text(context.title, 200),
    roles,
    returnUrl,
    acceptMultiple: settings.accept_multiple === true,
    data,
  };
}
