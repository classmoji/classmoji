import { vi } from 'vitest';
import type { Env, RateLimitBinding } from '../src/relay.ts';

/** A fake project. Nothing here is a real DSN. */
export const DSN = 'https://abc123public@o4500000000000.ingest.us.sentry.io/4500000000001';
export const INGEST_URL =
  'https://o4500000000000.ingest.us.sentry.io/api/4500000000001/envelope/?sentry_version=7&sentry_key=abc123public';
export const ORIGIN = 'https://errors.example.test';
export const TUNNEL = `${ORIGIN}/e`;

const SENT_AT = '2026-11-28T00:00:00.000Z';
const ITEMS = `${JSON.stringify({ type: 'event' })}\n${JSON.stringify({ message: 'boom' })}`;

export function envelope(dsn: unknown = DSN): string {
  return `${JSON.stringify({ dsn, sent_at: SENT_AT })}\n${ITEMS}`;
}

/** An envelope as the SDK writes it when NOT tunnelling: no `dsn` in the header. */
export function envelopeWithoutDsn(): string {
  return `${JSON.stringify({ sent_at: SENT_AT })}\n${ITEMS}`;
}

export function fakeEnv(overrides: Partial<Env> = {}): Env {
  return { SENTRY_DSN: DSN, CF_VERSION_METADATA: { id: 'version-1' }, ...overrides };
}

export function limiter(success: boolean): RateLimitBinding & { keys: string[] } {
  const keys: string[] = [];
  return {
    keys,
    async limit({ key }) {
      keys.push(key);
      return { success };
    },
  };
}

export type Captured = { url: string; init: RequestInit; body: Uint8Array };

/** Replace `fetch` with an upstream that records what it was sent. */
export function stubUpstream(
  respond: () => Response | Promise<Response> = () =>
    new Response('{"id":"x"}', { status: 200, headers: { 'Content-Type': 'application/json' } })
): Captured[] {
  const calls: Captured[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => {
      const body = init.body instanceof Uint8Array ? init.body : new Uint8Array(0);
      calls.push({ url: String(input), init, body });
      return respond();
    })
  );
  return calls;
}

/** A POST to the tunnel as a browser would send it, with the visitor's headers. */
export function browserPost(body: BodyInit | null, headers: Record<string, string> = {}): Request {
  return new Request(TUNNEL, {
    method: 'POST',
    body,
    headers: {
      'Content-Type': 'text/plain;charset=UTF-8',
      'cf-connecting-ip': '203.0.113.7',
      'X-Forwarded-For': '203.0.113.7',
      'X-Real-IP': '203.0.113.7',
      Cookie: 'session=secret',
      Referer: 'https://app.example.test/student/cs52/assignments',
      Origin: 'https://app.example.test',
      'User-Agent': 'Mozilla/5.0 (Macintosh) Test/1.0',
      ...headers,
    },
  });
}
