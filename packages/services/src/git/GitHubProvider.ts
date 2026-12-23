import { App, Octokit } from 'octokit';
import { createHmac, timingSafeEqual } from 'crypto';
import jwt from 'jsonwebtoken';
import { GitProvider, type RepoPagesInfo, type RepositoryById } from './GitProvider.ts';
import { watchRateLimits } from './rateLimitWatch.ts';
import { retryRejectedAuth } from './authRetry.ts';
import type {
  CommitRecord,
  CommitStats,
  LanguagesMap,
  PRSummary,
} from '../classmoji/repoAnalytics.types.ts';

import dotenv from 'dotenv';
dotenv.config();

const privateKey: string | null = process.env.GITHUB_PRIVATE_KEY_BASE64
  ? Buffer.from(process.env.GITHUB_PRIVATE_KEY_BASE64, 'base64').toString('utf8')
  : null;

/**
 * An Octokit that REPORTS a rate limit instead of waiting one out.
 *
 * The `octokit` umbrella ships the throttling plugin pre-wired to retry once,
 * and that retry is a `setTimeout` for however long GitHub asks for — on a
 * primary limit that is time-until-reset, up to an hour. Every app-JWT caller
 * here is either a web request or an operator sweep whose job is to say "try
 * again in N seconds"; none of them may block for an hour, and a 403 slept
 * through is a 403 the `GitHubRateLimitedError` detector never sees.
 *
 * Returning `false` from both hooks tells the plugin not to retry, so the
 * original 403/429 — rate-limit headers intact — is thrown straight back.
 *
 * The retry plugin is the other sleeper: its default `doNotRetry` list skips
 * 403 but not 429, so a secondary limit would still be retried three times
 * (~14 s, four requests at the very limit complaining about volume) before
 * surfacing. 429 is added to the list for the same reason.
 */
const ImmediateOctokit = Octokit.defaults({
  throttle: {
    onRateLimit: () => false,
    onSecondaryRateLimit: () => false,
  },
  retry: {
    doNotRetry: [400, 401, 403, 404, 422, 429, 451],
  },
});

/**
 * Longest wait, in seconds, the throttling plugin may sleep out on a WRITE
 * before retrying it itself.
 */
export const THROTTLE_MAX_WRITE_RETRY_AFTER_S = 60;

type ThrottleHandler = (
  retryAfter: number,
  options: { method?: string; url?: string; request?: { retryCount?: number } },
  octokit: { log: { warn: (message: string) => void; info: (message: string) => void } },
  retryCount?: number
) => boolean;

/**
 * Whether the throttling plugin should wait `retryAfter` seconds and retry a
 * request GitHub refused with a rate limit. The plugin calls these hooks for a
 * 403 or a 429 that it recognises as one: a message naming the secondary limit
 * (`retryAfter` from `retry-after`, else 60 s), or `x-ratelimit-remaining: 0`
 * (`retryAfter` until `x-ratelimit-reset`). Any other 403/429 never reaches
 * them and is thrown to the caller as it came.
 *
 * The umbrella's own hooks retry once, however long GitHub asks for — on a
 * secondary limit that can be 300 s, on a primary limit up to an hour, all of
 * it asleep inside a user's request. Writes are capped: retried once, and only
 * when the wait is at most `THROTTLE_MAX_WRITE_RETRY_AFTER_S`. A longer wait
 * surfaces the 403/429 to the caller at once: `uploadBatch` has its own bounded
 * retry (which throws rather than wait past 120 s), a Trigger task's
 * `retryOnGitBlip` schedules the next attempt for when GitHub asked, and any
 * other caller gets the error instead of a stalled request. Reads (GET/HEAD)
 * keep the umbrella's behaviour: retried once, whatever the wait. GraphQL is a
 * POST and so counts as a write, as it does in the plugin's own write limiter.
 */
const shouldRetryThrottled =
  (kind: string): ThrottleHandler =>
  (retryAfter, options, octokit, retryCount) => {
    octokit.log.warn(`${kind} for request ${options.method} ${options.url}`);
    const attempts = retryCount ?? options.request?.retryCount ?? 0;
    if (attempts >= 1) return false;
    const isRead = options.method === 'GET' || options.method === 'HEAD';
    if (!isRead && retryAfter > THROTTLE_MAX_WRITE_RETRY_AFTER_S) return false;
    octokit.log.info(`Retrying after ${retryAfter} seconds!`);
    return true;
  };

/** The throttling hooks `CappedOctokit` uses. Exported for tests. */
export const throttleHandlers: {
  onRateLimit: ThrottleHandler;
  onSecondaryRateLimit: ThrottleHandler;
} = {
  onRateLimit: shouldRetryThrottled('Request quota exhausted'),
  onSecondaryRateLimit: shouldRetryThrottled('SecondaryRateLimit detected'),
};

/**
 * The retry plugin's own `doNotRetry` list, plus 429.
 *
 * The throttling plugin is the one retry policy for rate limits: it honours
 * `retry-after` and asks `throttleHandlers`. Left on its defaults, the retry
 * plugin would also retry a 429 three times at 1/4/9 s, ignoring
 * `retry-after`, and since it runs inside the throttling plugin it would do so
 * on every throttling attempt: one secondary-limit 429 became eight requests
 * over about 30 s. 5xx and network failures are still retried by it.
 */
export const CAPPED_DO_NOT_RETRY = [400, 401, 403, 404, 410, 422, 429, 451];

/**
 * The Octokit every ordinary client here is built on: the umbrella's, with its
 * throttling hooks replaced by `throttleHandlers` so a rate-limited write is
 * never slept on for more than a minute, and rate limits left to the throttling
 * plugin alone (`CAPPED_DO_NOT_RETRY`). `defaults` replaces `throttle` and
 * `retry` wholesale, so both hooks and the whole list must be given.
 */
export const CappedOctokit = Octokit.defaults({
  throttle: throttleHandlers,
  retry: { doNotRetry: CAPPED_DO_NOT_RETRY },
});

/**
 * Generate a GitHub App JWT for direct API authentication
 * Used for simple installation token requests without Octokit overhead
 * @returns {string} JWT token (valid for 10 minutes)
 */
function generateGitHubJWT(): string {
  const now = Math.floor(Date.now() / 1000);
  const payload = {
    iat: now,
    exp: now + 10 * 60, // JWT expires in 10 minutes
    iss: process.env.GITHUB_APP_ID,
  };
  return jwt.sign(payload, privateKey as string, { algorithm: 'RS256' });
}

/**
 * A Github id from an Octokit response, as a number. Octokit types int64 ids as
 * `number | bigint` because it parses JSON with json-with-bigint, which returns
 * a BigInt only for integers above 2^53. Github's ids (users, issues, pull
 * requests, invitations) are around 10^9–10^10, so at runtime this is always a
 * number already and `Number` changes nothing; it only narrows the type.
 */
function githubId(id: number | bigint): number {
  return Number(id);
}

/** An Octokit rejection carrying GitHub's 404 — "absent", not "broken". */
function isNotFound(error: unknown): boolean {
  return (
    error instanceof Error &&
    'status' in error &&
    (error as Error & { status: number }).status === 404
  );
}

/** A Github team as the team routes answer it. */
export interface GithubTeamRef {
  id: number;
  slug: string;
  name: string;
}

/**
 * A team of an organization by its id (`GET /organizations/{org_id}/team/{team_id}`,
 * the by-id form of "Get a team by name"), whatever it is called now; null on
 * a 404 (deleted, or not a team of that organization). Takes the client, so
 * the installation (getTeamById) and a person's own token (classroom cleanup)
 * read it the same way. A team id that is not a number is no team: null; an
 * organization id that is not one throws.
 */
export async function fetchTeamById(
  octokit: Pick<Octokit, 'request'>,
  orgId: string,
  teamId: string
): Promise<GithubTeamRef | null> {
  if (!/^\d+$/.test(orgId)) throw new Error('A Github organization id is a number');
  if (!/^\d+$/.test(teamId)) return null;
  try {
    const { data } = await octokit.request('GET /organizations/{org_id}/team/{team_id}', {
      org_id: Number(orgId),
      team_id: Number(teamId),
    });
    const team = data as { id: number; slug: string; name: string };
    return { id: team.id, slug: team.slug, name: team.name };
  } catch (error: unknown) {
    if (isNotFound(error)) return null;
    throw error;
  }
}

/**
 * GitHub adapter - implements GitProvider interface using Octokit.
 * Uses GitHub App installation for organization-level access.
 */
export class GitHubProvider extends GitProvider {
  // Static cache shared across all instances
  static #installationCache: Map<string, { octokit: Octokit; expiresAt: number }> = new Map();
  static #CACHE_TTL_MS: number = 50 * 60 * 1000; // 50 minutes (before 1-hour expiry)

  /**
   * Minted SCOPED tokens, keyed by what they are scoped to.
   *
   * `#installationCache` above caches the Octokit client, which is a different
   * thing: it holds the installation's full authority and refreshes its own
   * credential internally. A scoped token is a value we hand to another process
   * and then forget, so nothing was reusing it — every caller re-minted, one
   * `POST /app/installations/{id}/access_tokens` per call.
   *
   * That is the whole cost being removed here. The content Worker asks for a
   * token on any origin pull whose isolate has no cached one, which on staging
   * was five mints in two minutes of light clicking. The token it gets back is
   * read-only on a single repo and lives an hour, so serving the same one to
   * the next asker grants nobody anything they were not already being handed.
   *
   * Keyed by (installation, repos, permissions) because those three are exactly
   * what the minted token's authority depends on — a different repo or a wider
   * permission set is a different token and must not share this entry.
   */
  static #scopedTokenCache: Map<string, { token: string; expiresAt: string; expiresAtMs: number }> =
    new Map();

  /**
   * Mints currently in flight, same keys as `#scopedTokenCache`.
   *
   * A cold cache with N concurrent requests for one repo would otherwise fire N
   * mints — the exact burst this is meant to remove, since the Worker's misses
   * arrive together when a page's assets are pulled in parallel. Sharing the
   * in-flight promise collapses them into one call. Cleared when it settles, so
   * a failed mint is retried rather than remembered.
   */
  static #scopedTokenInFlight: Map<string, Promise<{ token: string; expiresAt: string }>> =
    new Map();

  // Stop serving a token this long before GitHub stops honouring it, so one
  // handed out at the edge of the window still has life left when it is used.
  static #TOKEN_SKEW_MS: number = 5 * 60 * 1000;

  // Keys are per (installation, repo, permissions), so the natural ceiling is
  // the number of content repos being served. Capped anyway: this map lives for
  // the process's lifetime, and an unbounded map that only ever grows is a leak
  // regardless of how slowly it fills.
  static #TOKEN_CACHE_MAX: number = 256;

  installationId: string;
  orgLogin: string | null;
  _octokit: Octokit | null;

  /**
   * @param {string} installationId - GitHub App installation ID
   * @param {string} [orgLogin] - Organization login (optional, for backward compat)
   */
  constructor(installationId: string, orgLogin: string | null = null) {
    super({ installationId, orgLogin });
    this.installationId = installationId;
    this.orgLogin = orgLogin;
    this._octokit = null;
  }

  /**
   * Get or create a cached Octokit instance for this installation
   * @returns {Promise<Octokit>}
   */
  async #getOctokit(): Promise<Octokit> {
    // Dependency injection hook (used by tests).
    if (this._octokit) {
      return this._octokit;
    }

    const cacheKey = this.installationId;
    const cached = GitHubProvider.#installationCache.get(cacheKey);

    if (cached && Date.now() < cached.expiresAt) {
      return cached.octokit;
    }

    try {
      const app = new App({
        appId: process.env.GITHUB_APP_ID!,
        privateKey: privateKey!,
        oauth: {
          clientId: process.env.GITHUB_CLIENT_ID!,
          clientSecret: process.env.GITHUB_CLIENT_SECRET!,
        },
        // A rate-limited write is not slept on past a minute; see `throttleHandlers`.
        Octokit: CappedOctokit,
      });

      const octokit = await app.getInstallationOctokit(Number(this.installationId));
      // Visibility only: warns when the installation's quota runs low and logs
      // every secondary-limit refusal. Never changes a request.
      watchRateLimits(octokit, `installation ${this.installationId}`);
      // GitHub can reject a token it has just minted for a moment; retry those
      // instead of failing the run (see authRetry.ts).
      retryRejectedAuth(octokit, `installation ${this.installationId}`);

      GitHubProvider.#installationCache.set(cacheKey, {
        octokit,
        expiresAt: Date.now() + GitHubProvider.#CACHE_TTL_MS,
      });

      return octokit;
    } catch (error: unknown) {
      console.error(
        `[GitHubProvider] Failed to get installation ${this.installationId}:`,
        error instanceof Error ? error.message : String(error)
      );
      GitHubProvider.#installationCache.delete(cacheKey);
      throw error;
    }
  }

  // ─── Auth & User ───────────────────────────────────────────────────────────

  /**
   * Mint an installation access token, WITH its expiry.
   *
   * Same single API call `getAccessToken` has always made — it just stops
   * throwing away the other half of the answer. GitHub returns `expires_at`
   * alongside the token (one hour out), and a caller that hands the token to
   * another process cannot re-derive it: the content Worker caches the token
   * for its lifetime, and without a stated expiry it would have to either
   * re-mint on every cache miss or guess. Guessing high serves 401s, guessing
   * low is the re-mint it was trying to avoid.
   *
   * ── SCOPE DOWN whenever the token leaves this process ─────────────────────
   * With no body, GitHub returns a token carrying EVERY permission the
   * installation holds on EVERY repo in the org — student assignment repos and
   * staff grading repos included. That is the right token for our own
   * background work, and far too much authority to hand to anything else.
   *
   * `scope` narrows it at the source. GitHub mints the token already limited,
   * so a caller downstream cannot widen it and a leak in transit is bounded to
   * what was asked for. Pass `{ repositories: [repo], permissions: { contents:
   * 'read' } }` and a stolen token reads one repo instead of writing all of
   * them. Omit it and behaviour is exactly what it has always been, which is
   * what keeps every existing caller correct.
   *
   * `repositories` names repos by SHORT name, not `owner/repo`. Asking for a
   * repo the installation cannot access, or a permission it was not granted,
   * is a 422 rather than a quietly-broader token.
   *
   * ── SCOPED tokens are cached, unscoped ones are not ───────────────────────
   * A scoped token is safe to reuse: it is pinned to the repos and permissions
   * that were asked for, so the second caller asking for the same scope can
   * only receive authority it was going to be granted anyway. It is also worth
   * reusing — this used to be one GitHub API call per request, and the content
   * Worker calls on every origin pull with a cold isolate.
   *
   * An UNSCOPED mint is left exactly as it was. Those tokens carry the
   * installation's full authority, they are used by our own background work
   * rather than handed outward, and nobody has complained about their rate — so
   * caching them would be a change in the blast radius of a shared value bought
   * for no measured gain. The behaviour of a `getInstallationToken()` with no
   * argument is byte-for-byte what it has always been.
   *
   * @param {Object} [scope] - Optional narrowing for the minted token
   * @param {string[]} [scope.repositories] - Repo short names to limit the token to
   * @param {Object} [scope.permissions] - Permission subset, e.g. { contents: 'read' }
   * @returns {Promise<{token: string, expiresAt: string}>} Token and its ISO-8601 expiry
   */
  async getInstallationToken(scope?: {
    repositories?: string[];
    permissions?: Record<string, string>;
  }): Promise<{ token: string; expiresAt: string }> {
    const repositories = scope?.repositories?.length ? scope.repositories : null;
    const permissions =
      scope?.permissions && Object.keys(scope.permissions).length ? scope.permissions : null;

    // Same emptiness test the mint itself applies, so `{ repositories: [] }` is
    // an unscoped call here for the same reason it is one on the wire.
    if (!repositories && !permissions) {
      return this.#mintInstallationToken(scope);
    }

    const key = GitHubProvider.#scopedTokenCacheKey(this.installationId, repositories, permissions);

    const cached = GitHubProvider.#scopedTokenCache.get(key);
    if (cached && Date.now() < cached.expiresAtMs - GitHubProvider.#TOKEN_SKEW_MS) {
      return { token: cached.token, expiresAt: cached.expiresAt };
    }

    const inFlight = GitHubProvider.#scopedTokenInFlight.get(key);
    if (inFlight) {
      return inFlight;
    }

    const pending = this.#mintInstallationToken(scope)
      .then(minted => {
        GitHubProvider.#rememberScopedToken(key, minted);
        return minted;
      })
      // Evicted whether it resolved or rejected. A rejection left in the map
      // would make one transient GitHub failure the permanent answer for that
      // repo, which is worse than the re-mint this exists to avoid.
      .finally(() => {
        GitHubProvider.#scopedTokenInFlight.delete(key);
      });

    GitHubProvider.#scopedTokenInFlight.set(key, pending);
    return pending;
  }

  /**
   * The identity of a scoped token: what it can reach, and as whom.
   *
   * Both lists are sorted so that callers who ask for the same authority in a
   * different order share an entry rather than minting twice. ` ` joins the
   * parts because it cannot occur in a repo name or a permission, so no pair of
   * different scopes can collide on one key.
   */
  static #scopedTokenCacheKey(
    installationId: string,
    repositories: string[] | null,
    permissions: Record<string, string> | null
  ): string {
    const repoPart = repositories ? [...repositories].sort().join(',') : '';
    const permPart = permissions
      ? Object.entries(permissions)
          .map(([name, level]) => `${name}=${level}`)
          .sort()
          .join(',')
      : '';
    return `${installationId} ${repoPart} ${permPart}`;
  }

  /**
   * Record a freshly minted token, and keep the map from growing without limit.
   *
   * Expired entries are swept on every insert rather than on a timer: this is a
   * cache on a hot path, so the one moment it is guaranteed to be running is
   * when something is being added to it, and a background sweep would be a
   * second mechanism to keep a process alive for no benefit.
   */
  static #rememberScopedToken(key: string, minted: { token: string; expiresAt: string }): void {
    const expiresAtMs = Date.parse(minted.expiresAt);
    // Without a readable expiry there is no way to know when this token stops
    // working, and a cache entry that outlives its token serves 401s. Hand it
    // to the caller unremembered; the next call mints again.
    if (!Number.isFinite(expiresAtMs)) {
      return;
    }

    const cache = GitHubProvider.#scopedTokenCache;
    const now = Date.now();
    for (const [existingKey, entry] of cache) {
      if (now >= entry.expiresAtMs - GitHubProvider.#TOKEN_SKEW_MS) {
        cache.delete(existingKey);
      }
    }

    // Delete-then-set so the refreshed entry moves to the back of the Map's
    // insertion order, which is what makes the eviction below oldest-first.
    cache.delete(key);
    cache.set(key, { token: minted.token, expiresAt: minted.expiresAt, expiresAtMs });

    while (cache.size > GitHubProvider.#TOKEN_CACHE_MAX) {
      const oldest = cache.keys().next().value;
      if (oldest === undefined) break;
      cache.delete(oldest);
    }
  }

  /**
   * The actual mint — one `POST /app/installations/{id}/access_tokens`.
   *
   * Split out of `getInstallationToken` so the caching above wraps a call that
   * unconditionally hits GitHub. Everything below this line is the request as it
   * was before the cache existed.
   */
  async #mintInstallationToken(scope?: {
    repositories?: string[];
    permissions?: Record<string, string>;
  }): Promise<{ token: string; expiresAt: string }> {
    const jwtToken = generateGitHubJWT();
    const url = `https://api.github.com/app/installations/${this.installationId}/access_tokens`;

    const body: Record<string, unknown> = {};
    if (scope?.repositories?.length) body.repositories = scope.repositories;
    if (scope?.permissions && Object.keys(scope.permissions).length) {
      body.permissions = scope.permissions;
    }
    const hasScope = Object.keys(body).length > 0;

    const response = await fetch(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${jwtToken}`,
        Accept: 'application/vnd.github+json',
        // Only sent alongside a body: an unscoped call stays byte-for-byte the
        // request it was before this parameter existed.
        ...(hasScope ? { 'Content-Type': 'application/json' } : {}),
      },
      ...(hasScope ? { body: JSON.stringify(body) } : {}),
    });

    if (!response.ok) {
      throw new Error(`Failed to retrieve GitHub installation token (${response.status})`);
    }

    const data = await response.json();
    if (!data.token) {
      throw new Error('Failed to retrieve GitHub installation token');
    }
    // `expires_at` has been in every response this endpoint has ever sent, but
    // it is not what the request is FOR — falling back to the documented one
    // hour keeps a token that arrived without one usable instead of failing a
    // render over a missing timestamp.
    const expiresAt =
      typeof data.expires_at === 'string'
        ? data.expires_at
        : new Date(Date.now() + 60 * 60 * 1000).toISOString();

    return { token: data.token, expiresAt };
  }

  /**
   * Get an installation access token
   * @returns {Promise<string>} GitHub access token
   */
  async getAccessToken(): Promise<string> {
    const { token } = await this.getInstallationToken();
    return token;
  }

  /**
   * Get current authenticated user from a personal access token
   * @param {string} token - Personal access token
   * @returns {Promise<Object>} GitHub user data
   */
  async getCurrentUser(token: string): Promise<any> {
    const octokit = new CappedOctokit({ auth: token });
    const { data } = await octokit.request('GET /user');
    return data;
  }

  // ─── Repository ────────────────────────────────────────────────────────────

  /**
   * Create a repository in the organization
   * @param {string} org - Organization login
   * @param {string} name - Repository name
   * @param {boolean} isPrivate - Whether repo is private (default: true)
   * @returns {Promise<{id: string, name: string, url: string}>}
   */
  async createRepository(
    org: string,
    name: string,
    isPrivate: boolean = true
  ): Promise<{ id: string; name: string; url: string }> {
    const octokit = await this.#getOctokit();
    const { data } = await octokit.request('POST /orgs/{org}/repos', {
      org,
      name,
      private: isPrivate,
    });
    return { id: String(data.id), name: data.name, url: data.html_url };
  }

  /**
   * Create a repository from a template
   * @param {string} org - Organization login
   * @param {string} name - New repository name
   * @param {string} templateOwner - Template owner
   * @param {string} templateRepo - Template repository name
   * @param {boolean} isPrivate - Whether repo is private (default: true)
   * @returns {Promise<{id: string, name: string, url: string}>}
   */
  async createRepositoryFromTemplate(
    org: string,
    name: string,
    templateOwner: string,
    templateRepo: string,
    isPrivate: boolean = true
  ): Promise<{ id: string; name: string; url: string }> {
    const octokit = await this.#getOctokit();
    const { data } = await octokit.request(
      'POST /repos/{template_owner}/{template_repo}/generate',
      {
        template_owner: templateOwner,
        template_repo: templateRepo,
        owner: org,
        name,
        private: isPrivate,
      }
    );
    return { id: String(data.id), name: data.name, url: data.html_url };
  }

  /**
   * Create a classroom's shared content repository.
   *
   * The caller decides visibility — `contentDelivery.shouldCreatePrivateContentRepo`
   * is the rule. A classroom served through the signed content-delivery layer
   * gets a private repo: that layer reads it through authenticated API calls,
   * so it never needs to be public. The legacy path (a deployment without the
   * signing env, or a classroom not enabled for delivery) stores page-asset
   * uploads as raw.githubusercontent.com URLs, which need a public repo — that
   * is why the legacy path stays public. No repo made here ever gets a
   * GitHub Pages site.
   *
   * There is no fallback between the two: if a private repo is requested and
   * GitHub refuses it, the error surfaces rather than a public repo being made.
   *
   * `auto_init` is required — the content flow commits to the default branch,
   * which does not exist until the repo has an initial commit.
   *
   * @param {string} org - Organization login
   * @param {string} name - Repository name
   * @param {string} description - Repository description
   * @param {boolean} isPrivate - Whether the repo is private (default: true)
   * @returns {Promise<{id: string, name: string, url: string}>}
   */
  async createContentRepository(
    org: string,
    name: string,
    description: string = '',
    isPrivate: boolean = true
  ): Promise<{ id: string; name: string; url: string }> {
    const octokit = await this.#getOctokit();
    const { data } = await octokit.request('POST /orgs/{org}/repos', {
      org,
      name,
      description,
      private: isPrivate,
      auto_init: true,
    });
    return { id: String(data.id), name: data.name, url: data.html_url };
  }

  /**
   * Get repository details
   * @param {string} org - Organization login
   * @param {string} name - Repository name
   * @returns {Promise<{id: string, name: string, url: string, node_id: string, is_template: boolean}>}
   */
  async getRepository(
    org: string,
    name: string
  ): Promise<{ id: string; name: string; url: string; node_id: string; is_template: boolean }> {
    const octokit = await this.#getOctokit();
    const { data } = await octokit.request('GET /repos/{owner}/{repo}', {
      owner: org,
      repo: name,
    });
    return {
      id: String(data.id),
      name: data.name,
      url: data.html_url,
      node_id: data.node_id,
      is_template: data.is_template === true,
    };
  }

  /**
   * The repository's size as GitHub reports it (KB), or null when it cannot be
   * read. Reporting only — never throws.
   */
  async getRepositorySizeKb(org: string, name: string): Promise<number | null> {
    try {
      const octokit = await this.#getOctokit();
      const { data } = await octokit.request('GET /repos/{owner}/{repo}', {
        owner: org,
        repo: name,
      });
      return typeof data.size === 'number' ? data.size : null;
    } catch {
      return null;
    }
  }

  /**
   * Mark the repository as a template. It only ever sets the mark: there is no
   * way to clear it through here, and setting it again is a no-op on Github.
   * The same endpoint `updateRepo` calls to rename a repository.
   */
  async markAsTemplate(org: string, name: string): Promise<void> {
    const octokit = await this.#getOctokit();
    await octokit.request('PATCH /repos/{owner}/{repo}', {
      owner: org,
      repo: name,
      is_template: true,
    });
  }

  /**
   * Check if repository exists
   * @param {string} org - Organization login
   * @param {string} name - Repository name
   * @returns {Promise<boolean>}
   */
  async repositoryExists(org: string, name: string): Promise<boolean> {
    try {
      await this.getRepository(org, name);
      return true;
    } catch (error: unknown) {
      if (isNotFound(error)) return false;
      throw error;
    }
  }

  /**
   * A repository by its id (`GET /repositories/{id}`), wherever it is now and
   * whatever it is called; null when Github answers 404 (deleted, or out of
   * the app's reach). A renamed or transferred repository is found under its
   * new name and owner.
   */
  async getRepositoryById(id: string): Promise<RepositoryById | null> {
    const octokit = await this.#getOctokit();
    try {
      const { data } = await octokit.request('GET /repositories/{repository_id}', {
        repository_id: Number(id),
      });
      const repo = data as { name: string; owner: { login: string; id: number } };
      return {
        name: repo.name,
        namespace: repo.owner.login,
        namespaceId: String(repo.owner.id),
        pendingDeletion: false,
      };
    } catch (error: unknown) {
      if (isNotFound(error)) return null;
      throw error;
    }
  }

  /**
   * Delete a repository
   * @param {string} org - Organization login
   * @param {string} name - Repository name
   */
  async deleteRepository(org: string, name: string): Promise<void> {
    const octokit = await this.#getOctokit();
    await octokit.request('DELETE /repos/{owner}/{repo}', {
      owner: org,
      repo: name,
    });
  }

  /**
   * Rename a repository. GitHub auto-redirects the old URL for a grace period,
   * but users with local clones should update their remotes.
   * @param {string} org - Organization login
   * @param {string} currentName - Current repository name
   * @param {{ name: string }} patch - New name
   * @returns {Promise<{ name: string }>}
   */
  async updateRepo(
    org: string,
    currentName: string,
    patch: { name: string }
  ): Promise<{ name: string }> {
    const octokit = await this.#getOctokit();
    const { data } = await octokit.request('PATCH /repos/{owner}/{repo}', {
      owner: org,
      repo: currentName,
      name: patch.name,
    });
    return { name: data.name };
  }

  /**
   * Create or update a file in a repository (commits to the default branch).
   * Looks up the existing SHA so it works for both create and update.
   *
   * Used to provision the autograding workflow (.github/workflows/classroom.yml).
   * Writing under .github/workflows/ requires the App's `workflows: write`
   * permission — a 403 here means the org must re-authorize Classmoji.
   *
   * Idempotent: if the file already exists with identical content, it skips the
   * commit (returns `unchanged: true`), so re-provisioning doesn't spam commits
   * or trigger redundant Actions runs.
   * @returns {Promise<{ commit: string; unchanged?: boolean }>}
   */
  async putFile(
    org: string,
    repo: string,
    path: string,
    content: string,
    message: string
  ): Promise<{ commit: string; unchanged?: boolean }> {
    const octokit = await this.#getOctokit();

    // The existing file SHA is required to update; undefined for a fresh create.
    let sha: string | undefined;
    try {
      const { data } = await octokit.request('GET /repos/{owner}/{repo}/contents/{path}', {
        owner: org,
        repo,
        path,
      });
      if (!Array.isArray(data) && 'sha' in data) {
        sha = data.sha;
        // No-op when content is byte-identical — keeps re-runs from creating an
        // empty commit (and thus an extra push / Actions run).
        if ('content' in data && typeof data.content === 'string') {
          const existing = Buffer.from(data.content, 'base64').toString('utf8');
          if (existing === content) return { commit: '', unchanged: true };
        }
      }
    } catch (error: unknown) {
      const status = (error as { status?: number })?.status;
      if (status !== 404) throw error;
    }

    const { data } = await octokit.request('PUT /repos/{owner}/{repo}/contents/{path}', {
      owner: org,
      repo,
      path,
      message,
      content: Buffer.from(content).toString('base64'),
      sha,
    });
    return { commit: data.commit.sha ?? '' };
  }

  // ─── Branches & PRs ────────────────────────────────────────────────────────

  /**
   * The repository's default branch.
   *
   * `main` for most classrooms and `master` for anything imported from an older
   * course, so a caller that needs the branch content is actually served from
   * has to ask. One `GET /repos` — the same request `getRepository` makes.
   *
   * @param {string} org - Organization login
   * @param {string} repo - Repository name
   * @returns {Promise<string>} Default branch name
   */
  async getDefaultBranch(org: string, repo: string): Promise<string> {
    const octokit = await this.#getOctokit();
    const { data } = await octokit.request('GET /repos/{owner}/{repo}', {
      owner: org,
      repo,
    });
    return data.default_branch;
  }

  /**
   * Get the latest commit SHA for a branch
   * @param {string} org - Organization login
   * @param {string} repo - Repository name
   * @param {string} branch - Branch name (default: main)
   * @returns {Promise<string>} Commit SHA
   */
  async getLatestCommitSHA(org: string, repo: string, branch: string = 'main'): Promise<string> {
    const octokit = await this.#getOctokit();
    const { data } = await octokit.request('GET /repos/{owner}/{repo}/branches/{branch}', {
      owner: org,
      repo,
      branch,
    });
    return data.commit.sha;
  }

  /**
   * List a repository's tree — every path and the git object behind it.
   *
   * One call for a whole content repo, which is the point: the alternative is a
   * `contents/` request per path, and a course repo has hundreds. `recursive`
   * asks GitHub to walk subdirectories rather than returning only the top
   * level.
   *
   * `truncated` is GitHub's, and it is a real state rather than an error: past
   * roughly 100k entries (or 7MB) the response is CUT SHORT and what came back
   * is still valid, just incomplete. Callers are expected to use the entries
   * and report the flag — dropping the response would leave a classroom with no
   * map at all, which is strictly worse than a partial one.
   *
   * @param {string} org - Organization login
   * @param {string} repo - Repository name
   * @param {string} ref - Branch, tag or SHA to read the tree at
   * @param {boolean} [recursive] - Walk subdirectories (default: true)
   */
  async getTree(
    org: string,
    repo: string,
    ref: string,
    recursive: boolean = true
  ): Promise<{
    sha: string;
    truncated: boolean;
    entries: { path: string; sha: string; type: string; size?: number }[];
  }> {
    const octokit = await this.#getOctokit();
    const { data } = await octokit.request('GET /repos/{owner}/{repo}/git/trees/{tree_sha}', {
      owner: org,
      repo,
      tree_sha: ref,
      ...(recursive ? { recursive: '1' } : {}),
    });

    return {
      sha: data.sha,
      truncated: Boolean(data.truncated),
      entries: (data.tree ?? [])
        // An entry without a path or sha cannot be looked up or addressed, so
        // it is not a row — GitHub returns these for commit entries
        // (submodules), which this map has nothing to say about.
        .filter((entry): entry is typeof entry & { path: string; sha: string } =>
          Boolean(entry.path && entry.sha)
        )
        .map(entry => ({
          path: entry.path,
          sha: entry.sha,
          type: entry.type ?? 'blob',
          size: entry.size,
        })),
    };
  }

  async listCommits(
    org: string,
    repo: string,
    opts: {
      since?: string;
      branch?: string;
      maxCommits?: number;
      knownStats?: Map<string, CommitStats>;
      /** Leave line counts at 0 instead of reading each commit: for callers that count lines themselves. */
      skipStats?: boolean;
    } = {}
  ): Promise<CommitRecord[]> {
    const octokit = await this.#getOctokit();
    const commits: CommitRecord[] = [];
    const maxCommits =
      typeof opts.maxCommits === 'number' && opts.maxCommits > 0
        ? Math.floor(opts.maxCommits)
        : Number.POSITIVE_INFINITY;

    for await (const { data } of octokit.paginate.iterator(octokit.rest.repos.listCommits, {
      owner: org,
      repo,
      sha: opts.branch,
      since: opts.since,
      per_page: 100,
    })) {
      const remaining = maxCommits - commits.length;
      if (remaining <= 0) break;

      for (const c of data.slice(0, remaining)) {
        // The list carries no line counts; only a commit we have never read
        // costs a call of its own.
        let stats = opts.skipStats ? { additions: 0, deletions: 0 } : opts.knownStats?.get(c.sha);
        if (!stats) {
          const { data: full } = await octokit.rest.repos.getCommit({
            owner: org,
            repo,
            ref: c.sha,
          });
          stats = { additions: full.stats?.additions ?? 0, deletions: full.stats?.deletions ?? 0 };
        }
        commits.push({
          sha: c.sha,
          author_login: c.author?.login ?? null,
          author_email: c.commit.author?.email ?? null,
          author_user_id: null,
          ts: c.commit.author?.date ?? new Date().toISOString(),
          message: c.commit.message ?? '',
          additions: stats.additions,
          deletions: stats.deletions,
          parents: (c.parents ?? []).map((p: { sha: string }) => p.sha),
        });
      }

      if (commits.length >= maxCommits) break;
    }
    return commits;
  }

  async getLanguages(org: string, repo: string): Promise<LanguagesMap> {
    const octokit = await this.#getOctokit();
    const { data } = await octokit.rest.repos.listLanguages({ owner: org, repo });
    return data ?? {};
  }

  async listPulls(org: string, repo: string): Promise<PRSummary> {
    const octokit = await this.#getOctokit();
    const { data } = await octokit.rest.pulls.list({
      owner: org,
      repo,
      state: 'all',
      per_page: 100,
    });
    return data.reduce<PRSummary>(
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (acc, pr: any) => {
        if (pr.state === 'open') acc.open += 1;
        else if (pr.merged_at) acc.merged += 1;
        else acc.closed += 1;
        return acc;
      },
      { open: 0, merged: 0, closed: 0 }
    );
  }

  /**
   * Create a new branch
   * @param {string} org - Organization login
   * @param {string} repo - Repository name
   * @param {string} branch - New branch name
   * @param {string} sha - Commit SHA to branch from
   */
  async createBranch(org: string, repo: string, branch: string, sha: string): Promise<void> {
    const octokit = await this.#getOctokit();
    await octokit.request('POST /repos/{owner}/{repo}/git/refs', {
      owner: org,
      repo,
      ref: `refs/heads/${branch}`,
      sha,
    });
  }

  /**
   * Protect a branch (restrict pushes to app only)
   * @param {string} org - Organization login
   * @param {string} repo - Repository name
   * @param {string} branch - Branch name
   */
  async protectBranch(org: string, repo: string, branch: string): Promise<void> {
    const octokit = await this.#getOctokit();
    await octokit.request('PUT /repos/{owner}/{repo}/branches/{branch}/protection', {
      owner: org,
      repo,
      branch,
      required_status_checks: null,
      enforce_admins: null,
      required_pull_request_reviews: null,
      allow_deletions: false,
      allow_force_pushes: true,
      restrictions: {
        users: [],
        teams: [],
        apps: [process.env.GITHUB_APP_NAME!],
      },
    });
  }

  /**
   * Create a pull request
   * @param {string} org - Organization login
   * @param {string} repo - Repository name
   * @param {string} base - Base branch
   * @param {string} head - Head branch
   * @param {string} title - PR title
   * @param {string} body - PR body
   * @returns {Promise<{id: number, number: number, url: string}>}
   */
  async createPullRequest(
    org: string,
    repo: string,
    base: string,
    head: string,
    title: string,
    body: string
  ): Promise<{ id: number; number: number; url: string }> {
    const octokit = await this.#getOctokit();
    const { data } = await octokit.request('POST /repos/{owner}/{repo}/pulls', {
      owner: org,
      repo,
      base,
      head,
      title,
      body,
    });
    return { id: githubId(data.id), number: data.number, url: data.html_url };
  }

  // ─── Issues ────────────────────────────────────────────────────────────────

  /**
   * Create an issue in a repository
   * @param {string} org - Organization login
   * @param {string} repo - Repository name
   * @param {{title: string, body?: string, description?: string}} issue - Issue details
   * @returns {Promise<{id: string, number: number, url: string}>}
   */
  async createIssue(
    org: string,
    repo: string,
    issue: { title: string; body?: string; description?: string }
  ): Promise<{ id: string; number: number; url: string }> {
    const octokit = await this.#getOctokit();
    const { data } = await octokit.request('POST /repos/{owner}/{repo}/issues', {
      owner: org,
      repo,
      title: issue.title,
      body: issue.body || issue.description || '',
    });
    return { id: String(data.id), number: data.number, url: data.html_url };
  }

  /** Close an issue as not planned. */
  async closeIssue(org: string, repo: string, issueNumber: number): Promise<void> {
    const octokit = await this.#getOctokit();
    await octokit.request('PATCH /repos/{owner}/{repo}/issues/{issue_number}', {
      owner: org,
      repo,
      issue_number: issueNumber,
      state: 'closed',
      state_reason: 'not_planned',
    });
  }

  async findIssueByTitle(
    org: string,
    repo: string,
    title: string
  ): Promise<{ id: string; number: number; url: string } | null> {
    const octokit = await this.#getOctokit();

    for await (const { data } of octokit.paginate.iterator(octokit.rest.issues.listForRepo, {
      owner: org,
      repo,
      state: 'all',
      per_page: 100,
    })) {
      const issue = data.find(item => !item.pull_request && item.title === title);
      if (issue) {
        return { id: String(issue.id), number: issue.number, url: issue.html_url };
      }
    }

    return null;
  }

  /**
   * Get an issue by number
   * @param {string} org - Organization login
   * @param {string} repo - Repository name
   * @param {number} issueNumber - Issue number
   * @returns {Promise<{id: number, number: number, url: string, state: string}>}
   */
  async getIssue(
    org: string,
    repo: string,
    issueNumber: number
  ): Promise<{ id: number; number: number; url: string; state: string }> {
    const octokit = await this.#getOctokit();
    const { data } = await octokit.request('GET /repos/{owner}/{repo}/issues/{issue_number}', {
      owner: org,
      repo,
      issue_number: issueNumber,
    });
    return { id: githubId(data.id), number: data.number, url: data.html_url, state: data.state };
  }

  /**
   * Add assignees to an issue
   * @param {string} org - Organization login
   * @param {string} repo - Repository name
   * @param {number} issueNum - Issue number
   * @param {string[]} assignees - Array of usernames
   */
  async addIssueAssignees(
    org: string,
    repo: string,
    issueNum: number,
    assignees: string[]
  ): Promise<void> {
    const octokit = await this.#getOctokit();
    await octokit.request('POST /repos/{owner}/{repo}/issues/{issue_number}/assignees', {
      owner: org,
      repo,
      issue_number: issueNum,
      assignees,
    });
  }

  /**
   * Remove assignees from an issue
   * @param {string} org - Organization login
   * @param {string} repo - Repository name
   * @param {number} issueNum - Issue number
   * @param {string[]} assignees - Array of usernames to remove
   */
  async removeIssueAssignees(
    org: string,
    repo: string,
    issueNum: number,
    assignees: string[]
  ): Promise<void> {
    const octokit = await this.#getOctokit();
    await octokit.request('DELETE /repos/{owner}/{repo}/issues/{issue_number}/assignees', {
      owner: org,
      repo,
      issue_number: issueNum,
      assignees,
    });
  }

  // ─── Organization/Group ────────────────────────────────────────────────────

  /**
   * Get organization details
   * @param {string} org - Organization login
   * @returns {Promise<Object>}
   */
  async getOrganization(org: string): Promise<any> {
    const octokit = await this.#getOctokit();
    const { data } = await octokit.request('GET /orgs/{org}', { org });
    return data;
  }

  /**
   * Get organization members
   * @param {string} org - Organization login
   * @returns {Promise<Object[]>}
   */
  async getOrganizationMembers(org: string): Promise<any[]> {
    const octokit = await this.#getOctokit();
    const { data } = await octokit.request('GET /orgs/{org}/members', { org });
    return data;
  }

  /**
   * Get pending organization invitations
   * @param {string} org - Organization login
   * @returns {Promise<Object[]>}
   */
  async getPendingInvitations(org: string): Promise<any[]> {
    const octokit = await this.#getOctokit();
    const { data } = await octokit.request('GET /orgs/{org}/invitations', { org });
    return data;
  }

  /**
   * Cancel a pending invitation
   * @param {string} org - Organization login
   * @param {number} invitationId - Invitation ID
   */
  async cancelPendingInvitation(org: string, invitationId: number): Promise<void> {
    const octokit = await this.#getOctokit();
    await octokit.request('DELETE /orgs/{org}/invitations/{invitation_id}', {
      org,
      invitation_id: invitationId,
    });
  }

  /**
   * Invite user to organization
   * @param {string} org - Organization login
   * @param {string} userIdOrEmail - User ID (number as string) or email
   * @param {number[]} teamIds - Array of team IDs to add user to
   */
  async inviteToOrganization(
    org: string,
    userIdOrEmail: string | number,
    teamIds: number[]
  ): Promise<void> {
    const octokit = await this.#getOctokit();
    const payload: {
      org: string;
      email?: string;
      invitee_id?: number;
      team_ids?: number[];
    } = { org };

    if (String(userIdOrEmail).includes('@')) {
      payload.email = String(userIdOrEmail);
    } else {
      payload.invitee_id = parseInt(String(userIdOrEmail), 10);
    }

    if (teamIds?.length) {
      payload.team_ids = teamIds.map(Number);
    }

    await octokit.request('POST /orgs/{org}/invitations', payload);
  }

  /**
   * Remove an active member from the organization. An invitation still open is
   * not a member yet: `withdrawOrganizationInvitation`.
   * @param {string} org - Organization login
   * @param {string} username - GitHub username
   */
  async removeFromOrganization(org: string, username: string): Promise<void> {
    const octokit = await this.#getOctokit();
    await octokit.request('DELETE /orgs/{org}/members/{username}', {
      org,
      username,
    });
  }

  /**
   * Cancel a user's open invitation to the organization, with the team places
   * it names. The same app permission as removing a member (Members, write).
   */
  async withdrawOrganizationInvitation(org: string, username: string): Promise<void> {
    const octokit = await this.#getOctokit();
    await octokit.request('DELETE /orgs/{org}/memberships/{username}', { org, username });
  }

  /**
   * Check if user is a member of the organization
   * @param {string} org - Organization login
   * @param {string} username - GitHub username
   * @returns {Promise<boolean>}
   */
  async isUserMemberOfOrganization(org: string, username: string): Promise<boolean> {
    const octokit = await this.#getOctokit();
    try {
      await octokit.request('GET /orgs/{org}/members/{username}', {
        org,
        username,
      });
      return true;
    } catch (error: unknown) {
      if (isNotFound(error)) return false;
      throw error;
    }
  }

  /**
   * Where a user stands with the organization, and at which role (`admin` for
   * an owner, or someone invited as one): an `active` member or `pending` (an
   * open invitation). Null without a membership or an open invitation; Github
   * drops invitations after 7 days.
   */
  async orgMembership(
    org: string,
    username: string
  ): Promise<{ state: 'active' | 'pending'; role: string } | null> {
    const octokit = await this.#getOctokit();
    try {
      const { data } = await octokit.request('GET /orgs/{org}/memberships/{username}', {
        org,
        username,
      });
      return { state: data.state === 'pending' ? 'pending' : 'active', role: data.role };
    } catch (error: unknown) {
      if (isNotFound(error)) return null;
      throw error;
    }
  }

  /** `orgMembership`'s state alone, `none` without one. */
  async orgMembershipState(org: string, username: string): Promise<'active' | 'pending' | 'none'> {
    return (await this.orgMembership(org, username))?.state ?? 'none';
  }

  /**
   * Get a user by their login
   * @param {string} username - GitHub username
   * @returns {Promise<Object>}
   */
  async getUserByLogin(username: string): Promise<any> {
    const octokit = await this.#getOctokit();
    const { data } = await octokit.request('GET /users/{username}', { username });
    return data;
  }

  /**
   * A user's current login, looked up by their numeric Github id, or `null` when
   * Github no longer has that account (deleted or suspended). Logins change on
   * rename and a released one can be claimed by someone else; the id never does.
   * @param {string} id - Github user id (`Account.account_id`)
   */
  async getLoginById(id: string): Promise<string | null> {
    const octokit = await this.#getOctokit();
    try {
      const { data } = await octokit.request('GET /user/{account_id}', {
        account_id: Number(id),
      });
      return data.login;
    } catch (error: unknown) {
      if (isNotFound(error)) return null;
      throw error;
    }
  }

  // ─── Teams ─────────────────────────────────────────────────────────────────

  /**
   * Create a team. Github answers 422 when the organization already has a team
   * of that name (or slug); that error is thrown as is, with its `status`, and
   * the existing team is never returned in its place: a team of the same name
   * may be another classroom's. Callers that may take an existing team (a
   * classroom's own `-students` / `-assistants` team, see ensureClassroomTeam)
   * look it up themselves.
   * @param {string} org - Organization login
   * @param {string} name - Team name
   * @returns {Promise<{id: number, slug: string, name: string}>}
   */
  async createTeam(
    org: string,
    name: string
  ): Promise<{ id: number; slug: string; name: string; node_id?: string }> {
    const octokit = await this.#getOctokit();
    const { data } = await octokit.request('POST /orgs/{org}/teams', {
      org,
      name,
      privacy: 'closed',
    });
    return { id: data.id, slug: data.slug, name: data.name };
  }

  /**
   * Get a team by slug
   * @param {string} org - Organization login
   * @param {string} teamSlug - Team slug
   * @returns {Promise<{id: number, slug: string, name: string}>}
   */
  async getTeam(
    org: string,
    teamSlug: string
  ): Promise<{ id: number; slug: string; name: string; node_id: string }> {
    const octokit = await this.#getOctokit();
    const { data } = await octokit.request('GET /orgs/{org}/teams/{team_slug}', {
      org,
      team_slug: teamSlug,
    });
    return { id: data.id, slug: data.slug, name: data.name, node_id: data.node_id };
  }

  /**
   * A team of the organization by its id, under its current slug and name;
   * null when Github has no team of that id there (see fetchTeamById).
   * @param {string} orgId - The organization's Github id (GitOrganization.provider_id)
   * @param {string} teamId - The team's Github id (Team.provider_id)
   */
  async getTeamById(orgId: string, teamId: string): Promise<GithubTeamRef | null> {
    return fetchTeamById(await this.#getOctokit(), orgId, teamId);
  }

  // ─── Latency-bounded probes ────────────────────────────────────────────────

  /**
   * An installation client on `ImmediateOctokit`, for probes a caller has to
   * answer within seconds (a create preview asking whether names are free).
   *
   * `#getOctokit` is the umbrella client: on a rate limit its throttling plugin
   * sleeps for as long as GitHub asks (up to an hour) and its retry plugin
   * retries a 5xx three times with growing backoff. A probe that must answer
   * inside a request would hang behind either. This client throws a rate limit
   * at once, and each probe passes `retries: 0` so a 5xx is thrown too. Cached
   * apart from `#installationCache`: the two clients behave differently and
   * must never be handed out in each other's place.
   */
  static #immediateCache: Map<string, { octokit: Octokit; expiresAt: number }> = new Map();

  async #getImmediateOctokit(): Promise<Octokit> {
    // Dependency injection hook (used by tests).
    if (this._octokit) {
      return this._octokit;
    }
    const cached = GitHubProvider.#immediateCache.get(this.installationId);
    if (cached && Date.now() < cached.expiresAt) {
      return cached.octokit;
    }
    const app = new App({
      appId: process.env.GITHUB_APP_ID!,
      privateKey: privateKey!,
      Octokit: ImmediateOctokit,
    });
    const octokit = await app.getInstallationOctokit(Number(this.installationId));
    GitHubProvider.#immediateCache.set(this.installationId, {
      octokit,
      expiresAt: Date.now() + GitHubProvider.#CACHE_TTL_MS,
    });
    return octokit;
  }

  /**
   * Read the organization once — no throttle sleep, no retry, abortable.
   * Throws on any failure; a dead installation can answer later team lookups
   * with 404, so this is what tells "reachable" apart from "absent".
   * @param {string} org - Organization login
   * @param {Object} [options.signal] - Aborts the request
   */
  async probeOrganization(org: string, options: { signal?: AbortSignal } = {}): Promise<void> {
    const octokit = await this.#getImmediateOctokit();
    await octokit.request('GET /orgs/{org}', {
      org,
      request: { retries: 0, ...(options.signal ? { signal: options.signal } : {}) },
    });
  }

  /**
   * Whether a team slug exists in the organization: true, false on a 404, and
   * any other answer (rate limit, 5xx, abort) thrown — never read as "free".
   * No throttle sleep, no retry.
   * @param {string} org - Organization login
   * @param {string} teamSlug - Team slug
   * @param {Object} [options.signal] - Aborts the request
   */
  async probeTeam(
    org: string,
    teamSlug: string,
    options: { signal?: AbortSignal } = {}
  ): Promise<boolean> {
    const octokit = await this.#getImmediateOctokit();
    try {
      await octokit.request('GET /orgs/{org}/teams/{team_slug}', {
        org,
        team_slug: teamSlug,
        request: { retries: 0, ...(options.signal ? { signal: options.signal } : {}) },
      });
      return true;
    } catch (error: unknown) {
      if (isNotFound(error)) return false;
      throw error;
    }
  }

  /**
   * Get all teams in organization
   * @param {string} org - Organization login
   * @returns {Promise<Object[]>}
   */
  async getTeams(org: string): Promise<any[]> {
    const octokit = await this.#getOctokit();
    const { data } = await octokit.request('GET /orgs/{org}/teams', { org });
    return data;
  }

  /**
   * Update a team. GitHub regenerates the slug from the new name server-side,
   * and the response contains the authoritative new slug.
   * @param {string} org - Organization login
   * @param {string} currentSlug - Current team slug
   * @param {{ name: string }} patch - New name
   * @returns {Promise<{ id: number; slug: string; name: string; node_id: string }>}
   */
  async updateTeam(
    org: string,
    currentSlug: string,
    patch: { name: string }
  ): Promise<{ id: number; slug: string; name: string; node_id: string }> {
    const octokit = await this.#getOctokit();
    const { data } = await octokit.request('PATCH /orgs/{org}/teams/{team_slug}', {
      org,
      team_slug: currentSlug,
      name: patch.name,
    });
    return { id: data.id, slug: data.slug, name: data.name, node_id: data.node_id };
  }

  /**
   * Delete a team
   * @param {string} org - Organization login
   * @param {string} teamSlug - Team slug
   */
  async deleteTeam(org: string, teamSlug: string): Promise<void> {
    const octokit = await this.#getOctokit();
    await octokit.request('DELETE /orgs/{org}/teams/{team_slug}', {
      org,
      team_slug: teamSlug,
    });
  }

  /**
   * Add a member to a team
   * @param {string} org - Organization login
   * @param {string} teamSlug - Team slug
   * @param {string} username - GitHub username
   */
  async addTeamMember(org: string, teamSlug: string, username: string): Promise<void> {
    const octokit = await this.#getOctokit();
    await octokit.request('PUT /orgs/{org}/teams/{team_slug}/memberships/{username}', {
      org,
      team_slug: teamSlug,
      username,
    });
  }

  /**
   * Remove a member from a team
   * @param {string} org - Organization login
   * @param {string} teamSlug - Team slug
   * @param {string} username - GitHub username
   */
  async removeTeamMember(org: string, teamSlug: string, username: string): Promise<void> {
    const octokit = await this.#getOctokit();
    await octokit.request('DELETE /orgs/{org}/teams/{team_slug}/memberships/{username}', {
      org,
      team_slug: teamSlug,
      username,
    });
  }

  /**
   * Add team permission to repository
   * @param {string} org - Organization login
   * @param {string} repo - Repository name
   * @param {string} teamSlug - Team slug
   * @param {string} permission - Permission level (pull, push, admin, maintain, triage)
   */
  async addTeamToRepo(
    org: string,
    repo: string,
    teamSlug: string,
    permission: string
  ): Promise<void> {
    const octokit = await this.#getOctokit();
    await octokit.request('PUT /orgs/{org}/teams/{team_slug}/repos/{owner}/{repo}', {
      org,
      team_slug: teamSlug,
      owner: org,
      repo,
      permission,
    });
  }

  // ─── Collaborators ─────────────────────────────────────────────────────────

  /**
   * Add a collaborator to a repository
   * @param {string} org - Organization login
   * @param {string} repo - Repository name
   * @param {string} username - GitHub username
   * @param {string} permission - Permission level (default: maintain)
   * @returns The invitation Github sent (who it went to, by id), or null when
   *   the user already had access (an org member, an existing collaborator).
   */
  async addCollaborator(
    org: string,
    repo: string,
    username: string,
    permission: string = 'maintain'
  ): Promise<{ id: number; inviteeId: number | null } | null> {
    const octokit = await this.#getOctokit();
    const { status, data } = await octokit.request(
      'PUT /repos/{owner}/{repo}/collaborators/{username}',
      { owner: org, repo, username, permission }
    );
    if (status !== 201 || !data) return null;
    const inviteeId = data.invitee?.id;
    return { id: githubId(data.id), inviteeId: inviteeId == null ? null : githubId(inviteeId) };
  }

  /** Withdraw a pending invitation to a repository. */
  async deleteRepoInvitation(org: string, repo: string, invitationId: number): Promise<void> {
    const octokit = await this.#getOctokit();
    await octokit.request('DELETE /repos/{owner}/{repo}/invitations/{invitation_id}', {
      owner: org,
      repo,
      invitation_id: invitationId,
    });
  }

  // ─── GitHub Pages ──────────────────────────────────────────────────────────

  // There is no enable: Classmoji never turns GitHub Pages on. The reader and
  // the OFF switch below are for retiring the sites legacy repos already have.

  /**
   * Read a repository's GitHub Pages configuration, or `null` when it has none.
   *
   * GitHub answers 404 for "this repo has no Pages site", which is a fact about
   * the repo rather than a failure — so it becomes `null` here and every other
   * status still throws. Callers get one value to branch on instead of having
   * to re-derive "absent" from an exception.
   *
   * `null` is "GitHub reports no Pages site here", which a repo this
   * installation cannot see produces too — same 404, and indistinguishable
   * from the status alone. Anything treating `null` as an all-clear should
   * confirm the repo with `repositoryExists`.
   */
  async getRepoPages(org: string, repo: string): Promise<RepoPagesInfo | null> {
    const octokit = await this.#getOctokit();
    try {
      const { data } = await octokit.request('GET /repos/{owner}/{repo}/pages', {
        owner: org,
        repo,
      });
      return {
        htmlUrl: data.html_url ?? null,
        status: data.status ?? null,
        buildType: (data as { build_type?: string | null }).build_type ?? null,
        sourceBranch: data.source?.branch ?? null,
        sourcePath: data.source?.path ?? null,
      };
    } catch (error: unknown) {
      if (isNotFound(error)) return null;
      throw error;
    }
  }

  /**
   * Turn GitHub Pages OFF for a repository.
   *
   * This exists for the content-delivery cutover: a content repo that is about
   * to be flipped private must stop serving `{org}.github.io/{repo}/…` first.
   * Pages left on a private repo is a leak — the site keeps serving the repo's
   * files to anyone who knows the URL, whatever the repo's visibility says.
   *
   * IDEMPOTENT: GitHub returns 404 both for "no such repo" and for "this repo
   * has no Pages site". We cannot tell those apart from the status alone, and
   * the second is the overwhelmingly common one for a re-run — so a 404 is
   * reported as `alreadyDisabled: true` rather than thrown. That makes
   * `alreadyDisabled` mean "GitHub has no Pages site here to remove", NOT "the
   * repo exists and is clean": a caller about to act on the all-clear — flip
   * the repo private, say — must confirm the repo with `repositoryExists`.
   *
   * @param {string} org - Organization login
   * @param {string} repo - Repository name
   * @returns {Promise<{alreadyDisabled: boolean}>} `true` when there was nothing to turn off
   */
  async disableGitHubPages(org: string, repo: string): Promise<{ alreadyDisabled: boolean }> {
    const octokit = await this.#getOctokit();
    try {
      await octokit.request('DELETE /repos/{owner}/{repo}/pages', {
        owner: org,
        repo,
      });
      return { alreadyDisabled: false };
    } catch (error: unknown) {
      if (isNotFound(error)) return { alreadyDisabled: true };
      throw error;
    }
  }

  // ─── Webhooks ──────────────────────────────────────────────────────────────

  /**
   * Verify a GitHub webhook signature
   * @param {string} payload - Raw request body
   * @param {string} signature - X-Hub-Signature-256 header value
   * @returns {boolean}
   */
  verifyWebhook(payload: string, signature: string): boolean {
    const secret = process.env.GITHUB_WEBHOOK_SECRET!;
    const expected = 'sha256=' + createHmac('sha256', secret).update(payload).digest('hex');
    const sigBuf = Buffer.from(signature);
    const expBuf = Buffer.from(expected);
    // timingSafeEqual throws on unequal lengths, which leaks length via timing.
    // Compare a self-hash to consume similar CPU then return false.
    if (sigBuf.length !== expBuf.length) {
      timingSafeEqual(expBuf, expBuf);
      return false;
    }
    try {
      return timingSafeEqual(sigBuf, expBuf);
    } catch {
      return false;
    }
  }

  // ─── App Management ────────────────────────────────────────────────────────

  /**
   * Remove the GitHub App installation
   */
  async removeInstallation(): Promise<void> {
    const app = new App({
      appId: process.env.GITHUB_APP_ID!,
      privateKey: privateKey!,
    });

    await app.octokit.request('DELETE /app/installations/{installation_id}', {
      installation_id: Number(this.installationId),
    });
  }

  // ─── Projects (GitHub Projects V2) ────────────────────────────────────────

  /**
   * List organization projects (ProjectsV2)
   * @param {string} org - Organization login
   * @returns {Promise<Object[]>} Array of projects with node_id, title, number
   */
  async listOrganizationProjects(org: string): Promise<any[]> {
    const octokit = await this.#getOctokit();
    const result = await octokit.graphql<{
      organization: {
        projectsV2: {
          nodes: Array<{ id: string; title: string; number: number; url: string }>;
        };
      };
    }>(
      `
      query($org: String!) {
        organization(login: $org) {
          projectsV2(first: 50, orderBy: {field: TITLE, direction: ASC}) {
            nodes {
              id
              title
              number
              url
            }
          }
        }
      }
    `,
      { org }
    );
    return result.organization.projectsV2.nodes;
  }

  /**
   * Copy a project from a template
   * @param {string} templateProjectId - Source project node_id to copy
   * @param {string} ownerId - Owner node_id (organization)
   * @param {string} title - Title for the new project
   * @returns {Promise<{id: string, number: number, url: string}>}
   */
  async copyProjectFromTemplate(
    templateProjectId: string,
    ownerId: string,
    title: string
  ): Promise<{ id: string; number: number; url: string }> {
    const octokit = await this.#getOctokit();
    const result = await octokit.graphql<{
      copyProjectV2: {
        projectV2: { id: string; number: number; url: string };
      };
    }>(
      `
      mutation($projectId: ID!, $ownerId: ID!, $title: String!) {
        copyProjectV2(input: {projectId: $projectId, ownerId: $ownerId, title: $title, includeDraftIssues: false}) {
          projectV2 {
            id
            number
            url
          }
        }
      }
    `,
      {
        projectId: templateProjectId,
        ownerId,
        title,
      }
    );
    return result.copyProjectV2.projectV2;
  }

  /**
   * Get organization node_id for project creation
   * @param {string} org - Organization login
   * @returns {Promise<string>} Organization node_id
   */
  async getOrganizationNodeId(org: string): Promise<string> {
    const octokit = await this.#getOctokit();
    const { data } = await octokit.request('GET /orgs/{org}', { org });
    return data.node_id;
  }

  /**
   * Add an issue to a project and set it to the first status column
   * @param {string} projectId - Project node_id
   * @param {string} contentId - Issue/PR node_id
   * @returns {Promise<{itemId: string}>}
   */
  async addIssueToProject(projectId: string, contentId: string): Promise<{ itemId: string }> {
    const octokit = await this.#getOctokit();

    // Add item to project
    const addResult = await octokit.graphql<{
      addProjectV2ItemById: {
        item: { id: string };
      };
    }>(
      `
      mutation($projectId: ID!, $contentId: ID!) {
        addProjectV2ItemById(input: {projectId: $projectId, contentId: $contentId}) {
          item {
            id
          }
        }
      }
    `,
      { projectId, contentId }
    );

    const itemId = addResult.addProjectV2ItemById.item.id;

    // Get project's Status field and first option
    const statusField = await this.getProjectStatusField(projectId);

    if (statusField && statusField.firstOptionId) {
      // Set item to first status column
      await this.setProjectItemStatus(
        projectId,
        itemId,
        statusField.fieldId,
        statusField.firstOptionId
      );
    }

    return { itemId };
  }

  /**
   * Get the Status field and its first option from a project
   * @param {string} projectId - Project node_id
   * @returns {Promise<{fieldId: string, firstOptionId: string} | null>}
   */
  async getProjectStatusField(
    projectId: string
  ): Promise<{ fieldId: string; firstOptionId: string } | null> {
    const octokit = await this.#getOctokit();

    const result = await octokit.graphql<{
      node: {
        field: {
          id: string;
          options: Array<{ id: string; name: string }>;
        } | null;
      } | null;
    }>(
      `
      query($projectId: ID!) {
        node(id: $projectId) {
          ... on ProjectV2 {
            field(name: "Status") {
              ... on ProjectV2SingleSelectField {
                id
                options {
                  id
                  name
                }
              }
            }
          }
        }
      }
    `,
      { projectId }
    );

    const field = result.node?.field;
    if (!field || !field.options || field.options.length === 0) {
      return null;
    }

    return {
      fieldId: field.id,
      firstOptionId: field.options[0].id,
    };
  }

  /**
   * Set a project item's status field
   * @param {string} projectId - Project node_id
   * @param {string} itemId - Project item node_id
   * @param {string} fieldId - Status field node_id
   * @param {string} optionId - Status option node_id
   * @returns {Promise<void>}
   */
  async setProjectItemStatus(
    projectId: string,
    itemId: string,
    fieldId: string,
    optionId: string
  ): Promise<void> {
    const octokit = await this.#getOctokit();

    await octokit.graphql(
      `
      mutation($projectId: ID!, $itemId: ID!, $fieldId: ID!, $optionId: String!) {
        updateProjectV2ItemFieldValue(input: {
          projectId: $projectId,
          itemId: $itemId,
          fieldId: $fieldId,
          value: { singleSelectOptionId: $optionId }
        }) {
          projectV2Item {
            id
          }
        }
      }
    `,
      { projectId, itemId, fieldId, optionId }
    );
  }

  /**
   * Add a team as collaborator to a GitHub Project V2
   * @param {string} projectId - Project node_id
   * @param {string} orgLogin - Organization login
   * @param {string} teamSlug - Team slug
   * @param {string} role - ADMIN, WRITER, or READER (default: WRITER)
   * @returns {Promise<void>}
   */
  async addTeamToProject(
    projectId: string,
    orgLogin: string,
    teamSlug: string,
    role: string = 'WRITER'
  ): Promise<void> {
    const octokit = await this.#getOctokit();

    // Get team node_id
    const team = await this.getTeam(orgLogin, teamSlug);

    // Add team to project using updateProjectV2Collaborators mutation
    await octokit.graphql(
      `
      mutation($projectId: ID!, $teamId: ID!, $role: ProjectV2Roles!) {
        updateProjectV2Collaborators(input: {
          projectId: $projectId
          collaborators: [{ teamId: $teamId, role: $role }]
        }) {
          collaborators { totalCount }
        }
      }
    `,
      { projectId, teamId: team.node_id, role }
    );
  }

  /**
   * Link a repository to a GitHub Project V2
   * @param {string} projectId - Project node_id
   * @param {string} repoNodeId - Repository node_id
   * @returns {Promise<void>}
   */
  async linkRepoToProject(projectId: string, repoNodeId: string): Promise<void> {
    const octokit = await this.#getOctokit();
    await octokit.graphql(
      `
      mutation($projectId: ID!, $repositoryId: ID!) {
        linkProjectV2ToRepository(input: {
          projectId: $projectId
          repositoryId: $repositoryId
        }) {
          repository { id }
        }
      }
    `,
      { projectId, repositoryId: repoNodeId }
    );
  }

  /**
   * Update a GitHub Project V2 title
   * @param {string} projectId - Project node_id
   * @param {string} title - New project title
   * @returns {Promise<void>}
   */
  async updateProjectTitle(projectId: string, title: string): Promise<void> {
    const octokit = await this.#getOctokit();
    await octokit.graphql(
      `
      mutation($projectId: ID!, $title: String!) {
        updateProjectV2(input: {
          projectId: $projectId
          title: $title
        }) {
          projectV2 { id title }
        }
      }
    `,
      { projectId, title }
    );
  }

  /**
   * Get issue node_id from issue number
   * @param {string} org - Organization login
   * @param {string} repo - Repository name
   * @param {number} issueNumber - Issue number
   * @returns {Promise<string>} Issue node_id
   */
  async getIssueNodeId(org: string, repo: string, issueNumber: number): Promise<string> {
    const octokit = await this.#getOctokit();
    const { data } = await octokit.request('GET /repos/{owner}/{repo}/issues/{issue_number}', {
      owner: org,
      repo,
      issue_number: issueNumber,
    });
    return data.node_id;
  }

  // ─── Utilities ─────────────────────────────────────────────────────────────

  /**
   * Get clone URL with authentication token
   * @param {string} org - Organization login
   * @param {string} repo - Repository name
   * @param {string} token - Access token
   * @returns {string}
   */
  getCloneUrl(org: string, repo: string, token: string): string {
    return `https://x-access-token:${token}@github.com/${org}/${repo}.git`;
  }

  /**
   * Clear the installation cache (useful for testing or cache invalidation)
   */
  static clearCache() {
    GitHubProvider.#installationCache.clear();
  }

  // ─── Low-level Access (for advanced use cases) ────────────────────────────

  /**
   * Get the raw Octokit instance for direct API access
   * Use this when you need to make API calls not covered by this provider
   * @returns {Promise<Octokit>}
   */
  async getOctokit(): Promise<Octokit> {
    return this.#getOctokit();
  }

  /**
   * Get an Octokit instance authenticated with a user's personal access token
   * @param {string} token - Personal access token
   * @returns {Octokit}
   */
  static getUserOctokit(token: string): Octokit {
    return new CappedOctokit({ auth: token });
  }

  /**
   * A user-token Octokit that reports a rate limit instead of waiting it out
   * (see `ImmediateOctokit`). For calls made while a web or MCP request waits
   * on the answer, where a throttled request should come back as an error the
   * caller can explain rather than hold the request open.
   * @param {string} token - The user's GitHub token
   * @returns {Octokit}
   */
  static getImmediateUserOctokit(token: string): Octokit {
    return new ImmediateOctokit({ auth: token });
  }

  /**
   * Get an app-authenticated (JWT) Octokit instance for app-level endpoints
   * such as `GET /app/installations/{installation_id}`. Not scoped to a single
   * installation — use the instance methods for installation-scoped calls.
   *
   * Throttling is DISABLED on this client: a rate limit is thrown immediately
   * rather than slept off. See `ImmediateOctokit`.
   * @returns {Octokit}
   */
  static getAppOctokit(): Octokit {
    const app = new App({
      appId: process.env.GITHUB_APP_ID!,
      privateKey: privateKey!,
      // A rate limit has to come back as an error, not as an hour-long sleep —
      // see `ImmediateOctokit`. Every caller of this (the repair lookup, the
      // installation webhooks, the post-install redirect) turns a throttle into
      // a "try again in N seconds" answer, which it cannot do if the throttling
      // plugin swallowed the 403 first.
      Octokit: ImmediateOctokit,
    });
    return app.octokit;
  }
}
