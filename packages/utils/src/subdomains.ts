/**
 * Public course sites: subdomain shape and the two reserved-name registries
 * (browser-safe — no Prisma, no Node built-ins).
 *
 * A course site lives at `{subdomain}.classmoji.io` and addresses its pages as
 * `{subdomain}.classmoji.io/{page slug}`. Those are two separate namespaces
 * with two separate reserved lists, and conflating them is the mistake this
 * module exists to prevent:
 *
 *   RESERVED_SUBDOMAINS  — labels an instructor may not CLAIM, because we
 *                          already serve (or intend to serve) something there.
 *   RESERVED_PAGE_SLUGS  — first path segments inside a live site that belong
 *                          to the platform, not to authored content.
 */
import { isSlugOrId } from './slugOrId.ts';

/**
 * One RFC 1123 DNS label: alphanumeric at both ends, hyphens allowed inside,
 * 1-63 characters, lowercase only.
 *
 * Byte-identical to the `classroom_sites_subdomain_check` CHECK constraint in
 * packages/database/migrations/20260821003200_add_classroom_sites/migration.sql
 * — edit one and you MUST edit the other. This one produces a friendly error;
 * the CHECK is what makes it true for writes that never reach this code.
 *
 * Uppercase is rejected rather than tolerated: hostnames are case-insensitive
 * but the unique index on `subdomain` is byte-comparing, so `CS52` and `cs52`
 * would be two rows for one site. Normalize first (see normalizeSubdomain).
 */
export const SUBDOMAIN_REGEX = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;

/**
 * Trim and lowercase. Everything else about the label — length, character set,
 * hyphen placement — is a validation question, not a normalization one: silently
 * repairing a typo'd subdomain would hand the instructor an address they did not
 * ask for and cannot predict.
 */
export function normalizeSubdomain(input: string | null | undefined): string {
  return String(input ?? '')
    .trim()
    .toLowerCase();
}

/** Does this string, as given, satisfy SUBDOMAIN_REGEX? Does not normalize. */
export function isValidSubdomain(subdomain: string | null | undefined): boolean {
  return typeof subdomain === 'string' && SUBDOMAIN_REGEX.test(subdomain);
}

/**
 * A bare lowercase domain: two or more RFC 1123 labels, no scheme, port, path
 * or trailing dot.
 *
 * This is the CUSTOM DOMAIN shape (`cs52.me`), as distinct from SUBDOMAIN_REGEX
 * above, which is one label. Byte-identical to `BARE_DOMAIN` in
 * apps/pages/server/siteHost.ts (the read-side check, which cannot import from
 * here — it is loaded by bare node with no bundler) and to the CHECK constraint
 * in the 20260822140000_add_custom_domains migration. Three copies by
 * necessity; edit one and you MUST edit all three.
 */
export const CUSTOM_DOMAIN_REGEX =
  /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$/;

/** The longest a fully-qualified domain name may be, minus the root dot. */
const MAX_DOMAIN_LENGTH = 253;

/**
 * Domains the platform itself answers for. A classroom claiming one of these —
 * or any subdomain of one — would not be misconfiguring its own site; it would
 * be claiming a hostname our wildcard certificate already serves.
 *
 * `classmoji.io` is the production site base domain (and the parent of the
 * canonical app, pages and MCP hosts). `lvh.me` is the dev one. `fly.dev` is
 * every Fly app's default hostname, our own apps included.
 *
 * Duplicated in the migration's CHECK constraint — see the comment there for
 * why these three, and only these three, are enforced in the database.
 */
export const PLATFORM_DOMAINS: readonly string[] = ['classmoji.io', 'lvh.me', 'fly.dev'];

/**
 * Trim, lowercase, and strip ONE trailing dot.
 *
 * Slightly more forgiving than normalizeSubdomain because the input is
 * something a human typed into a form after reading it off a registrar: a
 * fully-qualified `cs52.me.` and a pasted `CS52.ME ` are both plainly the same
 * hostname. Everything beyond that — a scheme, a port, a path, a leading `www.`
 * the instructor did not mean — is a validation question, not a normalization
 * one. Silently repairing those would hand back an address they did not ask for
 * and cannot predict.
 */
export function normalizeCustomDomain(input: string | null | undefined): string {
  const value = String(input ?? '')
    .trim()
    .toLowerCase();
  return value.endsWith('.') ? value.slice(0, -1) : value;
}

/**
 * Is this a well-formed, claimable custom domain? Expects an already-normalized
 * value. Does NOT check availability — that is a database question.
 */
export function isValidCustomDomain(domain: string | null | undefined): boolean {
  if (typeof domain !== 'string') return false;
  if (domain.length === 0 || domain.length > MAX_DOMAIN_LENGTH) return false;
  return CUSTOM_DOMAIN_REGEX.test(domain);
}

/** Is this hostname the platform's own, or a subdomain of one? */
export function isPlatformDomain(domain: string | null | undefined): boolean {
  const value = String(domain ?? '');
  return PLATFORM_DOMAINS.some(base => value === base || value.endsWith(`.${base}`));
}

/**
 * DNS labels no classroom may claim.
 *
 * Three kinds, deliberately in one list because the failure is the same
 * whichever kind gets claimed — a request that should have reached the platform
 * reaches a course site instead:
 *   - live or planned Classmoji hosts (app, www, slides, pages, mcp, api, docs,
 *     demo, staging, dev, site, sites, test, hooks, collab, errors)
 *   - infrastructure conventions attackers and mail providers assume exist
 *     (mail, admin, auth, login, assets, cdn, static, status)
 *   - the brand and its support surfaces (classmoji, help, support, blog, about)
 *
 * NOT enforced by a CHECK constraint: this is product policy that grows every
 * time we add a host, and a DB constraint would mean a migration each time.
 * Existing rows are never retroactively evicted by an addition here — that
 * needs a migration.
 */
export const RESERVED_SUBDOMAINS: ReadonlySet<string> = new Set([
  'app',
  'www',
  'slides',
  'pages',
  'mcp',
  'api',
  'docs',
  'demo',
  'staging',
  'dev',
  'mail',
  'admin',
  'auth',
  'login',
  'assets',
  'cdn',
  'static',
  'status',
  'help',
  'support',
  'blog',
  'about',
  'classmoji',
  'site',
  'sites',
  'test',
  // The GitHub/Stripe webhook listener (apps/hook-station).
  'hooks',
  // The live-collaboration socket server (apps/collab).
  'collab',
  // The browsers' Sentry relay (apps/errors): errors.classmoji.io and
  // errors.staging.classmoji.io, inside both site base domains.
  'errors',
  // The content delivery Worker (apps/content): content.classmoji.io in
  // production and content-staging.classmoji.io for staging, both inside the
  // production site base domain.
  'content',
  'content-staging',
  // The staging Gitlab instance (infra/gitlab-staging): gitlab.classmoji.io.
  'gitlab',
]);

/**
 * THE authoritative registry of first path segments reserved inside a live
 * course site — a page whose slug is one of these could never be reached,
 * because the platform answers that path first.
 *
 * Two other places must agree with this set and cannot import it:
 *   - the migrations that evict pages already squatting on one (SQL has no
 *     imports, so each re-lists the whole set):
 *     20260821003300_page_slug_backfill_and_unique added the first five;
 *     20260902180000_reserve_forms_page_slug added `forms`;
 *     20261210120000_reserve_health_assets_page_slugs added `health` and
 *     `assets`.
 *   - what actually claims these paths: the site route table for most, the
 *     pages server ahead of the site rewrite for `health` and `assets`.
 * Everything else reads it through `isUsableSitePageSlug` below: page.service's
 * slug walker (`pageSlugCandidates`), so new pages can never land here, and
 * every link to a page on a site (`sitePageSegment`), so a page that still
 * holds one is linked by its id.
 *
 * ADDING AN ENTRY IS TWO CHANGES, not one. Listing a slug here stops new pages
 * from taking it; it does nothing about the pages already holding it, which
 * keep a slug the router will never reach. Each addition therefore ships with a
 * migration that evicts the incumbents, modelled on the August one.
 *
 * `robots.txt` cannot currently be produced by titleToIdentifier (the dot is
 * stripped) and is listed anyway: the registry describes the URL namespace, not
 * the slug generator, and the generator is free to change.
 */
export const RESERVED_PAGE_SLUGS: ReadonlySet<string> = new Set([
  'app',
  'classmoji',
  'sign-in',
  'schedule',
  // The class-site short link to a form: `{subdomain}/forms/{formSlug}`.
  'forms',
  // The health probe, answered on every host before the site rewrite
  // (`rewriteSiteRequests` in apps/pages/server/siteHost.ts).
  'health',
  // The client build, served before the site rewrite (apps/pages/server.ts);
  // the site's own documents load their scripts and styles from it.
  'assets',
  'robots.txt',
]);

/** Is this label one we refuse to hand out? Expects an already-normalized label. */
export function isReservedSubdomain(subdomain: string | null | undefined): boolean {
  return RESERVED_SUBDOMAINS.has(String(subdomain ?? ''));
}

/**
 * Is this page slug a platform-owned path inside a course site? Exact case:
 * expects a lowercased slug. To decide whether a slug may be a page's address,
 * use `isUsableSitePageSlug`, which also refuses id-shaped ones and what is no
 * slug at all.
 */
export function isReservedPageSlug(slug: string | null | undefined): boolean {
  return RESERVED_PAGE_SLUGS.has(String(slug ?? ''));
}

/**
 * The shape of a page id: a uuid, in any case.
 *
 * A site resolves `/{segment}` slug first, then id (`getPageBySlugForSite`),
 * so a page whose slug had this shape would take the address of the page
 * whose id it is. No page may hold one: the slug walker never offers one,
 * 20261211120000_evict_id_shaped_page_slugs moved the pages that held one, and
 * its CHECK constraint `pages_slug_not_id_shaped` refuses any write of one.
 * That migration repeats this pattern in SQL (`~*`, the same text) for both,
 * and `subdomains.test.ts` asserts they agree. A slug that only starts with a
 * uuid (`<uuid>-2`) is not id-shaped.
 */
export const ID_SHAPED_SLUG_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Is this slug shaped like a page id (`ID_SHAPED_SLUG_REGEX`)? */
export function isIdShapedSlug(slug: string | null | undefined): boolean {
  return typeof slug === 'string' && ID_SHAPED_SLUG_REGEX.test(slug);
}

/**
 * May this slug be a page's address on a class site? Only one the site looks up
 * (`isSlugOrId`: not empty, nothing but lowercase letters, digits and hyphens),
 * not one of the site's own paths (`RESERVED_PAGE_SLUGS`) and not id-shaped.
 */
export function isUsableSitePageSlug(slug: string | null | undefined): slug is string {
  return isSlugOrId(slug) && !isReservedPageSlug(slug) && !isIdShapedSlug(slug);
}

/**
 * A page's path segment on its class site: its slug when the caller allows the
 * slug (`slugAllowed`: the caller's own visibility rule) and the slug is usable
 * (`isUsableSitePageSlug`), else its id. Not encoded: the caller encodes it
 * for where it goes.
 */
export function sitePageSegment(
  page: { id: string; slug: string | null },
  slugAllowed: boolean
): string {
  return slugAllowed && isUsableSitePageSlug(page.slug) ? page.slug : page.id;
}
