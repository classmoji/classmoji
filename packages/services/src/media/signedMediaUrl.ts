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
 * What to write after the reference for the fragment `LAST_FRAGMENT` matched.
 *
 * An attribute or a JSON value that is this one URL must become the bare
 * reference: one with a fragment does not resolve. Anywhere else the fragment
 * is part of the text, and stays.
 */
export function fragmentToKeep(text: string, urlAt: number, fragment: string | undefined): string {
  if (!fragment) return '';
  const wholeValue =
    urlAt === 0 || /(?:=\\?|:\s?)"$/.test(text.slice(Math.max(0, urlAt - 3), urlAt));
  return wholeValue ? '' : fragment;
}
