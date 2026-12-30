/**
 * Where a signed media URL ends inside a longer text.
 *
 * Pure strings, for the patterns that turn such a URL back into a
 * `media://{id}` reference in a whole document: the class import
 * (`mediaImportCopy.ts`) and the last resort of a deck save
 * (`contentDelivery.service.ts`). `apps/slides/app/utils/mediaRefs.ts` holds
 * the browser's copy.
 *
 * The text can be anything an author wrote, code included, so a stop character
 * is not enough: a backtick, a comma, a semicolon or a bracket after the URL is
 * theirs. The pattern names what a signed URL holds instead (`signMediaUrl`:
 * base64url values and numbers).
 */

const PAIR = '[A-Za-z0-9_]+=[A-Za-z0-9_-]*';

/** The `&` between two pairs, which HTML or JSON may have escaped. */
const AND = '(?:&(?:amp;|#38;|#x26;)*|\\\\u0026)';

/** The variant (`orig.png`) and a query of `name=value` pairs: all that follows the media id. */
export const VARIANT_AND_QUERY = `[A-Za-z0-9_-]+(?:\\.[A-Za-z0-9_-]+)*(?:\\?${PAIR}(?:${AND}${PAIR})*)?`;

/** A fragment (`#t=5`) that ends the value the URL is in. One group; see `fragmentToKeep`. */
export const LAST_FRAGMENT = `(#[^\\s"<>/\\\\]*(?=\\\\?"|$))?`;

/**
 * An HTML tag up to the opening quote of an attribute's value. `clip="` in code
 * reads the same from the quote alone, so the tag it would be in is asked for.
 */
const TAG_TO_VALUE =
  /^<[a-z][\w:-]*(?:\s+[\w:.-]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'=<>]+))?)*\s+[\w:.-]+="$/i;

/**
 * Whether the URL at `urlAt` begins a value: the text itself, an attribute of a
 * tag, or a JSON string. In a JSON document a plain quote opens a string, and
 * the quotes of the HTML in it have one backslash; more belong to code.
 */
function beginsValue(text: string, urlAt: number): boolean {
  if (urlAt === 0) return true;
  if (text[urlAt - 1] !== '"') return false;
  const json = /^\s*[[{]/.test(text);
  if (json && text[urlAt - 2] !== '\\') return true;
  const tagAt = text.lastIndexOf('<', urlAt);
  if (tagAt === -1) return false;
  const tag = text.slice(tagAt, urlAt);
  return TAG_TO_VALUE.test(json ? tag.replaceAll('\\"', '"') : tag);
}

/**
 * What to write after the reference for the fragment `LAST_FRAGMENT` matched.
 *
 * An attribute or a JSON value that is this one URL must become the bare
 * reference: one with a fragment does not resolve. Anywhere else the fragment
 * is part of the text, and stays.
 */
export function fragmentToKeep(text: string, urlAt: number, fragment: string | undefined): string {
  return fragment && !beginsValue(text, urlAt) ? fragment : '';
}
