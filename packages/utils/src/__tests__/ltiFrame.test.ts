import { describe, expect, it } from 'vitest';
import {
  COURSERA_FRAME_ORIGINS,
  confinedFrameSources,
  frameAncestorsDirective,
  hasFrameAncestors,
  platformFrameOrigins,
  platformFrameResizeOrigins,
  withFrameAncestors,
} from '../ltiFrame.ts';

const ENV = {
  WEBAPP_URL: 'https://app.classmoji.example/',
  PAGES_URL: 'https://pages.classmoji.example',
  SLIDES_URL: 'https://slides.classmoji.example/path',
};

describe('platformFrameOrigins', () => {
  it('lists Coursera and its plugin host for a Coursera platform, nothing for the others', () => {
    expect(platformFrameOrigins({ kind: 'coursera' })).toEqual([
      'https://www.coursera.org',
      'https://d10o6em2qtnr4q.cloudfront.net',
    ]);
    expect(platformFrameOrigins({ kind: 'canvas' })).toEqual([]);
    expect(platformFrameOrigins({ kind: 'other' })).toEqual([]);
  });

  it('lists a Canvas install’s own pinned origin, else its tenant host, and nothing else', () => {
    expect(
      platformFrameOrigins(
        { kind: 'canvas' },
        { api_origin: 'https://school.instructure.com/', tenant: 'school.instructure.com' }
      )
    ).toEqual(['https://school.instructure.com']);
    expect(
      platformFrameOrigins(
        { kind: 'canvas' },
        { api_origin: null, tenant: 'School.Instructure.com' }
      )
    ).toEqual(['https://school.instructure.com']);
    // A single-tenant Canvas: its fixed origin.
    expect(
      platformFrameOrigins(
        { kind: 'canvas' },
        { api_origin: 'https://canvas.school.edu', tenant: null }
      )
    ).toEqual(['https://canvas.school.edu']);
    // Never http, a path or a malformed tenant.
    for (const install of [
      { api_origin: 'http://canvas.school.edu', tenant: null },
      { api_origin: null, tenant: 'evil.example/x' },
      { api_origin: null, tenant: "x' 'unsafe-inline" },
      { api_origin: null, tenant: null },
    ]) {
      expect(platformFrameOrigins({ kind: 'canvas' }, install)).toEqual([]);
    }
    // Another kind's install values are never read.
    expect(
      platformFrameOrigins({ kind: 'other' }, { api_origin: 'https://lms.example', tenant: null })
    ).toEqual([]);
  });
});

describe('platformFrameResizeOrigins', () => {
  // MUTATION: list Coursera's origins too → this fails.
  it('names a Canvas install’s frame origins, and nothing for Coursera or any other kind', () => {
    const install = {
      api_origin: 'https://school-a.instructure.com',
      tenant: 'school-a.instructure.com',
    };
    expect(platformFrameResizeOrigins({ kind: 'canvas' }, install)).toEqual([
      'https://school-a.instructure.com',
    ]);
    expect(platformFrameResizeOrigins({ kind: 'canvas' }, null)).toEqual([]);
    expect(platformFrameResizeOrigins({ kind: 'coursera' }, install)).toEqual([]);
    expect(platformFrameResizeOrigins({ kind: 'other' }, install)).toEqual([]);
  });
});

describe('confinedFrameSources', () => {
  it('names this deployment’s own hosts, then the platform’s origins, once each', () => {
    expect(
      confinedFrameSources([...COURSERA_FRAME_ORIGINS, 'https://www.coursera.org'], ENV)
    ).toEqual([
      "'self'",
      'https://app.classmoji.example',
      'https://pages.classmoji.example',
      'https://slides.classmoji.example',
      'https://www.coursera.org',
      'https://d10o6em2qtnr4q.cloudfront.net',
    ]);
  });

  it('keeps the own hosts when the platform frames from nowhere, and skips an unset or bad URL', () => {
    expect(confinedFrameSources([], { WEBAPP_URL: 'not a url', PAGES_URL: '' })).toEqual([
      "'self'",
    ]);
  });
});

describe('frameAncestorsDirective / hasFrameAncestors', () => {
  it("writes 'none' for no sources", () => {
    expect(frameAncestorsDirective([])).toBe("frame-ancestors 'none'");
    expect(frameAncestorsDirective(["'self'", 'https://a.example'])).toBe(
      "frame-ancestors 'self' https://a.example"
    );
  });

  it('finds the directive anywhere in a policy, and only as a directive', () => {
    expect(hasFrameAncestors("default-src 'self'; frame-ancestors 'none'")).toBe(true);
    expect(hasFrameAncestors("frame-ancestors 'self'")).toBe(true);
    expect(hasFrameAncestors("default-src 'self'; frame-src https://frame-ancestors.example")).toBe(
      false
    );
    expect(hasFrameAncestors(null)).toBe(false);
  });
});

describe('withFrameAncestors', () => {
  it("gives a response with no policy 'none' and X-Frame-Options DENY", () => {
    const res = withFrameAncestors(new Response('x'), []);
    expect(res.headers.get('Content-Security-Policy')).toBe("frame-ancestors 'none'");
    expect(res.headers.get('X-Frame-Options')).toBe('DENY');
  });

  it('lists the sources, without X-Frame-Options, and appends to an existing policy', () => {
    const res = withFrameAncestors(
      new Response('x', { headers: { 'Content-Security-Policy': "default-src 'self'" } }),
      ["'self'", 'https://www.coursera.org']
    );
    expect(res.headers.get('Content-Security-Policy')).toBe(
      "default-src 'self'; frame-ancestors 'self' https://www.coursera.org"
    );
    expect(res.headers.has('X-Frame-Options')).toBe(false);
  });

  it('leaves a response whose route named its own frame-ancestors as it is', () => {
    const own = new Response('x', {
      headers: { 'Content-Security-Policy': 'frame-ancestors https://pages.example' },
    });
    const res = withFrameAncestors(own, []);
    expect(res.headers.get('Content-Security-Policy')).toBe(
      'frame-ancestors https://pages.example'
    );
    expect(res.headers.has('X-Frame-Options')).toBe(false);
  });

  it('copies an immutable response (a redirect) before setting the headers', () => {
    const res = withFrameAncestors(Response.redirect('https://app.example/x', 302), []);
    expect(res.status).toBe(302);
    expect(res.headers.get('Location')).toBe('https://app.example/x');
    expect(res.headers.get('Content-Security-Policy')).toBe("frame-ancestors 'none'");
  });
});
