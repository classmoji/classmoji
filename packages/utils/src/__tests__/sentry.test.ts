import { describe, it, expect } from 'vitest';
import {
  parseSentryConfig,
  sentryBrowserConfig,
  sentryEnvironment,
  sentryTunnelOrigin,
  sentryTunnelUrl,
  serializeSentryConfig,
} from '../sentry.ts';

const DSN = 'https://public@o0.ingest.sentry.io/0';

describe('sentryEnvironment', () => {
  it('reads the environment from the Fly app name', () => {
    expect(sentryEnvironment('classmoji-webapp-staging')).toBe('staging');
    expect(sentryEnvironment('classmoji-pages-dev')).toBe('dev');
    expect(sentryEnvironment('classmoji-slides')).toBe('production');
  });

  it('is development off Fly', () => {
    expect(sentryEnvironment(undefined)).toBe('development');
    expect(sentryEnvironment('  ')).toBe('development');
  });
});

describe('sentryBrowserConfig', () => {
  it('is null without a DSN, so Sentry stays off', () => {
    expect(sentryBrowserConfig({})).toBeNull();
    expect(sentryBrowserConfig({ SENTRY_DSN: ' ', FLY_APP_NAME: 'classmoji-webapp' })).toBeNull();
  });

  it('returns the DSN and the environment only', () => {
    expect(
      sentryBrowserConfig({
        SENTRY_DSN: ` ${DSN} `,
        FLY_APP_NAME: 'classmoji-webapp-staging',
        DATABASE_URL: 'postgres://secret',
      })
    ).toEqual({ dsn: DSN, environment: 'staging' });
  });

  it('adds the tunnel when SENTRY_TUNNEL_URL is usable', () => {
    expect(
      sentryBrowserConfig({
        SENTRY_DSN: DSN,
        SENTRY_TUNNEL_URL: ' https://errors.classmoji.io/e ',
        FLY_APP_NAME: 'classmoji-webapp',
      })
    ).toEqual({ dsn: DSN, environment: 'production', tunnel: 'https://errors.classmoji.io/e' });
  });

  it('has no tunnel key at all when SENTRY_TUNNEL_URL is unset or unusable', () => {
    for (const SENTRY_TUNNEL_URL of [
      undefined,
      '',
      '  ',
      'errors.classmoji.io/e',
      'http://errors.classmoji.io/e',
    ]) {
      const config = sentryBrowserConfig({ SENTRY_DSN: DSN, SENTRY_TUNNEL_URL });
      expect(config).toEqual({ dsn: DSN, environment: 'development' });
      expect(config && 'tunnel' in config).toBe(false);
    }
  });

  it('is still null without a DSN, whatever the tunnel', () => {
    expect(sentryBrowserConfig({ SENTRY_TUNNEL_URL: 'https://errors.classmoji.io/e' })).toBeNull();
  });
});

describe('sentryTunnelUrl', () => {
  it.each([
    ['https://errors.classmoji.io/e', 'https://errors.classmoji.io/e'],
    ['https://errors.staging.classmoji.io/e', 'https://errors.staging.classmoji.io/e'],
    ['  https://errors.classmoji.io/e  ', 'https://errors.classmoji.io/e'],
    ['https://ERRORS.classmoji.io/e', 'https://errors.classmoji.io/e'],
    ['http://localhost:18920/e', 'http://localhost:18920/e'],
    ['http://127.0.0.1:18920/e', 'http://127.0.0.1:18920/e'],
    ['http://[::1]:18920/e', 'http://[::1]:18920/e'],
    ['http://errors.localhost/e', 'http://errors.localhost/e'],
  ])('accepts %s', (value, expected) => {
    expect(sentryTunnelUrl(value)).toBe(expected);
  });

  it.each([
    undefined,
    null,
    42,
    '',
    '   ',
    '/e',
    'errors.classmoji.io/e',
    'http://errors.classmoji.io/e',
    'http://10.0.0.5/e',
    'ftp://errors.classmoji.io/e',
    'javascript:alert(1)',
    'data:text/plain,x',
    'https://user:pass@errors.classmoji.io/e',
    'https://user@errors.classmoji.io/e',
    'https://errors.classmoji.io/e#x',
  ])('refuses %s', value => {
    expect(sentryTunnelUrl(value)).toBeNull();
  });
});

describe('sentryTunnelOrigin', () => {
  it('is the tunnel origin, or null when no tunnel is configured', () => {
    expect(sentryTunnelOrigin({ SENTRY_TUNNEL_URL: 'https://errors.classmoji.io/e' })).toBe(
      'https://errors.classmoji.io'
    );
    expect(sentryTunnelOrigin({})).toBeNull();
    expect(sentryTunnelOrigin({ SENTRY_TUNNEL_URL: 'http://errors.classmoji.io/e' })).toBeNull();
  });
});

describe('serializeSentryConfig / parseSentryConfig', () => {
  it('round-trips', () => {
    const config = { dsn: DSN, environment: 'production' };
    expect(parseSentryConfig(serializeSentryConfig(config))).toEqual(config);
  });

  it('cannot close the script tag it is embedded in', () => {
    const json = serializeSentryConfig({
      dsn: '</script><script>alert(1)</script>',
      environment: 'x',
    });
    expect(json).not.toContain('<');
    expect(parseSentryConfig(json)?.dsn).toBe('</script><script>alert(1)</script>');
  });

  it('treats a missing or malformed block as off', () => {
    expect(parseSentryConfig(null)).toBeNull();
    expect(parseSentryConfig('')).toBeNull();
    expect(parseSentryConfig('{not json')).toBeNull();
    expect(parseSentryConfig('{"dsn":"","environment":"x"}')).toBeNull();
    expect(
      parseSentryConfig('{"dsn":"https://k@o0.ingest.sentry.io/0","environment":""}')
    ).toBeNull();
    expect(parseSentryConfig('[1]')).toBeNull();
  });

  it('round-trips a tunnel', () => {
    const config = { dsn: DSN, environment: 'production', tunnel: 'https://errors.classmoji.io/e' };
    expect(parseSentryConfig(serializeSentryConfig(config))).toEqual(config);
  });

  it('drops an unusable tunnel but keeps reporting (directly)', () => {
    for (const tunnel of ['http://evil.example/e', 'javascript:alert(1)', 7, '', null]) {
      const parsed = parseSentryConfig(JSON.stringify({ dsn: DSN, environment: 'x', tunnel }));
      expect(parsed).toEqual({ dsn: DSN, environment: 'x' });
      expect(parsed && 'tunnel' in parsed).toBe(false);
    }
  });
});
