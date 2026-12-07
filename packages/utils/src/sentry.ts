/**
 * Browser error tracking (Sentry) for the webapp, pages, slides and admin.
 * (Server-side: `./sentryServer.ts` and `./sentryNode.ts`.)
 *
 * The DSN and environment are runtime settings, not build-time ones: they come
 * from the server's env (Infisical-synced Fly secrets), so nothing about Sentry
 * is baked into the bundle. Each app's root loader calls
 * `sentryBrowserConfig(process.env)`, the root document renders the result as
 * a JSON data block (`#sentry-config`), and the app's `entry.client.tsx` reads
 * it back before hydrating. No `SENTRY_DSN` means no config, and Sentry stays off.
 *
 * `SENTRY_TUNNEL_URL` (optional) sends the browser's envelopes to our own relay
 * (apps/errors, `errors.classmoji.io`) instead of Sentry's ingest host, which
 * ad and privacy blockers refuse: the SDK's `tunnel` option. Unset, or not a
 * usable URL, means no tunnel: the browser posts to Sentry directly, as before.
 * The SDK has no fallback, so while a configured tunnel is down, browser events
 * are lost (servers report directly either way).
 *
 * Everything here is pure (the env is passed in), so importing it from a
 * component never drags `process.env` into the client bundle.
 */

export type SentryBrowserConfig = {
  dsn: string;
  environment: string;
  /** The SDK's `tunnel` URL; absent means envelopes go to Sentry directly. */
  tunnel?: string;
};

/** Id of the `<script type="application/json">` the root documents render. */
export const SENTRY_CONFIG_ELEMENT_ID = 'sentry-config';

/**
 * The Sentry environment for a Fly app name: `classmoji-webapp-staging` is
 * staging, `…-dev` is dev, any other Fly app is production, and no Fly app at
 * all (a laptop) is development.
 */
export const sentryEnvironment = (flyAppName: string | undefined): string => {
  const app = flyAppName?.trim();
  if (!app) return 'development';
  if (app.endsWith('-staging')) return 'staging';
  if (app.endsWith('-dev')) return 'dev';
  return 'production';
};

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

/**
 * A tunnel URL, or null when the value is unset or unusable: https, or http
 * for a local host only (a local relay), with no credentials and no fragment.
 * Anything else is ignored rather than passed on, so a bad value leaves the
 * browser reporting directly instead of posting nowhere.
 */
export const sentryTunnelUrl = (value: unknown): string | null => {
  if (typeof value !== 'string' || !value.trim()) return null;
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    return null;
  }
  const local = LOCAL_HOSTS.has(url.hostname) || url.hostname.endsWith('.localhost');
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && local)) return null;
  if (url.username || url.password || url.hash) return null;
  return url.href;
};

/**
 * The tunnel's origin for a Content-Security-Policy `connect-src`, or null
 * when there is no (usable) tunnel, so an unset `SENTRY_TUNNEL_URL` adds
 * nothing to a policy.
 */
export const sentryTunnelOrigin = (env: Record<string, string | undefined>): string | null => {
  const tunnel = sentryTunnelUrl(env.SENTRY_TUNNEL_URL);
  return tunnel ? new URL(tunnel).origin : null;
};

/** What the browser needs to start Sentry, or null when `SENTRY_DSN` is unset. */
export const sentryBrowserConfig = (
  env: Record<string, string | undefined>
): SentryBrowserConfig | null => {
  const dsn = env.SENTRY_DSN?.trim();
  if (!dsn) return null;
  const tunnel = sentryTunnelUrl(env.SENTRY_TUNNEL_URL);
  return { dsn, environment: sentryEnvironment(env.FLY_APP_NAME), ...(tunnel ? { tunnel } : {}) };
};

/** JSON for an inline `<script>`: `<` is escaped so no value can close the tag. */
export const serializeSentryConfig = (config: SentryBrowserConfig): string =>
  JSON.stringify(config).replace(/</g, '\\u003c');

/** Parse the `#sentry-config` block's text; anything unusable is null (off). */
export const parseSentryConfig = (text: string | null | undefined): SentryBrowserConfig | null => {
  if (!text) return null;
  try {
    const value: unknown = JSON.parse(text);
    if (!value || typeof value !== 'object') return null;
    const { dsn, environment, tunnel } = value as Record<string, unknown>;
    if (typeof dsn !== 'string' || !dsn) return null;
    if (typeof environment !== 'string' || !environment) return null;
    // An unusable tunnel is dropped, not fatal: Sentry then reports directly.
    const usableTunnel = sentryTunnelUrl(tunnel);
    return { dsn, environment, ...(usableTunnel ? { tunnel: usableTunnel } : {}) };
  } catch {
    return null;
  }
};
