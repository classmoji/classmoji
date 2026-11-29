/**
 * The browser's Sentry settings (DSN + environment) for the root loader, read
 * at request time: runtime config, never baked into the bundle.
 *
 * On a Worker they come from its bindings (`SENTRY_DSN` secret,
 * `SENTRY_ENVIRONMENT` var in wrangler.jsonc); on Fly, where there is no
 * Worker context, from `process.env` (the environment from `FLY_APP_NAME`).
 * No DSN means null, and the browser leaves Sentry off. `SENTRY_TUNNEL_URL` (a
 * secret on the Worker, pushed by CI only when Infisical has it; from
 * `process.env` on Fly) sends the browser's envelopes through our relay
 * (apps/errors); unset or unusable, they go to Sentry directly.
 */
import type { RouterContextProvider } from 'react-router';
import { sentryTunnelUrl, type SentryBrowserConfig } from '@classmoji/utils/sentry';
import { sentryServerEnvironment } from '@classmoji/utils/sentry-server';
import { cloudflareContext } from '@classmoji/workers/context';

export const browserSentryConfig = (
  context: Readonly<RouterContextProvider>
): SentryBrowserConfig | null => {
  const env: object = context.get(cloudflareContext)?.env ?? process.env;
  const { SENTRY_DSN: dsn, SENTRY_TUNNEL_URL } = env as Record<string, unknown>;
  if (typeof dsn !== 'string' || !dsn.trim()) return null;
  const tunnel = sentryTunnelUrl(SENTRY_TUNNEL_URL);
  return {
    dsn: dsn.trim(),
    environment: sentryServerEnvironment(env),
    ...(tunnel ? { tunnel } : {}),
  };
};
