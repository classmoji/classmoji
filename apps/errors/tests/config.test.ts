/**
 * The deployed settings in wrangler.jsonc that the code and README rely on:
 * the rate limit (and the Retry-After that names its period), and the logs:
 * invocation logs on (who called the relay, kept in our own Workers logs),
 * traces off.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { RATE_LIMIT_RETRY_AFTER } from '../src/relay.ts';

/** JSONC → JSON: drops `//` and block comments outside strings. Enough for this file. */
function parseJsonc(text: string): unknown {
  let out = '';
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '"') {
      const start = i;
      for (i++; i < text.length && text[i] !== '"'; i++) if (text[i] === '\\') i++;
      out += text.slice(start, i + 1);
    } else if (c === '/' && text[i + 1] === '/') {
      while (i < text.length && text[i] !== '\n') i++;
      out += '\n';
    } else if (c === '/' && text[i + 1] === '*') {
      i = text.indexOf('*/', i + 2) + 1;
    } else {
      out += c;
    }
  }
  return JSON.parse(out.replace(/,(\s*[}\]])/g, '$1'));
}

type Env = {
  ratelimits?: { name: string; simple: { limit: number; period: number } }[];
  observability?: {
    enabled?: boolean;
    logs?: { enabled?: boolean; invocation_logs?: boolean };
    traces?: { enabled?: boolean };
  };
};
// A path string: the Workers types' URL is not Node's.
const path = decodeURIComponent(new URL('../wrangler.jsonc', import.meta.url).pathname);
const config = parseJsonc(readFileSync(path, 'utf8')) as Env & { env: Record<string, Env> };

describe('wrangler.jsonc', () => {
  it.each(['dev', 'staging', 'production'])('limits %s to 600 a minute per address', name => {
    const limits = config.env[name].ratelimits ?? [];
    expect(limits.map(limit => [limit.name, limit.simple])).toEqual([
      ['ERRORS_RATE_LIMIT', { limit: 600, period: 60 }],
    ]);
    expect(String(limits[0].simple.period)).toBe(RATE_LIMIT_RETRY_AFTER);
  });

  const levels: [string, Env][] = [['the top level', config], ...Object.entries(config.env)];
  it.each(levels)('keeps console and invocation logs, no traces, in %s', (_, env) => {
    // An env that sets `observability` replaces the top level's whole object.
    const observability = env.observability ?? config.observability;
    expect(observability).toEqual({
      enabled: true,
      logs: { enabled: true, invocation_logs: true },
      traces: { enabled: false },
    });
  });

  it('has exactly the dev, staging and production environments', () => {
    expect(Object.keys(config.env).sort()).toEqual(['dev', 'production', 'staging']);
  });
});
