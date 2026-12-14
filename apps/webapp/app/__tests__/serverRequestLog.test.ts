import morgan from 'morgan';
import { describe, expect, it } from 'vitest';
import { isQueryFreePath, logUrl, REQUEST_LOG_FORMAT } from '../../server/requestLog.ts';

/** The line the production server's request log prints for this request. */
function logLine(method: string, url: string, status = 200): string {
  const format = morgan.compile(REQUEST_LOG_FORMAT);
  const req = { method, url, originalUrl: url, headers: {} };
  const res = { headersSent: true, statusCode: status, getHeader: () => undefined };
  return String(format(morgan as never, req as never, res as never));
}

const SECRETS = ['login_hint', 'lti_message_hint', 'ticket=', 'secret'];

const LTI_URLS = [
  '/lti/login?iss=https%3A%2F%2Flms.example&login_hint=secret&lti_message_hint=secret',
  '/lti/launch?ticket=secret',
  '/lti?login_hint=secret',
  '/lti/?login_hint=secret',
  '/api/auth/lti/callback?ticket=secret',
  '/api/auth/lti?ticket=secret',
  '/LTI/login?login_hint=secret',
  '/Api/Auth/LTI/callback?ticket=secret',
  '//lti/login?login_hint=secret',
  '///lti//login?login_hint=secret',
  '/%6Cti/login?login_hint=secret',
  '/%6C%54%49/login?login_hint=secret',
  '/lti%2Flogin?login_hint=secret',
  '/lti%252Flogin?login_hint=secret',
  '/%2Flti/login?login_hint=secret',
  '/api%2Fauth%2Flti%2Fcallback?ticket=secret',
  '/\\lti/login?login_hint=secret',
  '/x/../lti/login?login_hint=secret',
  '/x/%2e%2e/lti/login?login_hint=secret',
  '/lti/login.data?login_hint=secret',
  '/l%09ti/login?login_hint=secret',
  'http://evil.example/lti/login?login_hint=secret',
  '/lti/login#login_hint=secret',
  '/lti/login%3Flogin_hint=secret',
  '/lti/login%253Flogin_hint=secret',
  '/lti/login%25%33%46login_hint=secret',
  '/lti/login%23ticket=secret',
  '/lti/login%0Aticket=secret',
];

describe('request log: LTI paths', () => {
  it.each(LTI_URLS)('drops the query of %s', url => {
    expect(isQueryFreePath(url.split(/[?#]/)[0])).toBe(true);
    const logged = logUrl(url);
    expect(logged).not.toContain('?');
    for (const secret of SECRETS) expect(logged).not.toContain(secret);
  });

  it.each(LTI_URLS)('prints no hint or ticket in the log line for %s', url => {
    const line = logLine('POST', url, 302);
    for (const secret of SECRETS) expect(line).not.toContain(secret);
    expect(line).not.toMatch(/[\r\n\t]/);
  });

  it('logs the path itself', () => {
    expect(logUrl('/lti/login?login_hint=secret&iss=x')).toBe('/lti/login');
    expect(logUrl('/api/auth/lti/callback?ticket=secret')).toBe('/api/auth/lti/callback');
    expect(logUrl('/LTI/Login?login_hint=secret')).toBe('/LTI/Login');
    expect(logUrl('/lti%2Flogin?login_hint=secret')).toBe('/lti/login');
    expect(logUrl('/lti/login%3Flogin_hint=secret')).toBe('/lti/login');
    expect(logUrl('/lti/login%0Aticket=secret')).toBe('/lti/login');
    expect(logUrl('/lti/login.data?login_hint=secret')).toBe('/lti/login.data');
  });

  it('formats the line like morgan tiny, with the query left out', () => {
    expect(logLine('POST', '/lti/login?login_hint=secret&iss=x', 302)).toBe(
      'POST /lti/login 302 - - - ms'
    );
  });
});

describe('request log: other paths', () => {
  it.each([
    '/dashboard?tab=2',
    '/api/auth/callback/github?state=x',
    '/student/cs52/assignments?assignment=1',
    '/multiple?x=1',
    '/lti-guide?x=1',
    '/ltix/login?x=1',
    '/alti/login?x=1',
  ])('keeps the URL as sent: %s', url => {
    expect(logUrl(url)).toBe(url);
  });

  it('formats the line like morgan tiny', () => {
    expect(logLine('GET', '/dashboard?tab=2')).toBe('GET /dashboard?tab=2 200 - - - ms');
  });

  it('cuts a path that cannot be decoded at its first escape, query and all', () => {
    expect(logUrl('/lti%ZZ/login?login_hint=secret')).toBe('/lti');
    expect(logUrl('/report%E0%A4%A?x=1')).toBe('/report');
    expect(isQueryFreePath('/x%ZZ')).toBe(true);
  });
});
