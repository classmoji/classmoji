import { describe, expect, it } from 'vitest';
import { clientKey, limiterKey } from '../src/clientKey.ts';
import { configuredDsn, ingestUrl, parseDsn, sameDsn, type Dsn } from '../src/dsn.ts';

describe('clientKey', () => {
  it('keys IPv4 by address and IPv6 by its /64', () => {
    expect(limiterKey('203.0.113.7')).toBe('203.0.113.7');
    expect(limiterKey('2001:db8:aa:bb:1:2:3:4')).toBe('2001:db8:aa:bb::/64');
    expect(limiterKey('2001:DB8:AA:BB::9')).toBe('2001:db8:aa:bb::/64');
    expect(limiterKey('::ffff:198.51.100.1')).toBe('198.51.100.1');
  });

  it('reads cf-connecting-ip only, and shares one bucket without it', () => {
    expect(clientKey(new Headers({ 'cf-connecting-ip': '198.51.100.9' }))).toBe('198.51.100.9');
    expect(clientKey(new Headers({ 'x-forwarded-for': '198.51.100.9' }))).toBe('unknown');
  });
});

/** A DSN the test knows parses. */
function dsnOf(value: string): Dsn {
  const parsed = parseDsn(value);
  if (!parsed) throw new Error(`not a DSN: ${value}`);
  return parsed;
}

describe('DSNs', () => {
  const dsn = dsnOf('https://key@o1.ingest.us.sentry.io/123');

  it('parses every part', () => {
    expect(dsn).toEqual({
      protocol: 'https:',
      publicKey: 'key',
      host: 'o1.ingest.us.sentry.io',
      port: '',
      path: '',
      projectId: '123',
    });
    expect(ingestUrl(dsn)).toBe(
      'https://o1.ingest.us.sentry.io/api/123/envelope/?sentry_version=7&sentry_key=key'
    );
  });

  it('refuses what is not a browser DSN', () => {
    for (const value of [
      '',
      'nope',
      'ftp://key@host/1',
      'https://host/1',
      'https://key@host/',
      'https://key@host/abc',
      'https://key:secret@host/1',
      'https://key@host/1?x=1',
      'https://key@host/1#x',
      7,
      null,
    ]) {
      expect(parseDsn(value)).toBeNull();
    }
  });

  it('configures http for a local ingest only', () => {
    expect(configuredDsn('http://key@localhost:18931/1')).not.toBeNull();
    expect(configuredDsn('http://key@[::1]:18931/1')).not.toBeNull();
    expect(configuredDsn('http://key@o1.ingest.sentry.io/1')).toBeNull();
  });

  it('compares every part', () => {
    expect(sameDsn(dsn, dsnOf('https://key@O1.INGEST.US.SENTRY.IO/123'))).toBe(true);
    expect(sameDsn(dsn, dsnOf('https://key@o1.ingest.us.sentry.io:443/123'))).toBe(true);
    expect(sameDsn(dsn, dsnOf('https://key@o1.ingest.us.sentry.io:444/123'))).toBe(false);
  });
});
