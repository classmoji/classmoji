/**
 * `pageShareUrlFor`: the address staff copy for a page (the editor's "Copy
 * link", the MCP's `share_url`). On a serving site, a public page's slug
 * address and any other page's id address (the site's own rule); with no
 * serving site, the pages app's canonical address; null for a draft.
 *
 * The site and subscription reads are faked; the origin rules run for real.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const getSiteForClassroom = vi.fn();
const getProStateForClassroomId = vi.fn();

vi.mock('../site.service.ts', () => ({
  getSiteForClassroom: (...a: unknown[]) => getSiteForClassroom(...a),
}));
vi.mock('../subscription.service.ts', () => ({
  getProStateForClassroomId: (...a: unknown[]) => getProStateForClassroomId(...a),
}));

const { pageShareUrlFor } = await import('../siteLinks.ts');

const CLASSROOM = { id: 'class-1', status: 'ACTIVE', is_archived: false };
const SITE = {
  subdomain: 'cs52',
  classroom_id: 'class-1',
  is_enabled: true,
  custom_domain: null,
  custom_domain_verified_at: null,
};
const page = (
  over: Partial<{ id: string; slug: string | null; is_draft: boolean; is_public: boolean }> = {}
) => ({
  id: 'page-1',
  slug: 'week-1',
  is_draft: false,
  is_public: true,
  ...over,
});

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv('PAGES_URL', 'https://pages.example.test');
  vi.stubEnv('SITE_BASE_DOMAIN', 'classmoji.test');
  getSiteForClassroom.mockResolvedValue(SITE);
  getProStateForClassroomId.mockResolvedValue({ isPro: true });
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('pageShareUrlFor', () => {
  it("names a public page's slug address on a serving site", async () => {
    const build = await pageShareUrlFor(CLASSROOM, 'cs52-26f');
    expect(build(page())).toBe('https://cs52.classmoji.test/week-1');
    expect(getSiteForClassroom).toHaveBeenCalledWith('class-1');
  });

  it('names a members-only page by its id on the site, never its slug', async () => {
    const build = await pageShareUrlFor(CLASSROOM, 'cs52-26f');
    expect(build(page({ is_public: false }))).toBe('https://cs52.classmoji.test/page-1');
  });

  it('names a verified custom domain on Pro, as forms do', async () => {
    getSiteForClassroom.mockResolvedValue({
      ...SITE,
      custom_domain: 'cs52.school.test',
      custom_domain_verified_at: new Date(),
    });
    const build = await pageShareUrlFor(CLASSROOM, 'cs52-26f');
    expect(build(page())).toBe('https://cs52.school.test/week-1');
  });

  it('uses the id address on the site for a page with no slug', async () => {
    const build = await pageShareUrlFor(CLASSROOM, 'cs52-26f');
    expect(build(page({ slug: null }))).toBe('https://cs52.classmoji.test/page-1');
  });

  it('uses the id address for a slug the site answers with one of its own routes', async () => {
    const build = await pageShareUrlFor(CLASSROOM, 'cs52-26f');
    expect(build(page({ slug: 'Schedule' }))).toBe('https://cs52.classmoji.test/page-1');
    // Answered by the pages server before the site routes: the probe and the build.
    expect(build(page({ slug: 'health' }))).toBe('https://cs52.classmoji.test/page-1');
    expect(build(page({ slug: 'assets' }))).toBe('https://cs52.classmoji.test/page-1');
  });

  it('uses the id address for an id-shaped slug, which the site would read as a page id', async () => {
    const build = await pageShareUrlFor(CLASSROOM, 'cs52-26f');
    const uuid = '0b6f3c2a-5d1e-4f7a-9c2b-8e4d1a7f3b90';
    expect(build(page({ slug: uuid }))).toBe('https://cs52.classmoji.test/page-1');
    expect(build(page({ slug: uuid.toUpperCase() }))).toBe('https://cs52.classmoji.test/page-1');
    // Only the exact shape.
    expect(build(page({ slug: `${uuid}-2` }))).toBe(`https://cs52.classmoji.test/${uuid}-2`);
  });

  it('falls back to the pages app when the classroom has no site', async () => {
    getSiteForClassroom.mockResolvedValue(null);
    const build = await pageShareUrlFor(CLASSROOM, 'cs52-26f');
    expect(build(page())).toBe('https://pages.example.test/cs52-26f/page-1');
    expect(build(page({ is_public: false }))).toBe('https://pages.example.test/cs52-26f/page-1');
  });

  it('falls back when the site is turned off', async () => {
    getSiteForClassroom.mockResolvedValue({ ...SITE, is_enabled: false });
    const build = await pageShareUrlFor(CLASSROOM, 'cs52-26f');
    expect(build(page())).toBe('https://pages.example.test/cs52-26f/page-1');
  });

  it.each([
    ['archived', { ...CLASSROOM, is_archived: true }],
    ['unpublished', { ...CLASSROOM, status: 'UNPUBLISHED' }],
  ])('falls back for an %s classroom, without reading its site', async (_label, classroom) => {
    const build = await pageShareUrlFor(classroom, 'cs52-26f');
    expect(build(page())).toBe('https://pages.example.test/cs52-26f/page-1');
    expect(getSiteForClassroom).not.toHaveBeenCalled();
  });

  it('is null for a draft, with or without a site', async () => {
    const withSite = await pageShareUrlFor(CLASSROOM, 'cs52-26f');
    expect(withSite(page({ is_draft: true }))).toBeNull();
    getSiteForClassroom.mockResolvedValue(null);
    const withoutSite = await pageShareUrlFor(CLASSROOM, 'cs52-26f');
    expect(withoutSite(page({ is_draft: true, slug: null }))).toBeNull();
  });

  it('links a slug the site does not look up at the id, and drops a trailing slash off PAGES_URL', async () => {
    vi.stubEnv('PAGES_URL', 'https://pages.example.test/');
    const withSite = await pageShareUrlFor(CLASSROOM, 'cs52-26f');
    expect(withSite(page({ slug: 'a b' }))).toBe('https://cs52.classmoji.test/page-1');
    getSiteForClassroom.mockResolvedValue(null);
    const withoutSite = await pageShareUrlFor(CLASSROOM, 'cs52-26f');
    expect(withoutSite(page())).toBe('https://pages.example.test/cs52-26f/page-1');
  });

  it('reads the site once for the classroom, however many pages are mapped', async () => {
    const build = await pageShareUrlFor(CLASSROOM, 'cs52-26f');
    build(page({ id: 'a' }));
    build(page({ id: 'b' }));
    expect(getSiteForClassroom).toHaveBeenCalledTimes(1);
  });
});
