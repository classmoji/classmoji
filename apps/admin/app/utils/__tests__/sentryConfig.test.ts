/**
 * The browser's Sentry config from the root loader: the Worker's bindings on
 * Cloudflare (SENTRY_ENVIRONMENT var), process.env on Fly (environment from
 * FLY_APP_NAME), null without a DSN.
 */
import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { RouterContextProvider } from 'react-router';
import { cloudflareContext } from '@classmoji/workers/context';
import { browserSentryConfig } from '../sentryConfig.server';

const DSN = 'https://public@o0.ingest.sentry.io/0';

const workerContext = (env: Record<string, unknown>) => {
  const context = new RouterContextProvider();
  context.set(cloudflareContext, {
    env,
    ctx: { waitUntil: () => {}, passThroughOnException: () => {} },
  });
  return context;
};

afterEach(() => vi.unstubAllEnvs());

describe('browserSentryConfig', () => {
  it('reads the Worker bindings on Cloudflare, not process.env', () => {
    vi.stubEnv('SENTRY_DSN', 'https://other@o0.ingest.sentry.io/1');
    expect(
      browserSentryConfig(workerContext({ SENTRY_DSN: ` ${DSN} `, SENTRY_ENVIRONMENT: 'staging' }))
    ).toEqual({ dsn: DSN, environment: 'staging' });
  });

  it('is null on a Worker without a DSN, even when process.env has one', () => {
    vi.stubEnv('SENTRY_DSN', DSN);
    expect(browserSentryConfig(workerContext({ SENTRY_ENVIRONMENT: 'production' }))).toBeNull();
  });

  it('reads process.env on Fly, the environment from the Fly app name', () => {
    vi.stubEnv('SENTRY_DSN', DSN);
    vi.stubEnv('FLY_APP_NAME', 'classmoji-admin-staging');
    vi.stubEnv('SENTRY_ENVIRONMENT', '');
    expect(browserSentryConfig(new RouterContextProvider())).toEqual({
      dsn: DSN,
      environment: 'staging',
    });
  });

  it('adds the tunnel from the Worker binding, not from process.env', () => {
    vi.stubEnv('SENTRY_TUNNEL_URL', 'https://elsewhere.example/e');
    expect(
      browserSentryConfig(
        workerContext({
          SENTRY_DSN: DSN,
          SENTRY_ENVIRONMENT: 'staging',
          SENTRY_TUNNEL_URL: 'https://errors.staging.classmoji.io/e',
        })
      )
    ).toEqual({
      dsn: DSN,
      environment: 'staging',
      tunnel: 'https://errors.staging.classmoji.io/e',
    });
  });

  it('leaves the tunnel out when it is unset or unusable', () => {
    for (const SENTRY_TUNNEL_URL of [undefined, '', 'http://errors.classmoji.io/e', 42]) {
      const config = browserSentryConfig(
        workerContext({ SENTRY_DSN: DSN, SENTRY_ENVIRONMENT: 'staging', SENTRY_TUNNEL_URL })
      );
      expect(config).toEqual({ dsn: DSN, environment: 'staging' });
    }
  });

  it('reads the tunnel from process.env on Fly', () => {
    vi.stubEnv('SENTRY_DSN', DSN);
    vi.stubEnv('FLY_APP_NAME', 'classmoji-admin');
    vi.stubEnv('SENTRY_ENVIRONMENT', '');
    vi.stubEnv('SENTRY_TUNNEL_URL', 'https://errors.classmoji.io/e');
    expect(browserSentryConfig(new RouterContextProvider())).toEqual({
      dsn: DSN,
      environment: 'production',
      tunnel: 'https://errors.classmoji.io/e',
    });
  });

  it('is null on Fly without SENTRY_DSN', () => {
    vi.stubEnv('SENTRY_DSN', '');
    expect(browserSentryConfig(new RouterContextProvider())).toBeNull();
  });
});

describe('how the Worker gets SENTRY_TUNNEL_URL', () => {
  const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');

  // A var would switch every admin browser to the relay on the deploy that
  // adds it, before the relay's host answers; and wrangler refuses a var and
  // a secret of the same name. So it is an optional secret only.
  it('is no wrangler var in any environment', () => {
    expect(read('../../../wrangler.jsonc')).not.toMatch(/"SENTRY_TUNNEL_URL"\s*:/);
  });

  it.each(['deploy-fly-staging.yml', 'deploy-fly-prod.yml'])(
    'is an optional secret of deploy-admin-worker in %s',
    workflow => {
      const text = read(`../../../../../.github/workflows/${workflow}`);
      const optional = text.match(/const optional = \[([\s\S]*?)\];/)?.[1] ?? '';
      expect(optional).toContain('"SENTRY_DSN"');
      expect(optional).toContain('"SENTRY_TUNNEL_URL"');
    }
  );
});
