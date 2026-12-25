import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, it, expect } from 'vitest';
import {
  ID_SHAPED_SLUG_REGEX,
  SUBDOMAIN_REGEX,
  RESERVED_PAGE_SLUGS,
  RESERVED_SUBDOMAINS,
  isIdShapedSlug,
  isReservedPageSlug,
  isReservedSubdomain,
  isUsableSitePageSlug,
  isValidSubdomain,
  normalizeSubdomain,
  sitePageSegment,
} from '../subdomains.ts';

describe('normalizeSubdomain', () => {
  it('trims and lowercases, and nothing else', () => {
    expect(normalizeSubdomain('  CS52  ')).toBe('cs52');
    expect(normalizeSubdomain('CS 52')).toBe('cs 52'); // still invalid — not repaired
    expect(normalizeSubdomain(null)).toBe('');
    expect(normalizeSubdomain(undefined)).toBe('');
  });
});

describe('isValidSubdomain', () => {
  it.each(['a', 'cs52', 'cs-52', 'a1b2c3', 'x'.repeat(63)])('accepts %s', label => {
    expect(isValidSubdomain(label)).toBe(true);
  });

  it.each([
    ['', 'empty'],
    ['-cs52', 'leading hyphen'],
    ['cs52-', 'trailing hyphen'],
    ['CS52', 'uppercase — the unique index is byte-comparing'],
    ['cs_52', 'underscore'],
    ['cs 52', 'space'],
    ['cs.52', 'dot — this is ONE label, not a hostname'],
    ['x'.repeat(64), '64 characters'],
  ])('rejects %s (%s)', label => {
    expect(isValidSubdomain(label)).toBe(false);
  });

  it('does not normalize for you', () => {
    expect(isValidSubdomain('  cs52  ')).toBe(false);
  });
});

describe('reserved registries', () => {
  it('refuses the platform hosts', () => {
    expect(isReservedSubdomain('app')).toBe(true);
    expect(isReservedSubdomain('classmoji')).toBe(true);
    expect(isReservedSubdomain('cs52')).toBe(false);
  });

  it('refuses the webhook and live-collaboration hosts', () => {
    expect(isReservedSubdomain('hooks')).toBe(true);
    expect(isReservedSubdomain('collab')).toBe(true);
  });

  it('refuses the Sentry relay host (errors.classmoji.io, errors.staging.classmoji.io)', () => {
    expect(isReservedSubdomain('errors')).toBe(true);
  });

  it('refuses the content delivery hosts and the staging Gitlab host', () => {
    expect(isReservedSubdomain('content')).toBe(true);
    expect(isReservedSubdomain('content-staging')).toBe(true);
    expect(isReservedSubdomain('gitlab')).toBe(true);
  });

  it('refuses the platform-owned first path segments', () => {
    expect(isReservedPageSlug('schedule')).toBe(true);
    expect(isReservedPageSlug('sign-in')).toBe(true);
    // Answered by the pages server before the site rewrite: the health probe
    // and the client build.
    expect(isReservedPageSlug('health')).toBe(true);
    expect(isReservedPageSlug('assets')).toBe(true);
    expect(isReservedPageSlug('week-1')).toBe(false);
  });

  it('keeps the two registries distinct — a site label is not a page path', () => {
    // `www` may not be claimed as a subdomain but is a perfectly good page slug;
    // conflating the sets would silently rename authored pages.
    expect(RESERVED_SUBDOMAINS.has('www')).toBe(true);
    expect(RESERVED_PAGE_SLUGS.has('www')).toBe(false);
  });

  it('lists only labels that are themselves valid subdomains', () => {
    // A reserved entry that could never be typed is dead weight and hides typos.
    for (const label of RESERVED_SUBDOMAINS) {
      expect(SUBDOMAIN_REGEX.test(label), `${label} is not a valid DNS label`).toBe(true);
    }
  });
});

const PAGE_ID = '0b6f3c2a-5d1e-4f7a-9c2b-8e4d1a7f3b90';

describe('isIdShapedSlug', () => {
  it('is true for a uuid, in any case', () => {
    expect(isIdShapedSlug(PAGE_ID)).toBe(true);
    expect(isIdShapedSlug(PAGE_ID.toUpperCase())).toBe(true);
    expect(isIdShapedSlug('00000000-0000-0000-0000-000000000000')).toBe(true);
  });

  it('is false for anything else, a uuid with a suffix included', () => {
    expect(isIdShapedSlug(`${PAGE_ID}-2`)).toBe(false);
    expect(isIdShapedSlug(`x${PAGE_ID}`)).toBe(false);
    expect(isIdShapedSlug(PAGE_ID.replace(/-/g, ''))).toBe(false);
    expect(isIdShapedSlug(PAGE_ID.replace('0b6f', '0g6f'))).toBe(false);
    expect(isIdShapedSlug('week-1')).toBe(false);
    expect(isIdShapedSlug('')).toBe(false);
    expect(isIdShapedSlug(null)).toBe(false);
    expect(isIdShapedSlug(undefined)).toBe(false);
  });
});

describe('isUsableSitePageSlug', () => {
  it('accepts an ordinary slug, and one that only starts with a uuid', () => {
    expect(isUsableSitePageSlug('week-1')).toBe(true);
    expect(isUsableSitePageSlug(`${PAGE_ID}-2`)).toBe(true);
  });

  it('refuses a slug the site would not look up', () => {
    for (const slug of ['Week-1', 'week_1', 'week 1', 'week.1', 'week-1\0', 'semaine-é']) {
      expect(isUsableSitePageSlug(slug), slug).toBe(false);
    }
  });

  it('refuses no slug, a reserved one in any case, and an id-shaped one', () => {
    expect(isUsableSitePageSlug(null)).toBe(false);
    expect(isUsableSitePageSlug(undefined)).toBe(false);
    expect(isUsableSitePageSlug('')).toBe(false);
    expect(isUsableSitePageSlug('schedule')).toBe(false);
    expect(isUsableSitePageSlug('Schedule')).toBe(false);
    expect(isUsableSitePageSlug('ASSETS')).toBe(false);
    expect(isUsableSitePageSlug(PAGE_ID)).toBe(false);
    expect(isUsableSitePageSlug(PAGE_ID.toUpperCase())).toBe(false);
  });
});

describe('sitePageSegment', () => {
  const page = (slug: string | null) => ({ id: 'p-1', slug });

  it('is the slug when the caller allows it and the slug is usable', () => {
    expect(sitePageSegment(page('week-1'), true)).toBe('week-1');
    expect(sitePageSegment(page(`${PAGE_ID}-2`), true)).toBe(`${PAGE_ID}-2`);
  });

  it('is the id when the caller does not allow the slug', () => {
    expect(sitePageSegment(page('week-1'), false)).toBe('p-1');
  });

  it('is the id for no slug, a reserved slug and an id-shaped slug', () => {
    expect(sitePageSegment(page(null), true)).toBe('p-1');
    expect(sitePageSegment(page(''), true)).toBe('p-1');
    expect(sitePageSegment(page('health'), true)).toBe('p-1');
    expect(sitePageSegment(page('Schedule'), true)).toBe('p-1');
    // A slug the site would not look up (`isSlugOrId`): the id serves the page.
    expect(sitePageSegment(page('Week-1'), true)).toBe('p-1');
    expect(sitePageSegment(page('week_1'), true)).toBe('p-1');
    expect(sitePageSegment(page(PAGE_ID), true)).toBe('p-1');
  });
});

// The two copies of these lists that cannot import each other. A drift here is
// silent in production: a page keeps a slug the router will never reach.
describe('cross-file registry agreement', () => {
  const repoFile = (relative: string) =>
    readFileSync(fileURLToPath(new URL(relative, import.meta.url)), 'utf-8');

  const reservedArrayIn = (migration: string): Set<string> => {
    const sql = repoFile(`../../../database/migrations/${migration}/migration.sql`);
    const declaration = sql.match(/reserved CONSTANT TEXT\[\] := ARRAY\[([^\]]+)\]/);
    if (!declaration) throw new Error(`reserved array not found in ${migration}`);

    return new Set(
      declaration[1]
        .split(',')
        .map(entry => entry.trim().replace(/^'|'$/g, ''))
        .filter(Boolean)
    );
  };

  /**
   * The LATEST reserved-slug eviction migration is the one that has to match
   * exactly (the id-shaped eviction below has no reserved array): it ran
   * against every row in the table, so anything reserved but absent from its
   * array is a slug some page still holds and the router will never reach.
   * Adding an entry to the registry means adding a migration here too.
   */
  it('RESERVED_PAGE_SLUGS matches the migration that evicted pages holding them', () => {
    expect(reservedArrayIn('20261210120000_reserve_health_assets_page_slugs')).toEqual(
      new Set(RESERVED_PAGE_SLUGS)
    );
  });

  /**
   * Earlier migrations are HISTORY — they name the registry as it stood when
   * they ran — so they are only required to be a subset. An entry that vanished
   * from the registry but still appears in one of them would mean a page was
   * evicted from a path that is free again, which nothing else would catch.
   */
  it.each([
    '20260821003300_page_slug_backfill_and_unique',
    '20260902180000_reserve_forms_page_slug',
  ])('the earlier eviction migration %s lists only slugs still reserved today', migration => {
    for (const slug of reservedArrayIn(migration)) {
      expect(RESERVED_PAGE_SLUGS.has(slug), `${slug} was evicted but is no longer reserved`).toBe(
        true
      );
    }
  });

  it('ID_SHAPED_SLUG_REGEX matches the migration that evicted id-shaped slugs', () => {
    const sql = repoFile(
      '../../../database/migrations/20261211120000_evict_id_shaped_page_slugs/migration.sql'
    );
    const pattern = sql.match(/id_shaped CONSTANT TEXT := '([^']+)'/);
    if (!pattern) throw new Error('id_shaped pattern not found in the migration');
    expect(pattern[1]).toBe(ID_SHAPED_SLUG_REGEX.source);
    // Both case-insensitive: `~*` there, `/i` here.
    expect(sql).toMatch(/"slug" ~\* id_shaped/);
    expect(ID_SHAPED_SLUG_REGEX.flags).toBe('i');
    // The CHECK constraint that holds the rule for every writer.
    const check = sql.match(/CHECK \("slug" !~\* '([^']+)'\)/);
    if (!check) throw new Error('id-shaped slug CHECK not found in the migration');
    expect(check[1]).toBe(ID_SHAPED_SLUG_REGEX.source);
  });

  it('SUBDOMAIN_REGEX matches the CHECK constraint that enforces it', () => {
    const sql = repoFile(
      '../../../database/migrations/20260821003200_add_classroom_sites/migration.sql'
    );
    const check = sql.match(/CHECK \("subdomain" ~ '([^']+)'\)/);
    if (!check) throw new Error('subdomain CHECK not found in the migration');
    expect(check[1]).toBe(SUBDOMAIN_REGEX.source);
  });
});
