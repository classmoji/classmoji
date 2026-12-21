/**
 * Every LTI route (`routes/lti.*`) is classified here: what binds it to the
 * browser that started it, and whether it refuses framing. A new LTI route
 * fails until it is added, so none ships unclassified.
 *
 * - A screen (a route with a component) and the report refuse framing: they
 *   name no `frame-ancestors`, `X-Frame-Options` or `allowFrameAncestors` of
 *   their own, so the root middleware answers them `frame-ancestors 'none'`
 *   with `X-Frame-Options: DENY` (frameAncestors.handler.test.ts).
 * - A state screen reads its state only with the browser's own binding: the
 *   link cookie (`linkScreen`) or the launch ticket cookie (`ticketBinding`).
 * - View as is refused before any of them runs (better-auth's `lti-confined`
 *   and the LTI endpoints' own checks, packages/auth); the session readers
 *   among them are also sorted in confinedSessionReaders.manifest.test.ts.
 */

import { readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

import { stripComments } from './support/webActions.ts';

const ROUTES = resolve(dirname(fileURLToPath(import.meta.url)), '../routes');

type Binding = 'link cookie' | 'ticket cookie' | 'session' | 'none';

/** Each LTI route: how it is bound to the browser, and why. */
const LTI_ROUTES: Record<string, { binding: Binding; why: string }> = {
  'lti.bind/route.tsx': { binding: 'ticket cookie', why: 'the owner’s bind state' },
  'lti.continue-as/route.tsx': { binding: 'ticket cookie', why: '"Continue as …?" state' },
  'lti.join/route.tsx': { binding: 'ticket cookie', why: 'the Join state' },
  'lti.link/route.tsx': { binding: 'link cookie', why: 'the link state and its link session' },
  'lti.notice/route.tsx': { binding: 'none', why: 'fixed text by reason; reads nothing' },
  'lti.report/route.ts': { binding: 'session', why: 'the launch session’s own pairing' },
  'lti.launch/route.ts': { binding: 'none', why: 'the LMS’s form post; sets the ticket cookie' },
  'lti.login/route.ts': { binding: 'none', why: 'OIDC initiation; sets the state cookie' },
  'lti.jwks[.]json/route.ts': { binding: 'none', why: 'public keys' },
  'lti.resume/route.ts': {
    binding: 'none',
    why: 'a framed launch’s new tab: a single-use handoff from a same-origin post; sets the ticket cookie',
  },
  'lti.confirm/route.ts': {
    binding: 'none',
    why: 'the answer to an unconfirmed launch’s "Continue as …?": its confirm state from a same-origin post, read with the ticket cookie the launch set',
  },
  'lti.frame-check/route.ts': {
    binding: 'none',
    why: 'a framed launch step’s next request: a single-use check from a same-origin post, read against the cookie the step set',
  },
  'lti.embed/route.ts': {
    binding: 'session',
    why: 'a Coursera plugin item’s frame: its course link’s launch session (and the frame’s copy of it), else one card',
  },
  'lti.deep-link/route.tsx': {
    binding: 'ticket cookie',
    why: 'the deep linking picker’s state; the class’s OWNER or TEACHER, full session',
  },
  'lti.deep-link-response/route.ts': {
    binding: 'ticket cookie',
    why: 'the picker’s picks: its state, a same-origin post, the picker’s gate again',
  },
  'lti.deep-link-finish/route.ts': {
    binding: 'ticket cookie',
    why: 'the LMS frame’s "Finish": the frame’s own state, a same-origin post',
  },
};

const BINDING_CALL: Record<Exclude<Binding, 'none'>, RegExp> = {
  'link cookie': /(?<![\w$.])linkScreen\s*\(/,
  'ticket cookie': /(?<![\w$.])ticketBinding\s*\(/,
  session: /(?<![\w$.])(?:getAuthSession|embedSession)\s*\(/,
};

const ltiRoutes = readdirSync(ROUTES)
  .filter(entry => entry.startsWith('lti.') && statSync(join(ROUTES, entry)).isDirectory())
  .flatMap(dir =>
    readdirSync(join(ROUTES, dir))
      .filter(file => /^route\.tsx?$/.test(file))
      .map(file => `${dir}/${file}`)
  );

const source = (file: string) => stripComments(readFileSync(join(ROUTES, file), 'utf8'));

describe('LTI routes', () => {
  it('finds them, so this file cannot pass by finding nothing', () => {
    expect(ltiRoutes.length).toBeGreaterThanOrEqual(9);
  });

  it('classifies every LTI route, and lists none that is gone', () => {
    expect(ltiRoutes.filter(file => !(file in LTI_ROUTES))).toEqual([]);
    expect(Object.keys(LTI_ROUTES).filter(file => !ltiRoutes.includes(file))).toEqual([]);
  });

  it('binds each one the way it says', () => {
    const wrong = Object.entries(LTI_ROUTES).flatMap(([file, { binding }]) =>
      binding === 'none' || BINDING_CALL[binding].test(source(file))
        ? []
        : [`${file}: listed as bound by the ${binding} but never reads it`]
    );
    expect(wrong).toEqual([]);
  });

  it('refuses framing on every screen and on the report', () => {
    const wrong = ltiRoutes.flatMap(file => {
      const text = source(file);
      const screen = /export\s+default\b/.test(text) || file === 'lti.report/route.ts';
      if (!screen) return [];
      const ownFraming = /frame-ancestors|X-Frame-Options|allowFrameAncestors/i.test(text);
      return ownFraming ? [`${file}: names its own framing`] : [];
    });
    expect(wrong).toEqual([]);
  });

  it("frames the report's pages only by its own launch session's platform, and only inside a frame", () => {
    const text = source('lti.report/route.ts');
    const framings = text.match(/frameSources[^,;)]*/g) ?? [];
    expect(framings.length).toBeGreaterThan(0);
    for (const framing of framings) {
      expect(framing).toMatch(
        /frameSources(:| =)? ?(isFramedRequest\(request\.headers\) \? confined\.frameOrigins : (null|\[\])|\b)/
      );
    }
    expect(text).not.toMatch(/frameSources: (?!isFramedRequest)[^\s]/);
  });
});
