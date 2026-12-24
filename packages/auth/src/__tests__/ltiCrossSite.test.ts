/**
 * Where a confined launch session counts (`crossSiteRefusesConfined`): its
 * cookies are `SameSite=None`, so a request another site starts counts with
 * it only as a GET or HEAD navigation (a page or a frame); a same-site
 * request always does.
 */
import { describe, expect, it } from 'vitest';
import { crossSiteRefusesConfined } from '../lti/crossSite.ts';

const ENV = {
  WEBAPP_URL: 'https://app.classmoji.example',
  PAGES_URL: 'https://pages.classmoji.example',
  SLIDES_URL: 'https://slides.classmoji.example',
};

const request = (method: string, headers: Record<string, string>) => ({
  method,
  url: 'https://app.classmoji.example/api/something',
  headers: new Headers(headers),
});

describe('crossSiteRefusesConfined', () => {
  it('counts a cross-site navigation into a page or a frame', () => {
    for (const method of ['GET', 'HEAD']) {
      expect(
        crossSiteRefusesConfined(
          request(method, { 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'navigate' }),
          ENV
        )
      ).toBe(false);
    }
  });

  it('refuses any other cross-site request: a form post, a fetch, an image', () => {
    const cases: [string, Record<string, string>][] = [
      ['POST', { 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'navigate' }],
      ['POST', { 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'cors' }],
      ['GET', { 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'no-cors' }],
      ['GET', { 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'cors' }],
      ['DELETE', { 'sec-fetch-site': 'cross-site' }],
    ];
    for (const [method, headers] of cases) {
      expect(crossSiteRefusesConfined(request(method, headers), ENV), method).toBe(true);
    }
  });

  it('counts a same-origin or same-site request of any kind (the pages and slides hosts)', () => {
    for (const site of ['same-origin', 'same-site', 'none']) {
      expect(
        crossSiteRefusesConfined(
          request('POST', { 'sec-fetch-site': site, 'sec-fetch-mode': 'cors' }),
          ENV
        )
      ).toBe(false);
    }
  });

  it("without Sec-Fetch-Site, refuses a write naming another site's Origin", () => {
    expect(crossSiteRefusesConfined(request('POST', { origin: 'https://evil.example' }), ENV)).toBe(
      true
    );
    expect(crossSiteRefusesConfined(request('POST', { origin: 'null' }), ENV)).toBe(true);
    expect(crossSiteRefusesConfined(request('POST', { origin: ENV.PAGES_URL }), ENV)).toBe(false);
    expect(crossSiteRefusesConfined(request('POST', {}), ENV)).toBe(false);
    expect(crossSiteRefusesConfined(request('GET', { origin: 'https://evil.example' }), ENV)).toBe(
      false
    );
  });
});
