/**
 * The LTI registry: platforms (LMSs Classmoji accepts launches from), installs
 * (one client ID + deployment ID registered on a platform) and course links
 * (one LMS course bound to one classroom). The launch itself reads
 * these; this module holds the rules for writing them.
 *
 * WHO
 *   - Platforms, install approval and course-link approval: platform admins,
 *     in apps/admin, each change with its `platform_audit_logs` row in the same
 *     transaction (the `audit` option; both or neither).
 *   - Registering an install (and withdrawing it before its first launch),
 *     unbinding a course and its `embedded` switch: the
 *     OWNER of an active, non-archived, non-example classroom
 *     (`ltiSetupRefusal`, read by the webapp's `admin.$class.settings.lti` and
 *     the MCP's `lti_*` tools), each change with its `audit_logs` row for the
 *     caller's actor (`LTI_CONNECTION`). Binding a course is launch-only.
 *   - While `LTI_ADMINS_ONLY` is on, that owner setup is for platform admins
 *     only. A launch reads no such flag: an approved install and course link
 *     take every learner the LMS vouches for.
 *
 * The LMS user key (`ltiUserKey`) names one LMS user everywhere.
 */

import { createHmac, randomUUID } from 'node:crypto';
import getPrisma from '@classmoji/database';
import type { LtiLearnerAccounts, LtiPlatformKind, Prisma } from '@classmoji/database/client';
import {
  NO_SERVICE_AUDIT,
  recordForActor,
  type AuditActor,
  type PlatformAuditRow,
  type ServiceAudit,
} from './audit.service.ts';
import { authSecret } from './authSecret.ts';
import {
  AGS_LINEITEM_READ_SCOPE,
  AGS_LINEITEM_SCOPE,
  AGS_SCORE_SCOPE,
  NRPS_SCOPE,
} from './ltiAgs.ts';
import { LTI_KEYS_MAX_BYTES, LtiFetchError, ltiFetchJson, ltiSigningKeys } from './ltiFetch.ts';
import { endLaunchSessions } from './sessionEpoch.ts';
import { isPlatformAdminId } from './staffPowers.ts';

// ─── Flags (in code) ──────────────────────────────────────────────────────────

/** LTI setup is open to platform admins only. */
export const LTI_ADMINS_ONLY = true;

/**
 * Classmoji-accounts mode, where a learner links their own account, may be
 * chosen on the bind screen and approved. Off, neither offers or takes it.
 */
export const LTI_CLASSMOJI_ACCOUNTS_READY = false;

let classmojiAccountsOverride: boolean | null = null;

/**
 * Whether Classmoji-accounts mode may be chosen and approved: the bind screen
 * offers it and the approval accepts it only while this is true. Reads the
 * flag in code; tests may turn it on with `setClassmojiAccountsReadyForTests`.
 */
export const classmojiAccountsReady = (): boolean =>
  classmojiAccountsOverride ?? LTI_CLASSMOJI_ACCOUNTS_READY;

/** Test-only switch for `classmojiAccountsReady` (refused outside tests). */
export function setClassmojiAccountsReadyForTests(value: boolean | null) {
  if (process.env.NODE_ENV !== 'test' && !process.env.VITEST) {
    throw new Error('setClassmojiAccountsReadyForTests is for tests only');
  }
  classmojiAccountsOverride = value;
}

/** Whether `userId` may see and use LTI setup. */
export const ltiOpenTo = (userId: string): boolean => !LTI_ADMINS_ONLY || isPlatformAdminId(userId);

/** Pending (unproven) installs one owner may hold, and one client address may have made. */
export const MAX_PENDING_INSTALLS_PER_OWNER = 5;
export const MAX_PENDING_INSTALLS_PER_IP = 10;

// ─── Errors ───────────────────────────────────────────────────────────────────

export type LtiRefusalCode =
  | 'not_found'
  | 'invalid_url'
  | 'invalid_id'
  | 'invalid_name'
  | 'platform_disabled'
  | 'issuer_taken'
  | 'platform_changed'
  | 'kind_frozen'
  | 'multi_tenant_frozen'
  | 'already_registered'
  | 'pending_cap_owner'
  | 'pending_cap_ip'
  | 'install_not_proven'
  | 'invalid_kind'
  | 'install_not_approved'
  | 'already_approved'
  | 'mode_conflict'
  | 'mode_not_canvas'
  | 'mode_not_ready'
  | 'course_bound'
  | 'requests_changed'
  | 'install_has_links'
  | 'keys_unreadable'
  | 'install_disabled'
  | 'link_disabled'
  | 'classroom_not_open'
  | 'install_proven'
  | 'canvas_host_required'
  | 'canvas_host_invalid'
  | 'canvas_host_not_canvas'
  | 'canvas_host_differs'
  | 'canvas_host_unset'
  | 'canvas_host_turned_off';

const MESSAGES: Record<LtiRefusalCode, string> = {
  not_found: 'Not found.',
  invalid_url: 'Enter an https address on a public host that is not Classmoji’s.',
  invalid_kind: 'Choose Canvas or Coursera.',
  invalid_name: 'Give the platform a name.',
  invalid_id: 'Client ID and deployment ID are each up to 255 visible characters, no spaces.',
  platform_disabled: 'That platform is turned off.',
  issuer_taken: 'Another platform has that issuer.',
  platform_changed:
    'This platform was changed after you opened this form. Reload the page, then edit it again.',
  kind_frozen: 'The kind cannot change once an install of the platform has been proven.',
  multi_tenant_frozen:
    'Multi-tenant cannot change once an install of the platform has been proven.',
  already_registered: 'That client ID and deployment ID are already registered.',
  pending_cap_owner: 'You have too many installs waiting for their first launch.',
  pending_cap_ip: 'Too many installs are waiting for their first launch from this network.',
  install_not_proven: 'The install has not had its first launch yet.',
  install_not_approved: 'The install is not approved.',
  already_approved: 'Already approved.',
  mode_conflict: 'Another link of this class requests the other learner-account mode.',
  mode_not_canvas: 'Classmoji-accounts mode needs every link of the class on a Canvas platform.',
  mode_not_ready: 'Classmoji-accounts mode is not available yet.',
  course_bound: 'That course is already linked to a class.',
  requests_changed:
    'The requests for this course changed after this page loaded. Reload it, then look again.',
  install_has_links:
    'This install has course links. Reject the ones waiting for approval; an approved one is ' +
    'unlinked by its class’s owner.',
  keys_unreadable:
    'Classmoji could not read a signing key from the keys URL. Check that it answers the ' +
    'platform’s key set (JWKS) over https.',
  install_disabled: 'That install is turned off.',
  link_disabled: 'That course link is turned off.',
  classroom_not_open: 'The class is not active, is archived or is an example class.',
  install_proven: 'The install has had its first launch; Classmoji support removes it.',
  canvas_host_required:
    'Enter your school’s Canvas address, as your browser shows it (canvas.school.edu, say).',
  canvas_host_invalid:
    'Enter the Canvas address as a host name only, like canvas.school.edu or ' +
    'school.instructure.com: no http://, no path and no port.',
  canvas_host_not_canvas: 'A Canvas address is only for a Canvas platform.',
  canvas_host_differs:
    'You registered this install with another Canvas address. Withdraw it, then register it ' +
    'again with this one.',
  canvas_host_unset:
    'You registered this install without a Canvas address. Withdraw it, then register it ' +
    'again with this one.',
  canvas_host_turned_off:
    'This install is turned off, so only Classmoji support can remove it. Ask them to, then ' +
    'register it again with this Canvas address.',
};

export class LtiRefusal extends Error {
  readonly code: LtiRefusalCode;
  /** A `not_found` for a row of another classroom (answered like a missing one, recorded apart). */
  readonly foreign: boolean;
  constructor(
    code: LtiRefusalCode,
    { foreign = false, message }: { foreign?: boolean; message?: string } = {}
  ) {
    super(message ?? MESSAGES[code]);
    this.name = 'LtiRefusal';
    this.code = code;
    this.foreign = foreign;
  }
}

const refuse = (code: LtiRefusalCode): never => {
  throw new LtiRefusal(code);
};

/**
 * Whether LTI may be set up in a classroom: active, not archived and not an
 * example. The owner's setup, a bind and a course link's approval read it.
 */
export const classTakesLti = (classroom: {
  status: string;
  is_archived: boolean;
  is_example: boolean;
}): boolean => classroom.status === 'ACTIVE' && !classroom.is_archived && !classroom.is_example;

// ─── The owner's gate ─────────────────────────────────────────────────────────

/** Why an OWNER may not set up LTI in this classroom, or null. */
export type LtiSetupRefusal = 'not_available' | 'not_accepted' | 'classroom_not_open';

/** What a surface answers an OWNER whose invite to the classroom is not accepted. */
export const LTI_NOT_ACCEPTED_TEXT = 'Accept your invite to this class to set up LTI.';

/**
 * The one rule every surface reads for the owner's LTI setup, after its own
 * OWNER gate: LTI open to the caller (`not_available`: answered as missing),
 * the caller's OWNER row accepted (`not_accepted`: owner setup is an accepted
 * owner's, as the course bind is), and the classroom active, not archived and
 * not an example (`classroom_not_open`: its course links can still be listed
 * and unlinked, and nothing else).
 */
export function ltiSetupRefusal(
  userId: string,
  classroom: { status: string; is_archived: boolean; is_example: boolean },
  ownerRow: { has_accepted_invite: boolean } | null | undefined
): LtiSetupRefusal | null {
  if (!ltiOpenTo(userId)) return 'not_available';
  if (!ownerRow?.has_accepted_invite) return 'not_accepted';
  return classTakesLti(classroom) ? null : 'classroom_not_open';
}

/**
 * The refusal reason every surface records a setup refusal under (an LTI
 * that is not open to the caller is answered as missing and recorded
 * nowhere).
 */
export const LTI_SETUP_REFUSAL_REASONS = {
  not_accepted: 'role',
  classroom_not_open: 'feature_off',
} as const satisfies Record<Exclude<LtiSetupRefusal, 'not_available'>, string>;

// ─── Keys and URLs ────────────────────────────────────────────────────────────

/**
 * An install's or course link's state as owners see it (a course link has no
 * `proven_at`: it exists only after a launch proved it).
 */
export const ltiRowState = (row: {
  approved_at: Date | null;
  disabled_at: Date | null;
  proven_at?: Date | null;
}) =>
  row.disabled_at
    ? ('disabled' as const)
    : row.approved_at
      ? ('approved' as const)
      : row.proven_at === null
        ? ('awaiting_first_launch' as const)
        : ('awaiting_approval' as const);

/**
 * A key part with `%`, `|` and whitespace percent-encoded (UTF-8, as
 * `encodeURIComponent` writes them): every `%` left starts an escape, so two
 * different parts never encode alike, and no part holds the separator.
 */
const keyPart = (part: string): string => part.replace(/[%|\s]/gu, c => encodeURIComponent(c));

/**
 * `<platform id>|<sub>`, or `<platform id>|<tenant>|<sub>` on a multi-tenant
 * platform, each part encoded (`keyPart`), so no two LMS users share a key
 * (a sub such as `auth0|123` is kept, as `auth0%7C123`).
 */
export function ltiUserKey(
  platform: { id: string; multi_tenant: boolean },
  sub: string,
  tenant?: string | null
): string {
  if (!sub) throw new Error('An LMS user key names its sub');
  if (platform.multi_tenant) {
    if (!tenant) throw new Error('A multi-tenant platform names its tenant');
    return `${platform.id}|${keyPart(tenant)}|${keyPart(sub)}`;
  }
  return `${platform.id}|${keyPart(sub)}`;
}

const hostOf = (value: string | undefined): string | null => {
  if (!value) return null;
  try {
    return new URL(value).hostname.toLowerCase().replace(/\.$/, '') || null;
  } catch {
    return null;
  }
};

/** Classmoji's own hosts and domains (a platform URL never names one). */
function classmojiHosts(env: NodeJS.ProcessEnv = process.env) {
  const hosts = new Set<string>();
  for (const value of [
    env.WEBAPP_URL,
    env.PAGES_URL,
    env.SLIDES_URL,
    env.MCP_PUBLIC_URL,
    env.CONTENT_DELIVERY_ORIGIN,
    env.COLLAB_URL,
  ]) {
    const host = hostOf(value);
    if (host) hosts.add(host);
  }
  const domains = new Set(['classmoji.io']);
  const base = (env.SITE_BASE_DOMAIN || '')
    .trim()
    .toLowerCase()
    .replace(/^\.+|\.+$/g, '');
  if (base) domains.add(base);
  return { hosts, domains: [...domains] };
}

const IP_LITERAL = /^(?:\d{1,3}(?:\.\d{1,3}){3}|\[[0-9a-f:.]+\])$/i;
const PRIVATE_SUFFIXES = ['localhost', 'local', 'internal', 'localdomain', 'home.arpa'];

function hostRefused(host: string): boolean {
  if (!host.includes('.') || IP_LITERAL.test(host)) return true;
  if (PRIVATE_SUFFIXES.some(suffix => host === suffix || host.endsWith(`.${suffix}`))) return true;
  const { hosts, domains } = classmojiHosts();
  return hosts.has(host) || domains.some(domain => host === domain || host.endsWith(`.${domain}`));
}

/**
 * A platform URL as stored: https, the default port, no credentials, a public
 * name that is not Classmoji's. Null when refused. With `pattern`, the host may
 * begin with one `*.` label (an API origin completed by each install's host).
 */
export function normalizeLtiUrl(
  raw: string,
  { origin = false, pattern = false } = {}
): string | null {
  const text = raw.trim();
  const wildcard = pattern && /^https:\/\/\*\./i.test(text);
  let url: URL;
  try {
    url = new URL(wildcard ? text.replace('*.', 'wildcard-label.') : text);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' || url.port !== '' || url.username || url.password) return null;
  if (url.hash) return null;
  const host = url.hostname.toLowerCase().replace(/\.$/, '');
  const realHost = wildcard ? host.replace(/^wildcard-label\./, '') : host;
  if (wildcard && realHost.split('.').length < 2) return null;
  if (!/^[a-z0-9.-]+$/.test(realHost)) return null;
  if (hostRefused(realHost)) return null;
  if (origin) {
    if ((url.pathname !== '/' && url.pathname !== '') || url.search) return null;
    return `https://${wildcard ? `*.${realHost}` : realHost}`;
  }
  return `https://${host}${url.pathname}${url.search}`;
}

const DEFAULT_ROUTES = {
  login: '/lti/login',
  launch: '/lti/launch',
  jwks: '/lti/jwks.json',
};

/** The Canvas custom field the act-as check reads (Canvas variable substitution). */
export const CANVAS_MASQUERADING_FIELD = 'masquerading_user=$Canvas.masqueradingUser.userId';

/** The URLs an LMS is given for Classmoji, from the webapp's origin. */
export function ltiToolUrls(webappUrl: string | undefined = process.env.WEBAPP_URL) {
  let origin: string;
  try {
    origin = new URL(webappUrl ?? '').origin;
  } catch {
    return null;
  }
  return {
    loginUrl: `${origin}${DEFAULT_ROUTES.login}`,
    redirectUrl: `${origin}${DEFAULT_ROUTES.launch}`,
    targetLinkUrl: `${origin}${DEFAULT_ROUTES.launch}`,
    jwksUrl: `${origin}${DEFAULT_ROUTES.jwks}`,
    canvasCustomFields: CANVAS_MASQUERADING_FIELD,
  };
}

/**
 * The LTI Advantage permissions (scopes) an install grants Classmoji, as the
 * owner's setup screen and MCP `lti_connections_list` list them: each scope's
 * URL, its name, when Classmoji uses it, and what for. The URLs are the ones
 * the token requests name (`ltiAgs.ts`).
 */
export const LTI_PERMISSIONS = [
  {
    scope: AGS_SCORE_SCOPE,
    name: 'Scores',
    needed: 'always',
    use: "Sends learners' grades to the LMS.",
  },
  {
    scope: AGS_LINEITEM_READ_SCOPE,
    name: 'Line items, read only',
    needed: 'always',
    use: 'Checks whether an LMS item whose score was refused was removed.',
  },
  {
    scope: AGS_LINEITEM_SCOPE,
    name: 'Line items',
    needed: 'gradebook_sync',
    use: 'Makes a gradebook column for each assignment.',
  },
  {
    scope: NRPS_SCOPE,
    name: 'Names and roles',
    needed: 'roster',
    use:
      'Reads the course roster: for gradebook sync, and to match learners with their ' +
      'Classmoji accounts in a class whose learners use them (needed then even with gradebook ' +
      'sync off).',
  },
] as const;

/** The client address as stored on a pending install: a keyed hash, never the address. */
export function requestIpKey(ip: string | null | undefined): string | null {
  if (!ip) return null;
  const secret = authSecret('the install request address');
  return createHmac('sha256', `classmoji:lti-request-ip:${secret}`).update(ip).digest('hex');
}

/**
 * The API origin a proven install holds. A Canvas install on a Canvas
 * platform, with the address its owner registered (`canvas_host`): on a
 * pattern platform, that address's origin (a host the pattern covers, or the
 * school's own host, which the proof launch's signed return URL named); on a
 * single-origin platform, that origin. Any other install: `installApiOrigin`
 * of its pinned host.
 */
export function provenApiOrigin(
  platform: { api_origin: string; kind: string },
  install: { canvas_host: string | null },
  pinnedHost: string | null
): string | null {
  const canvasHost = platform.kind === 'canvas' ? install.canvas_host : null;
  if (canvasHost && platform.api_origin.startsWith('https://*.')) return `https://${canvasHost}`;
  return installApiOrigin(platform, canvasHost ?? pinnedHost);
}

/**
 * An install's API origin: the platform's, or its host pattern
 * (`https://*.instructure.com`) completed by the install's pinned host. Null
 * when the host does not fit the pattern (a bearer then goes nowhere).
 */
export function installApiOrigin(
  platform: { api_origin: string },
  tenantHost: string | null
): string | null {
  if (!platform.api_origin.startsWith('https://*.')) return platform.api_origin;
  const suffix = platform.api_origin.slice('https://*'.length);
  if (!tenantHost || !tenantHost.endsWith(suffix) || tenantHost.length <= suffix.length) {
    return null;
  }
  return `https://${tenantHost}`;
}

/**
 * Reads a platform's keys URL as a launch does (`ltiFetch`, the key set's byte
 * cap, the same key-set check, `ltiSigningKeys`) and refuses
 * (`keys_unreadable`) unless it answers a key set holding an RSA signing key.
 * Run when a platform is saved, before anything is written.
 */
export async function probePlatformKeys(keysUrl: string): Promise<void> {
  let body: unknown;
  try {
    body = await ltiFetchJson(keysUrl, { maxBytes: LTI_KEYS_MAX_BYTES, timeoutMs: 10_000 });
  } catch (error) {
    if (error instanceof LtiFetchError) refuse('keys_unreadable');
    throw error;
  }
  if (!ltiSigningKeys(body)) refuse('keys_unreadable');
}

/** How a platform save reads its keys (a test passes its own). */
export type KeysProbe = (keysUrl: string) => Promise<void>;

// ─── Platforms (platform admins) ──────────────────────────────────────────────

export interface PlatformInput {
  name: string;
  issuer: string;
  auth_url: string;
  keys_url: string;
  multi_tenant: boolean;
  api_origin: string;
  token_url: string;
  kind: LtiPlatformKind;
}

type Db = ReturnType<typeof getPrisma>;

/** Writes `change` and the platform row in one transaction (both or neither). */
async function withPlatformAudit<T>(
  change: Prisma.PrismaPromise<T>,
  audit: PlatformAuditRow | undefined,
  db: Db = getPrisma()
): Promise<T> {
  if (!audit) return change;
  const [result] = await db.$transaction([change, db.platformAuditLog.create({ data: audit })]);
  return result;
}

/**
 * The platform kinds: both initiate a login with a POST from their own pages,
 * which is what `/lti/login` checks (`initiationOriginAllowed`). A kind whose
 * initiations cannot be checked so is not one Classmoji accepts.
 */
export const LTI_PLATFORM_KINDS = [
  'canvas',
  'coursera',
] as const satisfies readonly LtiPlatformKind[];

/** Whether a platform URL (or an origin pattern) is on coursera.org or a host under it. */
const onCoursera = (url: string): boolean => {
  const host = new URL(url.replace('*.', '')).hostname;
  return host === 'coursera.org' || host.endsWith('.coursera.org');
};

/**
 * A platform as typed, checked and normalized: refused for a kind that is not
 * one of `LTI_PLATFORM_KINDS`, or for a URL that is not acceptable, naming the
 * field. Coursera is one service: the addresses that decide whose launches
 * and answers a platform's are (issuer, keys, token, API) are on coursera.org.
 * Canvas is run by schools on their own hosts, so its addresses are free.
 */
export function checkPlatformInput(input: PlatformInput): PlatformInput {
  if (!(LTI_PLATFORM_KINDS as readonly string[]).includes(input.kind)) refuse('invalid_kind');
  const issuer = input.issuer.trim();
  const badField = (label: string, message = MESSAGES.invalid_url): never => {
    throw new LtiRefusal('invalid_url', { message: `${label}: ${message}` });
  };
  // The issuer is matched against `iss` as written; it is an https URL of the LMS.
  if (normalizeLtiUrl(issuer) === null) badField('Issuer');
  const auth_url = normalizeLtiUrl(input.auth_url) ?? badField('Authorization URL');
  const keys_url = normalizeLtiUrl(input.keys_url) ?? badField('Keys URL');
  const token_url = normalizeLtiUrl(input.token_url) ?? badField('Token URL');
  const api_origin =
    normalizeLtiUrl(input.api_origin, { origin: true, pattern: input.multi_tenant }) ??
    badField(
      'API origin',
      !input.multi_tenant && input.api_origin.trim().startsWith('https://*.')
        ? 'https://*.host is for a multi-tenant platform. Turn on Multi-tenant, or enter one host.'
        : `${MESSAGES.invalid_url} No path.`
    );
  if (input.kind === 'coursera') {
    for (const [label, url] of [
      ['Issuer', issuer],
      ['Keys URL', keys_url],
      ['Token URL', token_url],
      ['API origin', api_origin],
    ] as const) {
      if (!onCoursera(url)) badField(label, 'A Coursera platform’s address is on coursera.org.');
    }
  }
  const name = input.name.trim().slice(0, 120);
  if (!name) refuse('invalid_name');
  return {
    name,
    issuer,
    auth_url,
    keys_url,
    token_url,
    api_origin,
    multi_tenant: input.multi_tenant,
    kind: input.kind,
  };
}

export const listPlatforms = (db: Db = getPrisma()) =>
  db.ltiPlatform.findMany({
    orderBy: { name: 'asc' },
    include: { _count: { select: { installs: true, course_links: true } } },
  });

/**
 * Whether the platform's kind and `multi_tenant` can no longer change
 * (`platformFrozen`, the rule an edit is refused by): for apps/admin's form,
 * which shows them as fixed.
 */
export const isPlatformFrozen = (
  platform: { id: string; once_proven: boolean },
  db: Db = getPrisma()
): Promise<boolean> => platformFrozen(platform.id, platform.once_proven, db);

/** Adds a platform, once its keys URL answers a key set (`probePlatformKeys`). */
export async function createPlatform(
  input: PlatformInput,
  {
    audit,
    probeKeys = probePlatformKeys,
  }: { audit?: (platformId: string) => PlatformAuditRow; probeKeys?: KeysProbe } = {},
  db: Db = getPrisma()
) {
  const data = checkPlatformInput(input);
  if (await db.ltiPlatform.findUnique({ where: { issuer: data.issuer }, select: { id: true } })) {
    refuse('issuer_taken');
  }
  await probeKeys(data.keys_url);
  const id = randomUUID();
  return withPlatformAudit(db.ltiPlatform.create({ data: { id, ...data } }), audit?.(id), db);
}

/** The most install ids a platform edit names in its audit row (counts are always whole). */
export const PLATFORM_EDIT_AUDIT_IDS = 20;

/** What a platform edit changed beyond the platform row. */
export interface PlatformEditResult {
  /** The fields it changed, by name, against the row as the edit found it. */
  changed: (keyof PlatformInput)[];
  /** The platform's new `updated_at`. */
  updatedAt: Date;
  /** How many installs' approval it cleared (an admin approves them again). */
  unapprovedCount: number;
  /** The first PLATFORM_EDIT_AUDIT_IDS of them, by id. */
  unapprovedInstalls: string[];
  /** How many proven installs' API origin or token URL it moved. */
  movedCount: number;
  /** The first PLATFORM_EDIT_AUDIT_IDS of them, by id. */
  movedInstalls: string[];
  /**
   * How many users' launch sessions it ended (an issuer, auth URL, keys URL or
   * `multi_tenant` change).
   */
  endedSessionUsers: number;
}

/** The host an install was pinned to at its proof launch (the signed return URL's host). */
function pinnedHost(install: { api_origin: string | null; proof_launch: Prisma.JsonValue }) {
  const proof = install.proof_launch as { host?: unknown } | null;
  if (proof && typeof proof.host === 'string' && proof.host) return proof.host.toLowerCase();
  return hostOf(install.api_origin ?? undefined);
}

/**
 * The fields whose edit clears the platform's installs' approval.
 * `multi_tenant` decides the LMS user keys (`ltiUserKey`), so it is here too.
 */
const APPROVAL_FIELDS = [
  'issuer',
  'auth_url',
  'keys_url',
  'token_url',
  'api_origin',
  'multi_tenant',
] as const;

/**
 * Whether the platform's kind and `multi_tenant` are frozen: it has a proven
 * install, or had one (`once_proven`, set when a proven install is deleted),
 * or holds an LMS user row keyed by it (`<platform id>|…`: a classroom or
 * course identity, an `lti` account, a launch block). Deleting its installs
 * never reopens them.
 */
async function platformFrozen(
  id: string,
  onceProven: boolean,
  db: Db | Prisma.TransactionClient
): Promise<boolean> {
  if (onceProven) return true;
  const keyed = { startsWith: `${id}|` };
  const reads = [
    () =>
      db.ltiInstall.findFirst({
        where: { platform_id: id, proven_at: { not: null } },
        select: { id: true },
      }),
    () => db.ltiClassroomIdentity.findFirst({ where: { user_key: keyed }, select: { id: true } }),
    () => db.ltiCourseIdentity.findFirst({ where: { user_key: keyed }, select: { id: true } }),
    () =>
      db.account.findFirst({
        where: { provider_id: 'lti', account_id: keyed },
        select: { id: true },
      }),
    () => db.ltiLaunchBlock.findFirst({ where: { user_key: keyed }, select: { id: true } }),
  ];
  // One at a time: a transaction's queries run in turn anyway.
  for (const read of reads) if (await read()) return true;
  return false;
}

/**
 * The edit's refusals against the platform as `current` holds it: the kind
 * and `multi_tenant` (which decides the LMS user keys) are frozen
 * (`platformFrozen`), and a new issuer must be free.
 */
async function refuseEdit(
  id: string,
  current: { kind: string; issuer: string; multi_tenant: boolean; once_proven: boolean },
  data: PlatformInput,
  db: Db | Prisma.TransactionClient
) {
  const kindChanges = data.kind !== current.kind;
  const tenancyChanges = data.multi_tenant !== current.multi_tenant;
  if ((kindChanges || tenancyChanges) && (await platformFrozen(id, current.once_proven, db))) {
    refuse(kindChanges ? 'kind_frozen' : 'multi_tenant_frozen');
  }
  if (data.issuer !== current.issuer) {
    const taken = await db.ltiPlatform.findUnique({
      where: { issuer: data.issuer },
      select: { id: true },
    });
    if (taken) refuse('issuer_taken');
  }
}

/**
 * Edits a platform, once its keys URL answers a key set (`probePlatformKeys`).
 * The probe runs first, outside the transaction. In one transaction with its
 * audit row, the edit locks the platform row first (an install's proof launch
 * reads the row under a share lock, so it proves under the platform before
 * the edit or after it, never between), reads it again under that lock, and
 * decides everything below from that read (the refusals included), never from
 * a read taken before the probe:
 *   - its installs are locked, by id; every proven one's API origin and token
 *     URL follow the platform's (a host pattern completed by the install's
 *     pinned host; null when that host no longer fits it), in one statement,
 *     so a launch and a grade post read the new ones;
 *   - a change of the issuer, auth URL, keys URL, token URL, API origin or
 *     `multi_tenant` clears every install's approval (an admin approves them
 *     again); a change of the name or the kind alone clears none;
 *   - a change of the issuer, auth URL, keys URL or `multi_tenant` ends the
 *     platform's launch sessions (`endLaunchSessions`): they were opened
 *     under what it replaces.
 *     A change of the API origin or token URL alone deletes no session, but
 *     its cleared approval ends each one at its next read (a session stands
 *     only under an approved install) and refuses launches until an admin
 *     approves the install again;
 *   - the platform's `updated_at` moves, which is the stamp every process
 *     compares its cached keys and access tokens against (`platformStamp`):
 *     what was cached before the edit is not used after it.
 * With `seenAt` (the `updated_at` the form was opened with), an edit of a
 * platform changed since is refused (`platform_changed`), so a form left open
 * never puts back what another admin replaced.
 * The audit row gets counts and at most PLATFORM_EDIT_AUDIT_IDS ids of each.
 */
export async function updatePlatform(
  id: string,
  input: PlatformInput,
  {
    audit,
    probeKeys = probePlatformKeys,
    seenAt,
  }: {
    audit?: (result: PlatformEditResult) => PlatformAuditRow;
    probeKeys?: KeysProbe;
    /** Milliseconds; NaN (a form that names none) is refused like any other. */
    seenAt?: number;
  } = {},
  db: Db = getPrisma()
): Promise<PlatformEditResult> {
  const data = checkPlatformInput(input);
  // Refused early, before the probe; decided again under the lock.
  const seen = await db.ltiPlatform.findUnique({ where: { id } });
  if (!seen) return refuse('not_found');
  const refuseStale = (row: { updated_at: Date }) => {
    if (seenAt !== undefined && seenAt !== row.updated_at.getTime()) refuse('platform_changed');
  };
  refuseStale(seen);
  await refuseEdit(id, seen, data, db);
  await probeKeys(data.keys_url);
  return db.$transaction(
    async tx => {
      await tx.$queryRaw`SELECT id FROM lti_platforms WHERE id = ${id} FOR UPDATE`;
      const current = await tx.ltiPlatform.findUnique({ where: { id } });
      if (!current) return refuse('not_found');
      refuseStale(current);
      await refuseEdit(id, current, data, tx);
      const changed = (Object.keys(data) as (keyof PlatformInput)[]).filter(
        field => data[field] !== current[field]
      );
      const endsSessions =
        data.issuer !== current.issuer ||
        data.auth_url !== current.auth_url ||
        data.keys_url !== current.keys_url ||
        data.multi_tenant !== current.multi_tenant;
      const clearsApprovals = APPROVAL_FIELDS.some(field => data[field] !== current[field]);
      const { updated_at: updatedAt } = await tx.ltiPlatform.update({ where: { id }, data });
      const installs = await tx.$queryRaw<
        {
          id: string;
          proven_at: Date | null;
          approved_at: Date | null;
          api_origin: string | null;
          token_url: string | null;
          proof_launch: Prisma.JsonValue;
          canvas_host: string | null;
        }[]
      >`
        SELECT id, proven_at, approved_at, api_origin, token_url, proof_launch, canvas_host
        FROM lti_installs WHERE platform_id = ${id}
        ORDER BY id FOR UPDATE`;
      const moves = installs.flatMap(install => {
        if (!install.proven_at) return [];
        const api_origin = provenApiOrigin(data, install, pinnedHost(install));
        if (api_origin === install.api_origin && data.token_url === install.token_url) return [];
        return [{ id: install.id, api_origin }];
      });
      if (moves.length > 0) {
        await tx.$executeRaw`
          UPDATE lti_installs AS i
          SET api_origin = m.api_origin, token_url = ${data.token_url}, updated_at = now()
          FROM unnest(${moves.map(m => m.id)}::text[], ${moves.map(m => m.api_origin)}::text[])
            AS m(id, api_origin)
          WHERE i.id = m.id`;
      }
      const unapproved = clearsApprovals ? installs.filter(i => i.approved_at).map(i => i.id) : [];
      if (unapproved.length > 0) {
        await tx.ltiInstall.updateMany({
          where: { platform_id: id, approved_at: { not: null } },
          data: { approved_at: null, approved_by: null },
        });
      }
      const endedSessionUsers = endsSessions
        ? (await endLaunchSessions({ platformId: id }, tx))[0].users
        : 0;
      const result: PlatformEditResult = {
        changed,
        updatedAt,
        unapprovedCount: unapproved.length,
        unapprovedInstalls: unapproved.slice(0, PLATFORM_EDIT_AUDIT_IDS),
        movedCount: moves.length,
        movedInstalls: moves.slice(0, PLATFORM_EDIT_AUDIT_IDS).map(m => m.id),
        endedSessionUsers,
      };
      if (audit) await tx.platformAuditLog.create({ data: audit(result) });
      return result;
    },
    { timeout: 15_000 }
  );
}

/**
 * The stamp a cache of a platform's keys or of an install's access token is
 * kept under: the platform row's `updated_at`, which every edit moves. A
 * reader holding the row compares its stamp with the cached one and drops
 * what was cached under another.
 */
export const platformStamp = (platform: { updated_at: Date }): number =>
  platform.updated_at.getTime();

/**
 * What stops a row's launches from above it: its platform or install turned
 * off, or its install waiting for an approval (its first, or one a platform
 * edit took back). Null when nothing above it does; the row's own state is
 * `ltiRowState`. The one rule apps/admin, Settings → LTI and
 * `lti_connections_list` read.
 */
export type LtiLaunchStop = 'platform_off' | 'install_off' | 'install_not_approved';

export const ltiLaunchStop = (row: {
  platform: { disabled_at: Date | null };
  install?: { disabled_at: Date | null; approved_at: Date | null };
}): LtiLaunchStop | null =>
  row.platform.disabled_at
    ? 'platform_off'
    : row.install?.disabled_at
      ? 'install_off'
      : row.install && !row.install.approved_at
        ? 'install_not_approved'
        : null;

/** Turns a platform off or on; off ends the confined sessions of its course links. */
export function setPlatformDisabled(
  id: string,
  disabled: boolean,
  { audit }: { audit?: PlatformAuditRow } = {},
  db: Db = getPrisma()
) {
  return db.$transaction(async tx => {
    const platform = await tx.ltiPlatform.update({
      where: { id },
      data: { disabled_at: disabled ? new Date() : null },
    });
    if (disabled) await endLaunchSessions({ platformId: id }, tx);
    if (audit) await tx.platformAuditLog.create({ data: audit });
    return platform;
  });
}

// ─── Installs ─────────────────────────────────────────────────────────────────

/** The registry as apps/admin lists it (approval data included: admin screens only). */
export const listInstallsForAdmin = (db: Db = getPrisma()) =>
  db.ltiInstall.findMany({
    orderBy: { created_at: 'desc' },
    include: {
      platform: { select: { id: true, name: true, kind: true, disabled_at: true } },
      _count: { select: { course_links: true } },
    },
  });

export interface RegisterInstallInput {
  platformId: string;
  clientId: string;
  deploymentId: string;
  /** A Canvas platform's: the school's Canvas address, as typed. Any other kind: none. */
  canvasHost?: string | null;
  userId: string;
  ip: string | null;
}

const ID_TEXT = /^[\x21-\x7e]{1,255}$/;

/** A host name of at least two labels whose last starts with a letter (no IP literal). */
const CANVAS_HOST_RE =
  /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

/**
 * A school's Canvas address as an OWNER types it, normalised to a bare host
 * name (lower case), or null when it is not one: a host as the browser bar
 * shows it, optionally with `https://` before it and one `/` after it; no
 * path, query, port or credentials, at most 253 characters, a public name that
 * is not Classmoji's (`normalizeLtiUrl`'s rule).
 */
export function normalizeCanvasHost(raw: string): string | null {
  let host = raw.trim().toLowerCase();
  if (host.startsWith('https://')) host = host.slice('https://'.length);
  if (host.endsWith('/')) host = host.slice(0, -1);
  if (!CANVAS_HOST_RE.test(host)) return null;
  return normalizeLtiUrl(`https://${host}`, { origin: true }) === `https://${host}` ? host : null;
}

/**
 * An OWNER registers a client ID + deployment ID on a platform, awaiting its
 * proof launch. Several owners may register the same one; the first
 * proof launch wins. Refused when a proven install already holds it, and past
 * the pending caps per owner and per client address. Writes the audit row for
 * `actor` in `classroomId` (the classroom whose settings it was made from).
 */
/**
 * The owner's own pending install of a triple, registered again: its address
 * is never changed in place, so another address is refused with the step the
 * owner can take (withdraw and register again, or, for an install a platform
 * admin turned off, which they can't withdraw, ask Classmoji support).
 */
function refuseOtherAddress(
  mine: { canvas_host: string | null; disabled_at: Date | null },
  canvasHost: string | null
) {
  if (mine.canvas_host === canvasHost) return;
  if (mine.disabled_at) refuse('canvas_host_turned_off');
  refuse(mine.canvas_host ? 'canvas_host_differs' : 'canvas_host_unset');
}

export async function registerInstall(
  input: RegisterInstallInput,
  { actor, classroomId }: { actor: AuditActor | null; classroomId: string },
  db: Db = getPrisma()
) {
  const clientId = input.clientId.trim();
  const deploymentId = input.deploymentId.trim();
  if (!ID_TEXT.test(clientId) || !ID_TEXT.test(deploymentId)) refuse('invalid_id');
  const platform = await db.ltiPlatform.findUnique({ where: { id: input.platformId } });
  if (!platform) return refuse('not_found');
  if (platform.disabled_at) refuse('platform_disabled');
  // A Canvas install names the school's Canvas address; no other kind has one.
  const typedHost = input.canvasHost?.trim() ? input.canvasHost : null;
  let canvasHost: string | null = null;
  if (platform.kind === 'canvas') {
    if (!typedHost) refuse('canvas_host_required');
    canvasHost = normalizeCanvasHost(typedHost!);
    if (!canvasHost) refuse('canvas_host_invalid');
  } else if (typedHost) {
    refuse('canvas_host_not_canvas');
  }

  const triple = { platform_id: platform.id, client_id: clientId, deployment_id: deploymentId };
  const proven = await db.ltiInstall.findFirst({
    where: { ...triple, proven_at: { not: null } },
    select: { id: true },
  });
  if (proven) refuse('already_registered');
  const mine = await db.ltiInstall.findFirst({
    where: { ...triple, proven_at: null, registered_by: input.userId },
  });
  if (mine) {
    refuseOtherAddress(mine, canvasHost);
    return { install: mine, created: false, audit: NO_SERVICE_AUDIT };
  }

  const ipKey = requestIpKey(input.ip);
  const [ownerPending, ipPending] = await Promise.all([
    db.ltiInstall.count({ where: { registered_by: input.userId, proven_at: null } }),
    ipKey ? db.ltiInstall.count({ where: { request_ip: ipKey, proven_at: null } }) : 0,
  ]);
  if (ownerPending >= MAX_PENDING_INSTALLS_PER_OWNER) refuse('pending_cap_owner');
  if (ipPending >= MAX_PENDING_INSTALLS_PER_IP) refuse('pending_cap_ip');

  let install;
  try {
    install = await db.ltiInstall.create({
      data: { ...triple, canvas_host: canvasHost, registered_by: input.userId, request_ip: ipKey },
    });
  } catch (error) {
    // The same owner's racing registration (lti_installs_pending_registrant_key).
    if ((error as { code?: string }).code === 'P2002') {
      const existing = await db.ltiInstall.findFirst({
        where: { ...triple, proven_at: null, registered_by: input.userId },
      });
      if (existing) {
        refuseOtherAddress(existing, canvasHost);
        return { install: existing, created: false, audit: NO_SERVICE_AUDIT };
      }
    }
    throw error;
  }
  const audit: ServiceAudit = await recordForActor(actor, {
    classroomId,
    resourceType: 'LTI_CONNECTION',
    resourceId: install.id,
    action: 'CREATE',
    // The address is typed text: the row says only that one was given.
    data: {
      kind: 'install',
      platform_id: platform.id,
      ...(canvasHost ? { canvas_host_set: true } : {}),
    },
  });
  return { install, created: true, audit };
}

/**
 * The OWNER who registered an install withdraws it while it waits for its
 * first launch (so it no longer counts toward their pending installs). One
 * conditional delete, so a proof launch that locks the row first wins and the
 * withdrawal is refused. Another owner's install, or none, answers as missing;
 * a proven one is refused (`install_proven`), and so is one a platform admin
 * switched off (`install_disabled`: the switch-off stands until they change
 * it). Writes the audit row for `actor` in `classroomId` (the classroom whose
 * settings it was withdrawn from).
 */
export async function withdrawInstall(
  {
    installId,
    userId,
    classroomId,
    actor,
  }: { installId: string; userId: string; classroomId: string; actor: AuditActor | null },
  db: Db = getPrisma()
) {
  const install = await db.ltiInstall.findUnique({
    where: { id: installId },
    select: {
      id: true,
      platform_id: true,
      registered_by: true,
      proven_at: true,
      disabled_at: true,
    },
  });
  if (!install || install.registered_by !== userId) return refuse('not_found');
  if (install.proven_at) refuse('install_proven');
  if (install.disabled_at) refuse('install_disabled');
  const { count } = await db.ltiInstall.deleteMany({
    where: { id: installId, registered_by: userId, proven_at: null, disabled_at: null },
  });
  if (count === 0) {
    const still = await db.ltiInstall.findUnique({
      where: { id: installId },
      select: { proven_at: true, disabled_at: true },
    });
    if (!still) return refuse('not_found');
    return refuse(still.proven_at ? 'install_proven' : 'install_disabled');
  }
  const audit = await recordForActor(actor, {
    classroomId,
    resourceType: 'LTI_CONNECTION',
    resourceId: installId,
    action: 'DELETE',
    data: { kind: 'install', platform_id: install.platform_id },
  });
  return { withdrawn: true as const, audit };
}

/**
 * Approves a proven install. Refused before its proof launch, and while it or
 * its platform is turned off.
 * Checked and written in one transaction holding the platform row (FOR SHARE)
 * and the install row (FOR UPDATE), the order a platform edit locks them in,
 * so an edit that clears approvals either commits first (and is read here) or
 * waits for this approval and clears it.
 */
export async function approveInstall(
  id: string,
  adminId: string,
  { audit }: { audit?: PlatformAuditRow } = {},
  db: Db = getPrisma()
) {
  return db.$transaction(async tx => {
    await tx.$queryRaw`
      SELECT p.id FROM lti_platforms p
      WHERE p.id = (SELECT platform_id FROM lti_installs WHERE id = ${id})
      FOR SHARE`;
    await tx.$queryRaw`SELECT id FROM lti_installs WHERE id = ${id} FOR UPDATE`;
    const install = await tx.ltiInstall.findUnique({ where: { id }, include: { platform: true } });
    if (!install) return refuse('not_found');
    if (!install.proven_at) refuse('install_not_proven');
    if (install.disabled_at) refuse('install_disabled');
    if (install.platform.disabled_at) refuse('platform_disabled');
    if (install.approved_at) refuse('already_approved');
    const approved = await tx.ltiInstall.update({
      where: { id },
      data: { approved_at: new Date(), approved_by: adminId },
    });
    if (audit) await tx.platformAuditLog.create({ data: audit });
    return approved;
  });
}

/** Turns an install off or on; off ends the confined sessions of its course links. */
export function setInstallDisabled(
  id: string,
  disabled: boolean,
  { audit }: { audit?: PlatformAuditRow } = {},
  db: Db = getPrisma()
) {
  return db.$transaction(async tx => {
    const install = await tx.ltiInstall.update({
      where: { id },
      data: { disabled_at: disabled ? new Date() : null },
    });
    if (disabled) await endLaunchSessions({ installId: id }, tx);
    if (audit) await tx.platformAuditLog.create({ data: audit });
    return install;
  });
}

/**
 * Rejects (deletes) an install that has no course links. The install row is
 * locked, so no course link can be added between the check and the delete (a
 * link's insert waits on that lock), and the delete never cascades to a link.
 * The platform row is locked before it (the order a platform edit takes
 * them): a proven install's delete sets the platform's `once_proven`, so its
 * kind and `multi_tenant` stay frozen, written without moving the platform's
 * stamp.
 */
export async function deleteInstall(
  id: string,
  { audit }: { audit?: PlatformAuditRow } = {},
  db: Db = getPrisma()
) {
  return db.$transaction(async tx => {
    const [found] = await tx.$queryRaw<{ platform_id: string }[]>`
      SELECT platform_id FROM lti_installs WHERE id = ${id}`;
    if (!found) return refuse('not_found');
    await tx.$queryRaw`
      SELECT id FROM lti_platforms WHERE id = ${found.platform_id} FOR NO KEY UPDATE`;
    const [locked] = await tx.$queryRaw<{ proven_at: Date | null }[]>`
      SELECT proven_at FROM lti_installs WHERE id = ${id} FOR UPDATE`;
    if (!locked) return refuse('not_found');
    if ((await tx.ltiCourseLink.count({ where: { install_id: id } })) > 0) {
      refuse('install_has_links');
    }
    const deleted = await tx.ltiInstall.delete({ where: { id } });
    if (locked.proven_at) {
      // Raw, so the platform's `updated_at` (its stamp) does not move.
      await tx.$executeRaw`
        UPDATE lti_platforms SET once_proven = true
        WHERE id = ${found.platform_id} AND NOT once_proven`;
    }
    if (audit) await tx.platformAuditLog.create({ data: audit });
    return deleted;
  });
}

// ─── Course links ─────────────────────────────────────────────────────────────

/** Course links as apps/admin lists them (bind data included: admin screens only). */
export const listCourseLinksForAdmin = (db: Db = getPrisma()) =>
  db.ltiCourseLink.findMany({
    orderBy: { created_at: 'desc' },
    include: {
      platform: { select: { id: true, name: true, kind: true, disabled_at: true } },
      install: {
        select: {
          id: true,
          client_id: true,
          approved_at: true,
          disabled_at: true,
          proof_launch: true,
        },
      },
      classroom: {
        select: {
          id: true,
          slug: true,
          name: true,
          lti_learner_accounts: true,
          status: true,
          is_archived: true,
          is_example: true,
        },
      },
    },
  });

/**
 * What an approval screen shows of a course's waiting requests, as one string:
 * each request and its last change. The screen posts it back with the
 * approval, which refuses when it differs (`requests_changed`).
 */
export const courseRequestsSeen = (requests: { id: string; updated_at: Date }[]): string =>
  requests
    .map(r => `${r.id}@${r.updated_at.getTime()}`)
    .sort()
    .join(',');

/**
 * Holds every link of an LMS course, in id order. A bind and an approval, each
 * of which writes more than one of them, take these after their classroom's
 * row, so neither waits for a link the other holds while holding one itself.
 */
export async function lockCourseLinks(
  tx: Prisma.TransactionClient,
  course: { platform_id: string; tenant: string; course_key: string }
) {
  await tx.$queryRaw`
    SELECT id FROM lti_course_links
    WHERE platform_id = ${course.platform_id} AND tenant = ${course.tenant}
      AND course_key = ${course.course_key}
    ORDER BY id FOR UPDATE`;
}

/**
 * Approves a pending course link, under the classroom's row lock and the
 * course's links' (`lockCourseLinks`): sets the
 * classroom's learner-account mode from the link's (it never changes after
 * that), and deletes the course's other pending links (ending any session
 * under them). Refused, as a launch would refuse it: while the link, its
 * install or its platform is turned off, while its install is not approved,
 * and while its classroom is not active, is archived or is an example. Refused too while another pending
 * link of the classroom requests a different mode, for `classmoji` while any
 * link of the classroom is not on a `canvas` platform, and for `classmoji`
 * while `LTI_CLASSMOJI_ACCOUNTS_READY` is off. With `seen`
 * (`courseRequestsSeen`), refused when the course's requests are not the ones
 * the admin saw: the approval deletes the others, and vouches for this one's
 * launch.
 */
export async function approveCourseLink(
  id: string,
  adminId: string,
  {
    audit,
    seen,
  }: {
    seen?: string;
    audit?: (result: {
      mode: LtiLearnerAccounts;
      removedPending: number;
      /** The other classrooms' pending links for this course it deleted. */
      removedLinks: { id: string; classroom_id: string }[];
    }) => PlatformAuditRow;
  } = {},
  db: Db = getPrisma()
) {
  return db.$transaction(async tx => {
    const head = await tx.ltiCourseLink.findUnique({
      where: { id },
      select: { classroom_id: true, platform_id: true, tenant: true, course_key: true },
    });
    if (!head) return refuse('not_found');
    await tx.$queryRaw`SELECT id FROM classrooms WHERE id = ${head.classroom_id} FOR UPDATE`;
    await lockCourseLinks(tx, head);
    const link = await tx.ltiCourseLink.findUnique({
      where: { id },
      include: { install: true, platform: true, classroom: true },
    });
    // Gone while this waited: its owner chose another class, or it was rejected.
    if (!link) return refuse('requests_changed');
    if (link.approved_at) refuse('already_approved');
    if (link.disabled_at) refuse('link_disabled');
    if (link.install.disabled_at) refuse('install_disabled');
    if (link.platform.disabled_at) refuse('platform_disabled');
    if (!link.install.approved_at) refuse('install_not_approved');
    if (!classTakesLti(link.classroom)) refuse('classroom_not_open');

    const mode = link.learner_accounts;
    const classroomMode = link.classroom.lti_learner_accounts;
    if (classroomMode && classroomMode !== mode) refuse('mode_conflict');
    const siblings = await tx.ltiCourseLink.findMany({
      where: { classroom_id: link.classroom_id, id: { not: id } },
      select: { approved_at: true, learner_accounts: true, platform: { select: { kind: true } } },
    });
    if (siblings.some(s => !s.approved_at && s.learner_accounts !== mode)) refuse('mode_conflict');
    if (mode === 'classmoji') {
      if (!classmojiAccountsReady()) refuse('mode_not_ready');
      if (link.platform.kind !== 'canvas' || siblings.some(s => s.platform.kind !== 'canvas')) {
        refuse('mode_not_canvas');
      }
    }
    const bound = await tx.ltiCourseLink.findFirst({
      where: {
        platform_id: link.platform_id,
        tenant: link.tenant,
        course_key: link.course_key,
        approved_at: { not: null },
      },
      select: { id: true },
    });
    if (bound) refuse('course_bound');

    const requests = await tx.ltiCourseLink.findMany({
      where: {
        platform_id: link.platform_id,
        tenant: link.tenant,
        course_key: link.course_key,
        approved_at: null,
      },
      select: { id: true, classroom_id: true, updated_at: true },
      orderBy: { id: 'asc' },
    });
    if (seen !== undefined && seen !== courseRequestsSeen(requests)) refuse('requests_changed');
    const removedLinks = requests.flatMap(r =>
      r.id === id ? [] : [{ id: r.id, classroom_id: r.classroom_id }]
    );
    const removedIds = removedLinks.map(l => l.id);
    if (removedIds.length > 0) {
      await endLaunchSessions({ linkIds: removedIds }, tx);
      await tx.ltiCourseLink.deleteMany({ where: { id: { in: removedIds } } });
    }
    if (!classroomMode) {
      await tx.classroom.update({
        where: { id: link.classroom_id },
        data: { lti_learner_accounts: mode },
      });
    }
    const approved = await tx.ltiCourseLink.update({
      where: { id },
      data: { approved_at: new Date(), approved_by: adminId },
    });
    if (audit) {
      await tx.platformAuditLog.create({
        data: audit({ mode, removedPending: removedLinks.length, removedLinks }),
      });
    }
    return { link: approved, mode, removedPending: removedLinks.length };
  });
}

/** Rejects (deletes) a pending course link, ending any session under it. */
export async function rejectCourseLink(
  id: string,
  { audit }: { audit?: PlatformAuditRow } = {},
  db: Db = getPrisma()
) {
  return db.$transaction(async tx => {
    // Checked under the row's lock: an approval that commits first is read
    // here, so an approved link is never deleted as a pending one.
    await tx.$queryRaw`SELECT id FROM lti_course_links WHERE id = ${id} FOR UPDATE`;
    const link = await tx.ltiCourseLink.findUnique({
      where: { id },
      select: { approved_at: true },
    });
    if (!link) return refuse('not_found');
    if (link.approved_at) refuse('already_approved');
    await endLaunchSessions({ linkIds: [id] }, tx);
    const deleted = await tx.ltiCourseLink.delete({ where: { id } });
    if (audit) await tx.platformAuditLog.create({ data: audit });
    return deleted;
  });
}

/** Turns a course link off (launches answer the `not_set_up` notice) or on; off ends its sessions. */
export async function setCourseLinkDisabled(
  id: string,
  disabled: boolean,
  { audit }: { audit?: PlatformAuditRow } = {},
  db: Db = getPrisma()
) {
  await db.$transaction(async tx => {
    await tx.ltiCourseLink.update({
      where: { id },
      data: { disabled_at: disabled ? new Date() : null },
    });
    if (disabled) await endLaunchSessions({ linkIds: [id] }, tx);
    if (audit) await tx.platformAuditLog.create({ data: audit });
  });
}

// ─── The owner's view and actions ─────────────────────────────────────────────

/**
 * The LMS course's title a link's bind launch carried, or null (the launch
 * named none, or the link was stored without one). The LMS's own text, for
 * display only: the course key is what names the course.
 */
export function boundCourseTitle(bindLaunch: unknown): string | null {
  const title = (bindLaunch as { course_title?: unknown } | null)?.course_title;
  return typeof title === 'string' && title.trim() ? title : null;
}

/**
 * What the owner's settings screen and `lti_connections_list` show: the
 * caller's own installs (any classroom) and this classroom's course links,
 * with their state. Never another owner's install, a proof or bind launch
 * (its course title apart) or a request address.
 */
export async function connectionsForOwner(
  { userId, classroomId }: { userId: string; classroomId: string },
  db: Db = getPrisma()
) {
  const [platforms, installs, links, classroom] = await Promise.all([
    db.ltiPlatform.findMany({
      where: { disabled_at: null },
      orderBy: { name: 'asc' },
      select: { id: true, name: true, kind: true },
    }),
    db.ltiInstall.findMany({
      where: { registered_by: userId },
      orderBy: { created_at: 'desc' },
      select: {
        id: true,
        client_id: true,
        deployment_id: true,
        canvas_host: true,
        proven_at: true,
        approved_at: true,
        disabled_at: true,
        created_at: true,
        platform: { select: { id: true, name: true, kind: true, disabled_at: true } },
      },
    }),
    db.ltiCourseLink.findMany({
      where: { classroom_id: classroomId },
      orderBy: { created_at: 'desc' },
      select: {
        id: true,
        course_key: true,
        bind_launch: true,
        learner_accounts: true,
        embedded: true,
        gradebook_sync: true,
        approved_at: true,
        disabled_at: true,
        created_at: true,
        platform: { select: { id: true, name: true, kind: true, disabled_at: true } },
        install: { select: { disabled_at: true, approved_at: true } },
      },
    }),
    db.classroom.findUnique({
      where: { id: classroomId },
      select: { git_org_id: true, lti_learner_accounts: true },
    }),
  ]);
  // Another classroom in the same Github organization (or Gitlab group): a
  // Coursera course lives in its own one.
  const shownPlatform = ({
    id,
    name,
    kind,
  }: {
    id: string;
    name: string;
    kind: LtiPlatformKind;
  }) => ({
    id,
    name,
    kind,
  });
  const sharedOrganization = classroom
    ? await db.classroom.count({
        where: { git_org_id: classroom.git_org_id, id: { not: classroomId } },
      })
    : 0;
  return {
    platforms,
    installs: installs.map(i => {
      const state = ltiRowState(i);
      return {
        ...i,
        platform: shownPlatform(i.platform),
        state,
        launch_stop: ltiLaunchStop({ platform: i.platform }),
        // A Canvas install waiting for its first launch with no address can't
        // make that launch: its owner withdraws it and registers it again.
        needs_canvas_host:
          state === 'awaiting_first_launch' && i.platform.kind === 'canvas' && !i.canvas_host,
      };
    }),
    courseLinks: links.map(({ bind_launch, install, ...l }) => ({
      ...l,
      platform: shownPlatform(l.platform),
      course_title: boundCourseTitle(bind_launch),
      state: ltiRowState(l),
      launch_stop: ltiLaunchStop({ platform: l.platform, install }),
    })),
    learnerAccounts: classroom?.lti_learner_accounts ?? null,
    otherClassroomsInOrganization: sharedOrganization,
    toolUrls: ltiToolUrls(),
    permissions: LTI_PERMISSIONS,
  };
}

/** One course link of this classroom, or a refusal answered as missing. */
async function linkInClassroom(linkId: string, classroomId: string, db: Db) {
  const link = await db.ltiCourseLink.findUnique({ where: { id: linkId } });
  if (!link) return refuse('not_found');
  if (link.classroom_id !== classroomId) throw new LtiRefusal('not_found', { foreign: true });
  return link;
}

/**
 * A Coursera course link of this classroom, for its plugin download (the
 * course link screen): its id, or a refusal answered as missing (another
 * classroom's link recorded apart, `foreign`). A link of another platform
 * kind has no plugin.
 */
export async function courseraPluginLink(
  { linkId, classroomId }: { linkId: string; classroomId: string },
  db: Db = getPrisma()
): Promise<{ id: string }> {
  const link = await linkInClassroom(linkId, classroomId, db);
  const platform = await db.ltiPlatform.findUnique({
    where: { id: link.platform_id },
    select: { kind: true },
  });
  if (platform?.kind !== 'coursera') refuse('not_found');
  return { id: link.id };
}

/**
 * Unbinds a course: deletes its link (its course identities with it; memberships
 * and work stay) and ends its confined sessions. Audited for `actor`.
 */
export async function unbindCourseLink(
  { linkId, classroomId, actor }: { linkId: string; classroomId: string; actor: AuditActor | null },
  db: Db = getPrisma()
) {
  const link = await linkInClassroom(linkId, classroomId, db);
  const endedSessions = await db.$transaction(async tx => {
    // The link's row first, as the switch-offs do: a launch holding it FOR
    // SHARE inserts its session before this delete runs, and one after it
    // finds the link gone; none is left to the cascade, unbumped.
    await tx.$queryRaw`SELECT id FROM lti_course_links WHERE id = ${link.id} FOR UPDATE`;
    const [ended] = await endLaunchSessions({ linkIds: [link.id] }, tx);
    await tx.ltiCourseLink.delete({ where: { id: link.id } });
    return ended.sessions;
  });
  const audit = await recordForActor(actor, {
    classroomId,
    resourceType: 'LTI_CONNECTION',
    resourceId: link.id,
    action: 'DELETE',
    data: { kind: 'course_link', platform_id: link.platform_id, ended_sessions: endedSessions },
  });
  return { endedSessions, audit };
}

/** Sets a course link's `embedded` switch. Audited for `actor` when it changed. */
export async function setCourseLinkEmbedded(
  {
    linkId,
    classroomId,
    embedded,
    actor,
  }: { linkId: string; classroomId: string; embedded: boolean; actor: AuditActor | null },
  db: Db = getPrisma()
) {
  const link = await linkInClassroom(linkId, classroomId, db);
  if (link.embedded === embedded) return { changed: false, audit: NO_SERVICE_AUDIT };
  await db.ltiCourseLink.update({ where: { id: link.id }, data: { embedded } });
  const audit = await recordForActor(actor, {
    classroomId,
    resourceType: 'LTI_CONNECTION',
    resourceId: link.id,
    action: 'UPDATE',
    data: { kind: 'course_link', field: 'embedded', value: embedded },
  });
  return { changed: true, audit };
}
