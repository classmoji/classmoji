/**
 * The longest slug or id an address may name. The columns are TEXT, with no
 * limit; a slug is made from a name, and this is far past any real one.
 */
const MAX_LENGTH = 2000;

/**
 * What every classroom, page and form slug is made of, and every id: `slugify`
 * (classroomSlug.ts) and `titleToIdentifier` write lowercase letters, digits
 * and hyphens, and an id is a lowercase uuid.
 */
const SLUG_OR_ID = /^[a-z0-9-]+$/;

/**
 * Can this address segment (a route param, decoded) be a slug or an id?
 *
 * Ask it before a lookup by a segment, and answer false as an unknown slug or
 * id is answered: it names nothing. It says what a segment may be, not what it
 * may not, so whatever the database would refuse (a NUL fails the query) or no
 * writer would store never reaches it. Lookups are exact on case, so a capital
 * is refused here rather than looked up and not found.
 *
 * Never clean a segment into a valid one: that serves one address as another.
 */
export function isSlugOrId(segment: string | null | undefined): segment is string {
  return typeof segment === 'string' && segment.length <= MAX_LENGTH && SLUG_OR_ID.test(segment);
}
