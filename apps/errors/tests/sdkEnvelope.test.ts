/**
 * Envelopes made by the installed Sentry SDK, not by hand: a client with
 * `tunnel` set and a transport that hands each envelope to the Worker. The
 * envelope header (with the DSN the SDK adds only when tunnelling) is built by
 * `@sentry/core` for every client, the browser's included, so this proves the
 * parser accepts what the SDK really sends, for an error and for a span batch.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTransport, setCurrentClient, startSpan } from '@sentry/core';
import { ServerRuntimeClient } from '@sentry/core/server';
import worker from '../src/index.ts';
import { DSN, INGEST_URL, TUNNEL, fakeEnv, stubUpstream } from './helpers.ts';

type Sent = { url: string; body: string; status: number };

function sdkClient(sent: Sent[], dsn = DSN) {
  const transport = createTransport({ recordDroppedEvent: () => {} }, async request => {
    const body =
      typeof request.body === 'string' ? request.body : new TextDecoder().decode(request.body);
    // What the browser's fetch transport does: POST the envelope to the tunnel URL.
    const response = await worker.fetch(
      new Request(TUNNEL, {
        method: 'POST',
        body,
        headers: { 'Content-Type': 'text/plain;charset=UTF-8' },
      }),
      fakeEnv()
    );
    sent.push({ url: TUNNEL, body, status: response.status });
    return {
      statusCode: response.status,
      headers: {
        'x-sentry-rate-limits': response.headers.get('X-Sentry-Rate-Limits'),
        'retry-after': response.headers.get('Retry-After'),
      },
    };
  });
  const client = new ServerRuntimeClient({
    dsn,
    tunnel: TUNNEL,
    tracesSampleRate: 1,
    integrations: [],
    stackParser: () => [],
    transport: () => transport,
  });
  setCurrentClient(client);
  client.init();
  return client;
}

const headerOf = (body: string) => JSON.parse(body.slice(0, body.indexOf('\n')));
const itemTypes = (body: string) =>
  body
    .split('\n')
    .slice(1)
    .map(line => {
      try {
        return JSON.parse(line).type;
      } catch {
        return undefined;
      }
    })
    .filter(Boolean);

beforeEach(() => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('envelopes from the real SDK', () => {
  it('forwards an error event, byte for byte, to our ingest', async () => {
    const upstream = stubUpstream();
    const sent: Sent[] = [];
    const client = sdkClient(sent);
    client.captureException(new Error('tunnelled boom'));
    await client.flush(2000);

    const events = sent.filter(s => itemTypes(s.body).includes('event'));
    expect(events).toHaveLength(1);
    expect(headerOf(events[0].body).dsn).toBe(DSN);
    expect(events[0].status).toBe(200);
    const forwarded = upstream.find(c => new TextDecoder().decode(c.body) === events[0].body);
    expect(forwarded?.url).toBe(INGEST_URL);
  });

  it('forwards a streamed span batch', async () => {
    const upstream = stubUpstream();
    const sent: Sent[] = [];
    const client = sdkClient(sent);
    startSpan({ name: 'pageload /student/:class', op: 'pageload' }, () => {
      startSpan({ name: 'GET /assets/app.js', op: 'resource.script' }, () => {});
    });
    await client.flush(2000);

    const spans = sent.filter(s => itemTypes(s.body).includes('span'));
    expect(spans.length).toBeGreaterThan(0);
    for (const batch of spans) {
      expect(headerOf(batch.body).dsn).toBe(DSN);
      expect(batch.status).toBe(200);
    }
    expect(upstream.length).toBe(sent.length);
  });

  it('refuses what the SDK sends for another project', async () => {
    const upstream = stubUpstream();
    const sent: Sent[] = [];
    const client = sdkClient(sent, DSN.replace(/\d+$/, '999'));
    client.captureException(new Error('elsewhere'));
    await client.flush(2000);
    expect(sent.length).toBeGreaterThan(0);
    expect(sent.every(s => s.status === 403)).toBe(true);
    expect(upstream).toHaveLength(0);
  });
});
