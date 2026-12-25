import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';

import { test, expect } from '@playwright/test';
import type { NextFunction, Request, Response } from 'express';

import { hasControlCharacter, refuseControlCharacters } from '../../server/controlCharacters.ts';

/**
 * The server's refusal of an address with a control character in it
 * (server/controlCharacters.ts), and where the server mounts it.
 */

const REFUSED = [
  '/%00',
  '/week-1%00',
  '/%00/forms/x',
  '/cs52/pages/%00',
  '/week%0A1',
  '/week%0a1',
  '/%0D%0ASet-Cookie:x',
  '/%09',
  '/%1F',
  '/%1f',
  '/%7F',
  '/%C2%80',
  '/%c2%9f',
  '/week-1.data?_routes=%00',
  '/week-1?q=%00',
  '/week-1?q=a%0Ab',
  '/week-1?a=1&%00=2',
  // Malformed encoding beside it does not hide it.
  '/%E0%A4%A%00',
  '/%ZZ?q=%00',
  '/%00%FF',
];

const PASSED = [
  '/',
  '/week-1',
  '/0b6f3c2a-5d1e-4f7a-9c2b-8e4d1a7f3b90',
  '/a%20b%2Fc%3Fd',
  // The text `%00`, encoded: no control character.
  '/%2500',
  '/week-1?q=%2500',
  // Malformed encoding: left to the router, as before.
  '/%E0%A4%A',
  '/%ZZ',
  '/%',
  '/%0',
  '/%C2',
  '/week-1?q=%E0%A4%A',
  // Ordinary text in any language: accents, Greek, Russian, Arabic, Hindi,
  // Japanese, Korean, an emoji, a no-break space, curly quotes.
  ...[
    'café crème',
    'Ελληνικά',
    'Русский',
    'العربية',
    'हिन्दी',
    '日本語',
    '한국어',
    '🎉',
    'a\u00a0b',
    '“ok”',
  ].flatMap(text => [`/week-1?q=${encodeURIComponent(text)}`, `/${encodeURIComponent(text)}`]),
  '/week-1?q=caf%C3%A9+au+lait&embed=true',
];

test('finds a control character anywhere in the address, however it is written', () => {
  for (const url of REFUSED) expect(hasControlCharacter(url), url).toBe(true);
});

test('passes everything else, malformed encoding and every language included', () => {
  for (const url of PASSED) expect(hasControlCharacter(url), url).toBe(false);
});

test('agrees with what each character decodes to, for every character below U+0300', () => {
  for (let code = 0; code < 0x300; code++) {
    const char = String.fromCharCode(code);
    expect(hasControlCharacter(`/x?q=${encodeURIComponent(char)}`), `U+${code.toString(16)}`).toBe(
      /\p{Cc}/u.test(char)
    );
  }
});

test('answers 400 itself, uncached and unindexed, and passes nothing on', () => {
  const run = (url: string) => {
    const sent = { status: 0, body: '', headers: {} as Record<string, string>, nexted: false };
    const res = {
      status: (status: number) => ((sent.status = status), res),
      setHeader: (name: string, value: string) => ((sent.headers[name] = value), res),
      send: (body: string) => ((sent.body = body), res),
    };
    refuseControlCharacters(
      { url } as Request,
      res as unknown as Response,
      (() => {
        sent.nexted = true;
      }) as NextFunction
    );
    return sent;
  };
  expect(run('/week-1%00')).toEqual({
    status: 400,
    body: 'Bad request\n',
    headers: {
      'Cache-Control': 'no-store',
      'X-Robots-Tag': 'noindex',
      'Content-Type': 'text/plain; charset=utf-8',
    },
    nexted: false,
  });
  expect(run('/week-1?q=caf%C3%A9')).toEqual({ status: 0, body: '', headers: {}, nexted: true });
});

// server.ts starts a server when it is imported, so its order is read.
test('the server mounts it once, before both the development and the production branch', () => {
  const source = readFileSync(fileURLToPath(new URL('../../server.ts', import.meta.url)), 'utf8');
  const mounts = [...source.matchAll(/app\.use\(refuseControlCharacters\)/g)];
  expect(mounts).toHaveLength(1);
  const mount = mounts[0].index;
  for (const later of [
    "app.get('/.well-known",
    'if (isDev) {',
    'app.use(viteDevServer.middlewares)',
    'express.static(',
    'app.use(rewriteSiteRequests)',
  ]) {
    expect(source.indexOf(later), later).toBeGreaterThan(mount);
  }
});
