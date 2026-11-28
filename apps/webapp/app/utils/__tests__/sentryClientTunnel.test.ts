// @vitest-environment jsdom
/**
 * The browser client (utils/sentry.client.ts) with a tunnel configured,
 * through the real `@sentry/react-router` SDK: every envelope is posted to the
 * tunnel URL, carries our DSN in its header (that is what the relay checks),
 * and nothing is sent to a Sentry ingest host. The SDK's fetch transport is
 * caught at `globalThis.fetch`; nothing reaches the network.
 */
import { afterAll, beforeAll, expect, it, vi } from 'vitest';

// The browser build of the SDK, as the client bundle gets it (vitest resolves
// the package's `node` condition otherwise).
vi.mock('@sentry/react-router', async () => {
  const { createRequire } = await import('node:module');
  const { dirname, join } = await import('node:path');
  const { pathToFileURL } = await import('node:url');
  const pkg = createRequire(import.meta.url).resolve('@sentry/react-router/package.json');
  return import(pathToFileURL(join(dirname(pkg), 'build/esm/index.client.js')).href);
});

const DSN = 'https://public@o0.ingest.sentry.io/0';
const TUNNEL = 'https://errors.classmoji.test/e';
const posts: Array<{ url: string; body: string }> = [];
const realFetch = globalThis.fetch;

beforeAll(() => {
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const body = init?.body;
    posts.push({
      url: String(input),
      body: typeof body === 'string' ? body : new TextDecoder().decode(body as Uint8Array),
    });
    return new Response('{}');
  }) as typeof fetch;
  const config = document.createElement('script');
  config.id = 'sentry-config';
  config.type = 'application/json';
  config.textContent = JSON.stringify({ dsn: DSN, environment: 'staging', tunnel: TUNNEL });
  document.body.appendChild(config);
});
afterAll(() => {
  globalThis.fetch = realFetch;
});

it('posts every envelope to the tunnel, naming our DSN, and none to Sentry', async () => {
  vi.spyOn(Math, 'random').mockReturnValue(0);
  const client = await import('../sentry.client');
  const Sentry = (await import('@sentry/react-router')) as typeof import('@sentry/react-router') & {
    startSpan: (options: object, callback: () => void) => void;
    flush: (timeout: number) => Promise<boolean>;
  };
  expect(client.initSentry('webapp')).not.toBeNull();

  Sentry.startSpan({ name: 'GET /api/thing', forceTransaction: true }, () => {});
  Sentry.captureException(new Error('tunnelled'));
  await Sentry.flush(2000);

  expect(posts.length).toBeGreaterThan(0);
  expect(posts.every(post => post.url === TUNNEL)).toBe(true);
  expect(posts.some(post => /sentry\.io/.test(post.url))).toBe(false);
  const types = new Set<string>();
  for (const post of posts) {
    const lines = post.body.split('\n');
    expect(JSON.parse(lines[0]).dsn).toBe(DSN);
    for (let i = 1; i + 1 < lines.length; i += 2) types.add(JSON.parse(lines[i]).type);
  }
  expect(types.has('event')).toBe(true);
  expect([...types].some(type => type === 'span' || type === 'transaction')).toBe(true);
});
