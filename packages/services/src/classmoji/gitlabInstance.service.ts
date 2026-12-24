/**
 * GitLab instances: gitlab.com (the default, configured from env) plus any
 * number of self-managed GitLabs, each with its own OAuth application stored
 * in the GitLabInstance table.
 *
 * Everything that talks to GitLab (sign-in, "Connect Gitlab", token refresh,
 * the API adapter, git remotes) asks this module for the host and OAuth client
 * of the instance it is working on, instead of reading env directly. An
 * instance id of null always means the default instance.
 */

import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { tasks } from '@trigger.dev/sdk';
import { reportError } from '@classmoji/utils/error-report';
import getPrisma from '@classmoji/database';
import type { Prisma } from '@classmoji/database/client';
import { escapeHtml, appUrl } from '../emails/escape.ts';
import type { PlatformAuditRow } from './audit.service.ts';
import {
  GITLAB_COM,
  GITLAB_PROJECTS_SUBGROUP,
  isWorkerd,
  normalizeGitlabHost,
  parseGitlabId,
} from '@classmoji/utils';

export interface GitLabOAuthClient {
  /** Null for the default instance. */
  instanceId: string | null;
  host: string;
  clientId: string;
  clientSecret: string;
}

export class GitLabInstanceError extends Error {
  code:
    | 'not_configured'
    | 'not_found'
    | 'disabled'
    | 'pending'
    | 'invalid_host'
    | 'unreachable'
    | 'exists';
  constructor(code: GitLabInstanceError['code'], message: string) {
    super(message);
    this.name = 'GitLabInstanceError';
    this.code = code;
  }
}

// ─── Client secret encryption ────────────────────────────────────────────────
//
// Keyed off BETTER_AUTH_SECRET (with the same development fallback as
// @classmoji/auth), so the webapp and Trigger workers can both read it.
// Rotating that secret means re-entering every instance's client secret.

const DEV_SECRET = 'dev-secret-change-in-production-32chars!';

function secretKey(): Buffer {
  const secret = process.env.BETTER_AUTH_SECRET || DEV_SECRET;
  return createHash('sha256').update(`classmoji:gitlab-instance:${secret}`).digest();
}

export function encryptSecret(plain: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', secretKey(), iv);
  const data = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  return ['v1', iv, cipher.getAuthTag(), data]
    .map(p => (typeof p === 'string' ? p : p.toString('base64url')))
    .join('.');
}

export function decryptSecret(stored: string): string {
  const [version, iv, tag, data] = stored.split('.');
  if (version !== 'v1' || !iv || !tag || data === undefined) {
    throw new Error('Unrecognized encrypted secret');
  }
  const decipher = createDecipheriv('aes-256-gcm', secretKey(), Buffer.from(iv, 'base64url'));
  decipher.setAuthTag(Buffer.from(tag, 'base64url'));
  return Buffer.concat([
    decipher.update(Buffer.from(data, 'base64url')),
    decipher.final(),
  ]).toString('utf8');
}

// ─── Hosts ───────────────────────────────────────────────────────────────────

/**
 * Local development only: plain http and private addresses (a Gitlab
 * container on localhost). Opt-in, so a deploy that forgets NODE_ENV (a
 * Trigger worker, say) still refuses them: NODE_ENV must say development or
 * test, or GITLAB_ALLOW_PRIVATE_HOSTS must be "true" (never in production).
 */
const allowHttp = () =>
  process.env.NODE_ENV === 'development' ||
  process.env.NODE_ENV === 'test' ||
  (process.env.GITLAB_ALLOW_PRIVATE_HOSTS === 'true' && process.env.NODE_ENV !== 'production');

/** The default instance's host: GITLAB_ISSUER / GITLAB_URL, else gitlab.com. */
export function defaultHost(): string {
  return (
    normalizeGitlabHost(process.env.GITLAB_ISSUER || process.env.GITLAB_URL, {
      allowHttp: allowHttp(),
    }) ?? GITLAB_COM
  );
}

/** GitLab sign-in and connections are possible on the default instance. */
export function defaultConfigured(): boolean {
  return Boolean(process.env.GITLAB_CLIENT_ID && process.env.GITLAB_CLIENT_SECRET);
}

export function normalizeHost(input: string | null | undefined): string | null {
  return normalizeGitlabHost(input, { allowHttp: allowHttp() });
}

/** The host of an instance (null: the default one). */
export async function hostFor(instanceId: string | null | undefined): Promise<string> {
  if (!instanceId) return defaultHost();
  const row = await getPrisma().gitLabInstance.findUnique({
    where: { id: instanceId },
    select: { host: true },
  });
  if (!row) throw new GitLabInstanceError('not_found', 'That Gitlab instance no longer exists');
  return row.host;
}

/**
 * The Gitlab instance a user signs in with: the instance id of their Gitlab
 * account (null: the default instance, gitlab.com), or undefined when they
 * have no Gitlab account. A user has at most one Gitlab account.
 */
export async function instanceForUser(userId: string): Promise<string | null | undefined> {
  const account = await getPrisma().account.findFirst({
    where: { user_id: userId, provider_id: 'gitlab' },
    select: { account_id: true },
  });
  return account ? parseGitlabId(account.account_id).instanceId : undefined;
}

/** The origin of a Gitlab organization's instance: its own `base_url`, else its instance's host. */
export async function hostForOrganization(org: {
  base_url?: string | null;
  gitlab_instance_id?: string | null;
}): Promise<string> {
  return org.base_url || (await hostFor(org.gitlab_instance_id ?? null));
}

/**
 * The OAuth client for an instance. Throws when it can't be used. A disabled
 * instance refuses sign-in and new connections, but token refreshes for
 * classrooms already on it pass `allowDisabled` and keep working.
 */
export async function oauthClient(
  instanceId: string | null | undefined,
  { allowDisabled = false }: { allowDisabled?: boolean } = {}
): Promise<GitLabOAuthClient> {
  if (!instanceId) {
    if (!defaultConfigured()) {
      throw new GitLabInstanceError(
        'not_configured',
        'Gitlab is not configured (GITLAB_CLIENT_ID / GITLAB_CLIENT_SECRET)'
      );
    }
    return {
      instanceId: null,
      host: defaultHost(),
      clientId: process.env.GITLAB_CLIENT_ID as string,
      clientSecret: process.env.GITLAB_CLIENT_SECRET as string,
    };
  }
  const row = await getPrisma().gitLabInstance.findUnique({ where: { id: instanceId } });
  if (!row) throw new GitLabInstanceError('not_found', 'That Gitlab instance no longer exists');
  if (!row.approved_at) {
    throw new GitLabInstanceError('pending', `${row.host} is waiting for Classmoji's approval`);
  }
  if (row.disabled_at && !allowDisabled) {
    throw new GitLabInstanceError('disabled', `Sign-in with ${row.host} is turned off`);
  }
  return {
    instanceId: row.id,
    host: row.host,
    clientId: row.client_id,
    clientSecret: decryptSecret(row.client_secret),
  };
}

/**
 * The instance a person means by a host they typed: `{ id: null }` for the
 * default instance, the row for a registered one, null when it isn't set up.
 */
export async function findByHost(
  input: string | null | undefined
): Promise<{ id: string | null; host: string; disabled: boolean; pending: boolean } | null> {
  const host = normalizeHost(input);
  if (!host) return null;
  if (host === defaultHost()) {
    return defaultConfigured() ? { id: null, host, disabled: false, pending: false } : null;
  }
  const row = await getPrisma().gitLabInstance.findUnique({
    where: { host },
    select: { id: true, host: true, disabled_at: true, approved_at: true },
  });
  return row
    ? {
        id: row.id,
        host: row.host,
        disabled: Boolean(row.disabled_at),
        pending: !row.approved_at,
      }
    : null;
}

/** An instance's public face (never its secret), for the sign-in page. */
export async function findPublic(instanceId: string) {
  const row = await getPrisma().gitLabInstance.findUnique({
    where: { id: instanceId },
    select: { id: true, host: true, disabled_at: true, approved_at: true },
  });
  return row && row.approved_at && !row.disabled_at ? { id: row.id, host: row.host } : null;
}

// ─── Registering an instance ─────────────────────────────────────────────────

/**
 * The addresses Classmoji's servers call out from (CLASSMOJI_EGRESS_IPS,
 * comma-separated), for a school whose GitLab only accepts known IPs.
 */
export function egressIps(): string[] {
  return (process.env.CLASSMOJI_EGRESS_IPS ?? '')
    .split(',')
    .map(ip => ip.trim())
    .filter(Boolean);
}

/** " Ask your IT team to allow …" when the IPs are known, else "". */
function allowlistHint(): string {
  const ips = egressIps();
  return ips.length
    ? ` If it's only reachable on your campus network, ask your IT team to allow Classmoji's addresses: ${ips.join(', ')}.`
    : '';
}

const PRIVATE_V4 = [
  /^0\./,
  /^10\./,
  /^127\./,
  /^169\.254\./,
  /^172\.(1[6-9]|2\d|3[01])\./,
  /^192\.168\./,
  /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./,
];

/** The 16 bytes of an IPv6 address, or null when it isn't one. */
function ipv6Bytes(address: string): number[] | null {
  if (isIP(address) !== 6) return null;
  let text = address.toLowerCase().split('%')[0];
  // A trailing dotted IPv4 (`::ffff:127.0.0.1`) becomes two hex groups.
  const v4 = text.match(/(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
  if (v4) {
    const [a, b, c, d] = v4.slice(1).map(Number);
    text =
      text.slice(0, -v4[0].length) +
      `${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const [head, tail] = text.includes('::') ? text.split('::') : [text, null];
  const headGroups = head ? head.split(':') : [];
  const tailGroups = tail ? tail.split(':') : [];
  const missing = 8 - headGroups.length - tailGroups.length;
  const groups =
    tail === null ? headGroups : [...headGroups, ...Array(missing).fill('0'), ...tailGroups];
  if (groups.length !== 8) return null;
  return groups.flatMap(g => {
    const n = parseInt(g || '0', 16);
    return [(n >> 8) & 0xff, n & 0xff];
  });
}

/**
 * Loopback, private, link-local, carrier-grade NAT, unspecified: anything a
 * server call must never reach. IPv6 is checked on its bytes, so every
 * spelling of an embedded IPv4 (mapped `::ffff:7f00:1`, compatible `::7f00:1`,
 * NAT64 `64:ff9b::7f00:1`, 6to4 `2002:7f00:1::`) is judged by that IPv4.
 */
export function isPrivateAddress(address: string): boolean {
  if (isIP(address) === 4) return PRIVATE_V4.some(re => re.test(address));
  const bytes = ipv6Bytes(address);
  if (!bytes) return true;
  const v4 = (offset: number) => bytes.slice(offset, offset + 4).join('.');
  const zeros = (from: number, to: number) => bytes.slice(from, to).every(b => b === 0);
  // ::ffff:a.b.c.d (mapped) and ::a.b.c.d (compatible, incl. :: and ::1)
  if (zeros(0, 10) && ((bytes[10] === 0xff && bytes[11] === 0xff) || zeros(10, 12))) {
    if (zeros(0, 15) && (bytes[15] === 0 || bytes[15] === 1)) return true; // :: and ::1
    return isPrivateAddress(v4(12));
  }
  // 64:ff9b::/96 (NAT64) and 64:ff9b:1::/48 (local NAT64)
  if (bytes[0] === 0x00 && bytes[1] === 0x64 && bytes[2] === 0xff && bytes[3] === 0x9b) {
    return zeros(4, 12) ? isPrivateAddress(v4(12)) : true;
  }
  // 2002::/16 (6to4) embeds the IPv4 in bytes 2-5
  if (bytes[0] === 0x20 && bytes[1] === 0x02) return isPrivateAddress(v4(2));
  if ((bytes[0] & 0xfe) === 0xfc) return true; // fc00::/7 unique local
  if (bytes[0] === 0xfe && (bytes[1] & 0xc0) === 0x80) return true; // fe80::/10 link-local
  if (bytes[0] === 0xfe && (bytes[1] & 0xc0) === 0xc0) return true; // fec0::/10 site-local
  if (bytes[0] === 0xff) return true; // multicast
  return false;
}

// ─── Guarded fetch ───────────────────────────────────────────────────────────

const MAX_REDIRECTS = 3;

/**
 * `fetch` for every call to a Gitlab (API, token exchange, sign-in profile).
 *
 * In production the address is checked when the socket CONNECTS, not in an
 * earlier lookup: a Gitlab's DNS switched to an internal address after it was
 * approved (or between a check and the call) still can't make Classmoji's
 * servers reach 169.254.169.254 or anything private. Redirects are followed
 * here, each hop checked the same way, and the Authorization header is
 * dropped when a redirect leaves the origin. Bodies are strings (JSON or form
 * encoded), which is all Gitlab calls send.
 */
export async function gitlabFetch(
  input: string,
  init: {
    method?: string;
    headers?: Record<string, string>;
    body?: string;
    signal?: AbortSignal;
  } = {}
): Promise<Response> {
  // Development and tests may point at a local Gitlab: no address check,
  // so the platform fetch (which tests stub) does the work.
  if (allowHttp()) return fetch(input, init);
  let url = new URL(input);
  let headers = { ...(init.headers ?? {}) };
  let method = init.method || 'GET';
  let body = init.body;
  for (let hop = 0; ; hop++) {
    const res = await guardedRequest(url, { method, headers, body, signal: init.signal });
    const location = res.headers.get('location');
    if (res.status < 300 || res.status >= 400 || !location || hop >= MAX_REDIRECTS) return res;
    const next = new URL(location, url);
    if (next.origin !== url.origin) {
      headers = Object.fromEntries(
        Object.entries(headers).filter(([k]) => k.toLowerCase() !== 'authorization')
      );
    }
    if (res.status === 303 || ((res.status === 301 || res.status === 302) && method === 'POST')) {
      method = 'GET';
      body = undefined;
    }
    url = next;
  }
}

async function guardedRequest(
  url: URL,
  init: { method: string; headers: Record<string, string>; body?: string; signal?: AbortSignal }
): Promise<Response> {
  const checkAddresses = !allowHttp();
  if (checkAddresses && url.protocol !== 'https:') {
    throw new GitLabInstanceError(
      'invalid_host',
      `Refusing a non-https Gitlab call to ${url.host}`
    );
  }
  // An IP address in the URL never goes through `lookup` below: check it here.
  const literal = url.hostname.replace(/^\[|\]$/g, '');
  if (checkAddresses && isIP(literal) && isPrivateAddress(literal)) {
    throw new GitLabInstanceError(
      'unreachable',
      `${url.hostname} is a private address; refusing to connect`
    );
  }
  // Cloudflare Workers: node:https there refuses a `lookup` option
  // (ERR_OPTION_NOT_IMPLEMENTED), and none is needed: a Worker's fetch()
  // cannot reach private or loopback addresses, whatever a name resolves to.
  // One hop, as below: redirects come back to gitlabFetch.
  if (isWorkerd()) {
    const timeout = AbortSignal.timeout(30_000);
    return fetch(url, {
      method: init.method,
      headers: init.headers,
      body: init.body,
      signal: init.signal ? AbortSignal.any([init.signal, timeout]) : timeout,
      redirect: 'manual',
    });
  }
  const [{ request: httpsRequest }, { request: httpRequest }] = await Promise.all([
    import('node:https'),
    import('node:http'),
  ]);
  const request = url.protocol === 'https:' ? httpsRequest : httpRequest;
  return new Promise<Response>((resolve, reject) => {
    const req = request(
      url,
      {
        method: init.method,
        headers: {
          ...init.headers,
          ...(init.body !== undefined
            ? { 'Content-Length': String(Buffer.byteLength(init.body)) }
            : {}),
        },
        signal: init.signal,
        timeout: 30_000,
        // Every address the socket may use is checked here, at connect time.
        lookup: checkAddresses
          ? (hostname, options, callback) => {
              lookup(hostname, { ...(options as object), all: true })
                .then(addresses => {
                  const bad = addresses.find(a => isPrivateAddress(a.address));
                  if (addresses.length === 0 || bad) {
                    callback(
                      new GitLabInstanceError(
                        'unreachable',
                        `${hostname} resolves to a private address; refusing to connect`
                      ),
                      '',
                      4
                    );
                    return;
                  }
                  if ((options as { all?: boolean }).all) {
                    (callback as unknown as (e: null, a: typeof addresses) => void)(
                      null,
                      addresses
                    );
                  } else {
                    callback(null, addresses[0].address, addresses[0].family);
                  }
                })
                .catch(error => callback(error, '', 4));
            }
          : undefined,
      },
      res => {
        const chunks: Buffer[] = [];
        res.on('data', chunk => chunks.push(chunk as Buffer));
        res.on('error', reject);
        res.on('end', () => {
          const headers = new Headers();
          for (const [key, value] of Object.entries(res.headers)) {
            if (Array.isArray(value)) value.forEach(v => headers.append(key, v));
            else if (value !== undefined) headers.set(key, String(value));
          }
          const status = res.statusCode ?? 502;
          const noBody = status === 204 || status === 304 || init.method === 'HEAD';
          resolve(
            new Response(noBody ? null : Buffer.concat(chunks), {
              status,
              statusText: res.statusMessage,
              headers,
            })
          );
        });
      }
    );
    req.on('timeout', () => req.destroy(new Error(`Gitlab call to ${url.host} timed out`)));
    req.on('error', reject);
    if (init.body !== undefined) req.write(init.body);
    req.end();
  });
}

/**
 * Classmoji's servers call this host (token exchange, API), so a host that
 * resolves to a private or loopback address is refused in production. Local
 * development may point at a GitLab container.
 */
async function assertPublicHost(host: string): Promise<void> {
  if (allowHttp()) return;
  const { hostname } = new URL(host);
  let addresses: { address: string }[];
  try {
    addresses = await lookup(hostname, { all: true });
  } catch {
    throw new GitLabInstanceError('unreachable', `Could not find ${hostname}`);
  }
  if (addresses.length === 0 || addresses.some(a => isPrivateAddress(a.address))) {
    throw new GitLabInstanceError(
      'unreachable',
      `${hostname} is not reachable from the internet, so Classmoji can't connect to it.${allowlistHint()}`
    );
  }
}

/**
 * For git (clone/push), which can't go through gitlabFetch: refuse a Gitlab
 * host that resolves to a private address, right before the git command runs.
 */
export async function assertPublicGitlabHost(host: string): Promise<void> {
  await assertPublicHost(new URL(host).origin);
}

/**
 * Check a host really is a GitLab that Classmoji can reach: GitLab serves its
 * OpenID configuration publicly, with its OAuth endpoints under `/oauth/`.
 *
 * The configuration's `issuer` is NOT compared with the address typed. It comes
 * from the server's `external_url`, which is often stale (a Gitlab moved to a
 * new domain) or internal (behind a proxy), while the address people reach it
 * at works fine. Nothing here relies on the issuer: sign-in reads the profile
 * from the API, not from an ID token.
 */
export async function probe(input: string): Promise<string> {
  const host = normalizeHost(input);
  if (!host)
    throw new GitLabInstanceError(
      'invalid_host',
      'Enter your Gitlab address, like gitlab.school.edu'
    );
  await assertPublicHost(host);
  let config: { authorization_endpoint?: unknown; token_endpoint?: unknown };
  try {
    const response = await gitlabFetch(`${host}/.well-known/openid-configuration`, {
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(8000),
    });
    if (response.status >= 300 && response.status < 400) throw new Error('redirected');
    if (!response.ok) throw new Error(String(response.status));
    config = (await response.json()) as typeof config;
  } catch {
    throw new GitLabInstanceError(
      'unreachable',
      `Classmoji couldn't reach a Gitlab at ${host}.${allowlistHint()}`
    );
  }
  if (!isGitlabOAuthConfig(config)) {
    throw new GitLabInstanceError('unreachable', `${host} doesn't look like a Gitlab`);
  }
  return host;
}

/** Gitlab's OpenID configuration names its own OAuth endpoints. */
export const isGitlabOAuthConfig = (config: {
  authorization_endpoint?: unknown;
  token_endpoint?: unknown;
}): boolean => {
  const pathOf = (value: unknown) => {
    if (typeof value !== 'string') return null;
    try {
      return new URL(value).pathname.replace(/\/+$/, '');
    } catch {
      return null;
    }
  };
  return (
    pathOf(config.authorization_endpoint)?.endsWith('/oauth/authorize') === true &&
    pathOf(config.token_endpoint)?.endsWith('/oauth/token') === true
  );
};

/** Who asked for an instance, from their Gitlab profile at setup. */
export interface InstanceRequester {
  name: string | null;
  username: string | null;
  email: string | null;
  emailConfirmed: boolean;
  isAdmin: boolean;
  since: Date | null;
  note: string | null;
}

/**
 * Store a new instance, PENDING: nobody can sign in through it until a
 * platform admin approves it (never automatic). Called only after an OAuth
 * round trip with these credentials succeeded, which proves they work and
 * that the requester has an account on that Gitlab.
 *
 * Why approval: the OAuth application belongs to whoever made it on that
 * Gitlab, and everyone at the school signs in through it. Its owner can
 * revoke it (breaking sign-in) or add a redirect address of their own and
 * collect people's tokens, so a platform admin vets the requester first.
 */
export async function create(input: {
  host: string;
  clientId: string;
  clientSecret: string;
  createdByUserId: string | null;
  requester?: InstanceRequester;
  /** The client IP the setup came from, for the per-IP cap on open requests. */
  requestIp?: string | null;
}) {
  const host = normalizeHost(input.host);
  if (!host) throw new GitLabInstanceError('invalid_host', 'Invalid Gitlab address');
  if (host === defaultHost()) {
    throw new GitLabInstanceError('exists', `${host} is already available`);
  }
  try {
    return await getPrisma().gitLabInstance.create({
      data: {
        host,
        client_id: input.clientId,
        client_secret: encryptSecret(input.clientSecret),
        created_by_user_id: input.createdByUserId,
        requester_name: input.requester?.name ?? null,
        requester_username: input.requester?.username ?? null,
        requester_email: input.requester?.email ?? null,
        requester_email_confirmed: input.requester?.emailConfirmed ?? false,
        requester_is_admin: input.requester?.isAdmin ?? false,
        requester_since: input.requester?.since ?? null,
        request_note: input.requester?.note ?? null,
        request_ip: input.requestIp ?? null,
      },
      select: { id: true, host: true },
    });
  } catch (error: unknown) {
    if ((error as { code?: string }).code === 'P2002') {
      throw new GitLabInstanceError('exists', `${host} is already set up`);
    }
    throw error;
  }
}

// ─── Platform admin ──────────────────────────────────────────────────────────

export function list() {
  return getPrisma().gitLabInstance.findMany({
    orderBy: { created_at: 'desc' },
    select: {
      id: true,
      host: true,
      client_id: true,
      disabled_at: true,
      approved_at: true,
      created_at: true,
      requester_name: true,
      requester_username: true,
      requester_email: true,
      requester_email_confirmed: true,
      requester_is_admin: true,
      requester_since: true,
      request_note: true,
      created_by: { select: { id: true, name: true, email: true } },
      _count: { select: { git_organizations: true, connections: true } },
    },
  });
}

/**
 * What a platform admin's change to an instance is recorded as: the
 * `platform_audit_logs` row the caller (apps/admin) builds. Given one, the
 * change and its row are saved in ONE transaction, so a change whose row
 * cannot be written does not happen (and a change that fails writes none).
 */
export interface PlatformAuditOption {
  audit?: PlatformAuditRow;
}

/**
 * `change`, alone or with the platform row `audit` in one transaction (both
 * saved or neither); the change's own result either way.
 */
async function withPlatformAudit<T>(
  change: Prisma.PrismaPromise<T>,
  audit: PlatformAuditRow | undefined
): Promise<T> {
  if (!audit) return change;
  const [result] = await getPrisma().$transaction([
    change,
    getPrisma().platformAuditLog.create({ data: audit }),
  ]);
  return result;
}

export function setDisabled(
  instanceId: string,
  disabled: boolean,
  { audit }: PlatformAuditOption = {}
) {
  return withPlatformAudit(
    getPrisma().gitLabInstance.update({
      where: { id: instanceId },
      data: { disabled_at: disabled ? new Date() : null },
      select: { id: true },
    }),
    audit
  );
}

/**
 * Approve a pending instance: sign-in through it opens, and the requester is
 * told. The platform row `audit` is written only when the instance was still
 * pending: approving one already approved saves and sends as before (the
 * approval time is stamped again, the requester told again) but records no
 * second approval. Nothing ever clears `approved_at`, so an instance read as
 * approved stays approved through the update; one that cannot be read (gone)
 * keeps its row in the batch, which then fails as the update does.
 */
export async function approve(instanceId: string, { audit }: PlatformAuditOption = {}) {
  const before = audit
    ? await getPrisma().gitLabInstance.findUnique({
        where: { id: instanceId },
        select: { approved_at: true },
      })
    : null;
  const row = await withPlatformAudit(
    getPrisma().gitLabInstance.update({
      where: { id: instanceId },
      data: { approved_at: new Date() },
      select: { host: true, requester_email: true, requester_name: true },
    }),
    before?.approved_at ? undefined : audit
  );
  await emailRequester(row, true);
  return row;
}

/**
 * Decline a pending instance. The row is deleted (a pending instance has no
 * users, connections or classrooms), so the host can be requested again, and
 * the requester is told. An approved instance is turned off instead.
 */
export async function reject(instanceId: string, { audit }: PlatformAuditOption = {}) {
  const row = await getPrisma().gitLabInstance.findUnique({
    where: { id: instanceId },
    select: { host: true, approved_at: true, requester_email: true, requester_name: true },
  });
  if (!row) return null;
  if (row.approved_at) {
    throw new GitLabInstanceError('exists', `${row.host} is approved; turn it off instead`);
  }
  await withPlatformAudit(getPrisma().gitLabInstance.delete({ where: { id: instanceId } }), audit);
  await emailRequester(row, false);
  return row;
}

// ─── Approval emails ─────────────────────────────────────────────────────────

function platformAdminIds(): string[] {
  return (process.env.PLATFORM_ADMIN_USER_IDS ?? '')
    .split(',')
    .map(id => id.trim())
    .filter(Boolean);
}

/** Queue an email; best-effort (approval never hinges on mail). */
async function sendEmail(to: string, subject: string, html: string): Promise<void> {
  try {
    await tasks.trigger('send_email', { to, subject, html });
  } catch (error: unknown) {
    console.error('[gitlabInstance] could not queue email', error);
    reportError(error, { surface: 'gitlab_instance.email' });
  }
}

/** Tell every platform admin a Gitlab is waiting for approval. */
export async function notifyAdminsOfRequest(host: string, requester: InstanceRequester) {
  const ids = platformAdminIds();
  if (ids.length === 0) {
    console.warn(`[gitlabInstance] ${host} awaits approval, but PLATFORM_ADMIN_USER_IDS is empty`);
    return;
  }
  const admins = await getPrisma().user.findMany({
    where: { id: { in: ids }, email: { not: null } },
    select: { email: true },
  });
  const adminUrl = (process.env.ADMIN_URL || '').replace(/\/+$/, '');
  const who = [requester.name, requester.username ? `@${requester.username}` : null]
    .filter(Boolean)
    .join(' ');
  const html = [
    `<p>A Gitlab is waiting for your approval before anyone can sign in through it.</p>`,
    `<p><b>${escapeHtml(host)}</b><br/>`,
    `Requested by ${escapeHtml(who || 'unknown')}`,
    requester.email
      ? ` (${escapeHtml(requester.email)}${requester.emailConfirmed ? ', confirmed' : ', not confirmed'})`
      : '',
    requester.isAdmin ? `<br/>They are an administrator of this Gitlab.` : '',
    `</p>`,
    requester.note ? `<p>Their note: ${escapeHtml(requester.note)}</p>` : '',
    adminUrl
      ? `<p><a href="${escapeHtml(adminUrl)}/gitlab-instances">Review it in Classmoji Admin</a></p>`
      : '',
  ].join('');
  for (const admin of admins) {
    await sendEmail(admin.email as string, `Gitlab approval needed: ${host}`, html);
  }
}

async function emailRequester(
  row: { host: string; requester_email: string | null; requester_name: string | null },
  approved: boolean
) {
  if (!row.requester_email) return;
  const hello = row.requester_name ? `Hi ${escapeHtml(row.requester_name)},` : 'Hi,';
  const html = approved
    ? (() => {
        const link = `${appUrl()}/?gitlab=${encodeURIComponent(new URL(row.host).host)}`;
        return `<p>${hello}</p><p>${escapeHtml(row.host)} is now connected to Classmoji, and anyone with an account on it can sign in.</p><p>Share this sign-in link with your students (on the syllabus or course site) so they land on the right Gitlab without typing anything:<br/><a href="${escapeHtml(link)}">${escapeHtml(link)}</a></p><p>Classroom invite links pick your Gitlab automatically too.</p>`;
      })()
    : `<p>${hello}</p><p>We could not approve connecting ${escapeHtml(row.host)} to Classmoji. Reply to this email or write to hello@classmoji.io and we will sort it out with you.</p>`;
  await sendEmail(
    row.requester_email,
    approved ? `${row.host} is ready on Classmoji` : `About your Gitlab request for ${row.host}`,
    html
  );
}

/** Replace an instance's OAuth application (e.g. after the old one was deleted). */
export function updateCredentials(
  instanceId: string,
  clientId: string,
  clientSecret: string,
  { audit }: PlatformAuditOption = {}
) {
  return withPlatformAudit(
    getPrisma().gitLabInstance.update({
      where: { id: instanceId },
      data: { client_id: clientId, client_secret: encryptSecret(clientSecret) },
      select: { id: true },
    }),
    audit
  );
}

// ─── Webhooks ────────────────────────────────────────────────────────────────

/**
 * Two Gitlabs deliver project hooks to Trigger.dev hosted webhook endpoints
 * (packages/tasks/src/workflows/webhooks.ts). An endpoint checks ONE secret,
 * so each has its own endpoint, and its own token:
 *
 *  - `gitlab`: the default instance (gitlab.com), at GITLAB_WEBHOOK_URL;
 *  - `gitlab-classmoji`: gitlab.classmoji.io, at GITLAB_CLASSMOJI_WEBHOOK_URL.
 *
 * Every other Gitlab (a school's own) delivers to the web app, at a URL of
 * its own (`/api/webhooks/gitlab/<webhook_id>`), so approving one needs no
 * code and no deploy. The receiver checks the delivery against that Gitlab's
 * token, or its signature where the server signs (see `webhookTarget`).
 */
export const GITLAB_WEBHOOK_ENDPOINT = 'gitlab';
export const GITLAB_CLASSMOJI_WEBHOOK_ENDPOINT = 'gitlab-classmoji';
/** Classmoji's own Gitlab, the one self-managed instance with an endpoint. */
export const CLASSMOJI_GITLAB_HOST = 'https://gitlab.classmoji.io';

/**
 * The Gitlab whose events an endpoint accepts, as a normalized host; null for
 * an endpoint that is not a Gitlab one. Where the default instance is itself
 * gitlab.classmoji.io, the default endpoint serves it and the other is unused.
 */
export function webhookEndpointHost(endpointId: string | null | undefined): string | null {
  if (endpointId === GITLAB_WEBHOOK_ENDPOINT) return defaultHost();
  if (endpointId === GITLAB_CLASSMOJI_WEBHOOK_ENDPOINT) {
    return defaultHost() === CLASSMOJI_GITLAB_HOST ? null : CLASSMOJI_GITLAB_HOST;
  }
  return null;
}

/**
 * The token project hooks carry for an instance: derived from
 * GITLAB_WEBHOOK_SECRET and the instance id, so each Gitlab only ever holds
 * its own. A school's Gitlab admin can read the tokens on its projects; with a
 * shared secret they could forge events for classes on every other Gitlab.
 * The instance's endpoint is given this same token as its signing secret
 * (packages/tasks/src/scripts/setWebhookSecrets.ts), and accepts only events
 * about that instance's projects. Null when webhooks aren't configured.
 */
export function webhookSecret(instanceId: string | null | undefined): string | null {
  const secret = process.env.GITLAB_WEBHOOK_SECRET;
  if (!secret) return null;
  return createHmac('sha256', secret)
    .update(`classmoji:gitlab-webhook:${instanceId ?? 'default'}`)
    .digest('hex');
}

const envUrl = (name: string): string | null => process.env[name]?.replace(/\/+$/, '') || null;

/** The web app's receiver for one Gitlab: `id` is its `webhook_id`. */
export const GITLAB_RECEIVER_PATH = '/api/webhooks/gitlab';

/** What a project hook of an instance is created with. */
export interface WebhookTarget {
  url: string;
  /** Sent by Gitlab as `X-Gitlab-Token`. */
  token: string;
  /**
   * The `whsec_` key Gitlab 19.1 and later sign each delivery with; older
   * servers ignore it. Null for a Trigger.dev endpoint, which checks the
   * token only.
   */
  signingToken: string | null;
}

/** A new signing key in the form Gitlab takes: `whsec_` + base64 of 32 bytes. */
const newSigningToken = (): string => `whsec_${randomBytes(32).toString('base64')}`;

/**
 * The web app receiver's address and signing key for an instance, made on
 * first use. The id in the URL is random and not a secret: it only says which
 * Gitlab's credentials a delivery is checked against.
 */
async function receiverFor(
  instanceId: string
): Promise<{ webhookId: string; signingToken: string } | null> {
  const select = { webhook_id: true, webhook_signing_token: true } as const;
  let row = await getPrisma().gitLabInstance.findUnique({ where: { id: instanceId }, select });
  if (!row) return null;
  if (!row.webhook_id || !row.webhook_signing_token) {
    // Only where still unset, so two callers at once end with the same pair.
    await getPrisma().gitLabInstance.updateMany({
      where: { id: instanceId, webhook_id: null },
      data: {
        webhook_id: randomBytes(16).toString('hex'),
        webhook_signing_token: encryptSecret(newSigningToken()),
      },
    });
    row = await getPrisma().gitLabInstance.findUnique({ where: { id: instanceId }, select });
  }
  if (!row?.webhook_id || !row.webhook_signing_token) return null;
  return { webhookId: row.webhook_id, signingToken: decryptSecret(row.webhook_signing_token) };
}

/**
 * Where an instance's project hooks deliver, and with what. The default
 * instance and gitlab.classmoji.io deliver to their Trigger.dev endpoints;
 * every other Gitlab delivers to the web app's receiver at its own URL
 * (`WEBAPP_URL/api/webhooks/gitlab/<webhook_id>`). Null when the URL or
 * GITLAB_WEBHOOK_SECRET isn't configured.
 */
export async function webhookTarget(
  instanceId: string | null | undefined
): Promise<WebhookTarget | null> {
  const token = webhookSecret(instanceId);
  if (!token) return null;
  if (!instanceId) {
    const url = envUrl('GITLAB_WEBHOOK_URL');
    return url ? { url, token, signingToken: null } : null;
  }
  let host: string | null;
  try {
    host = normalizeHost(await hostFor(instanceId));
  } catch {
    return null;
  }
  // A row for the default instance's own host is not a separate Gitlab: its
  // events are the default endpoint's, under the default instance.
  if (host === null || host === defaultHost()) return null;
  if (host === webhookEndpointHost(GITLAB_CLASSMOJI_WEBHOOK_ENDPOINT)) {
    const url = envUrl('GITLAB_CLASSMOJI_WEBHOOK_URL');
    return url ? { url, token, signingToken: null } : null;
  }
  const base = envUrl('WEBAPP_URL');
  if (!base) return null;
  const receiver = await receiverFor(instanceId);
  if (!receiver) return null;
  return {
    url: `${base}${GITLAB_RECEIVER_PATH}/${receiver.webhookId}`,
    token,
    signingToken: receiver.signingToken,
  };
}

/** Where an instance's project hooks deliver; null when not configured. */
export async function webhookUrl(instanceId: string | null | undefined): Promise<string | null> {
  return (await webhookTarget(instanceId))?.url ?? null;
}

/** What the web app's receiver checks a delivery to `webhookId` against. */
export interface WebhookReceiver {
  instanceId: string;
  /** Normalized origin of the Gitlab: a delivery must be about its projects. */
  host: string;
  token: string;
  signingToken: string;
  /** Every hook of this Gitlab signs: a delivery without a signature is refused. */
  signaturesRequired: boolean;
  /** It has delivered with a valid signature before. */
  signedDeliverySeen: boolean;
}

/** The approved, enabled Gitlab whose receiver URL carries `webhookId`. */
export async function findWebhookReceiver(webhookId: string): Promise<WebhookReceiver | null> {
  if (!/^[0-9a-f]{32}$/.test(webhookId)) return null;
  const row = await getPrisma().gitLabInstance.findUnique({
    where: { webhook_id: webhookId },
    select: {
      id: true,
      host: true,
      approved_at: true,
      disabled_at: true,
      webhook_signing_token: true,
      webhook_signed_delivery_at: true,
      webhook_signatures_required_at: true,
    },
  });
  if (!row || !row.approved_at || row.disabled_at || !row.webhook_signing_token) return null;
  const token = webhookSecret(row.id);
  const host = normalizeHost(row.host);
  if (!token || !host) return null;
  return {
    instanceId: row.id,
    host,
    token,
    signingToken: decryptSecret(row.webhook_signing_token),
    signaturesRequired: row.webhook_signatures_required_at !== null,
    signedDeliverySeen: row.webhook_signed_delivery_at !== null,
  };
}

/** This Gitlab delivered with a valid signature: it signs. */
export async function noteSignedDelivery(instanceId: string): Promise<void> {
  await getPrisma().gitLabInstance.updateMany({
    where: { id: instanceId, webhook_signed_delivery_at: null },
    data: { webhook_signed_delivery_at: new Date() },
  });
}

/**
 * From now on, refuse this Gitlab's deliveries that carry no valid signature.
 * Only once every one of its project hooks holds the signing token (the
 * repair task does this after rewriting them on a Gitlab that signs).
 */
export async function requireWebhookSignatures(instanceId: string): Promise<void> {
  await getPrisma().gitLabInstance.updateMany({
    where: {
      id: instanceId,
      webhook_signatures_required_at: null,
      // Its version says it signs; a delivery that did is the proof.
      webhook_signed_delivery_at: { not: null },
    },
    data: { webhook_signatures_required_at: new Date() },
  });
}

// ─── Health ──────────────────────────────────────────────────────────────────

export interface InstanceHealth {
  reachable: boolean;
  error: string | null;
  /** Student and content projects whose hooks were checked (sampled). */
  projectsChecked: number;
  missingHooks: number;
  failingHooks: number;
  /** A few affected projects, for the admin to look at. */
  examples: string[];
}

const HEALTH_SAMPLE = 60;

/**
 * Is an instance reachable, and do its classrooms' projects still carry a
 * working Classmoji webhook? Checks up to HEALTH_SAMPLE projects, newest
 * classrooms first. Imports the provider lazily (it imports this module).
 */
export async function checkHealth(instanceId: string): Promise<InstanceHealth> {
  const health: InstanceHealth = {
    reachable: false,
    error: null,
    projectsChecked: 0,
    missingHooks: 0,
    failingHooks: 0,
    examples: [],
  };
  const row = await getPrisma().gitLabInstance.findUnique({
    where: { id: instanceId },
    select: { host: true },
  });
  if (!row) return { ...health, error: 'Instance not found' };
  try {
    await probe(row.host);
    health.reachable = true;
  } catch (error: unknown) {
    health.error = error instanceof Error ? error.message : String(error);
    return health;
  }

  const url = await webhookUrl(instanceId);
  if (!url) {
    // No address for this Gitlab's hooks in this environment: say which
    // variable is missing.
    health.error = !process.env.GITLAB_WEBHOOK_SECRET
      ? 'GITLAB_WEBHOOK_SECRET is not set'
      : normalizeHost(row.host) === webhookEndpointHost(GITLAB_CLASSMOJI_WEBHOOK_ENDPOINT)
        ? 'GITLAB_CLASSMOJI_WEBHOOK_URL is not set'
        : 'WEBAPP_URL is not set';
    return health;
  }

  const { getGitProvider } = await import('../git/index.ts');
  const classrooms = await getPrisma().classroom.findMany({
    where: {
      is_archived: false,
      git_namespace: { not: null },
      git_organization: { gitlab_instance_id: instanceId },
    },
    orderBy: { created_at: 'desc' },
    select: {
      git_namespace: true,
      git_organization: true,
      git_repos: { where: { provider: 'GITLAB' }, select: { name: true } },
    },
  });

  for (const classroom of classrooms) {
    if (health.projectsChecked >= HEALTH_SAMPLE) break;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let provider: any;
    try {
      provider = getGitProvider(classroom.git_organization);
    } catch {
      continue;
    }
    for (const repo of classroom.git_repos) {
      if (health.projectsChecked >= HEALTH_SAMPLE) break;
      health.projectsChecked += 1;
      const group = `${classroom.git_namespace}/${GITLAB_PROJECTS_SUBGROUP}`;
      const project = `${group}/${repo.name}`;
      try {
        const status = await provider.getClassmojiHookStatus(group, repo.name, url);
        if (status === 'ok') continue;
        if (status === 'missing') health.missingHooks += 1;
        else health.failingHooks += 1;
        if (health.examples.length < 5) health.examples.push(`${project} (${status})`);
      } catch {
        health.missingHooks += 1;
        if (health.examples.length < 5) health.examples.push(`${project} (unreadable)`);
      }
    }
  }
  return health;
}
