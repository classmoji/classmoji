/**
 * Bump on ANY change to a block config (type, propSchema, content), to the
 * set of blocks in `createPageSchema()`, or to its styles and marks (which
 * marks a run may carry together). The collab server refuses a browser
 * whose schema version differs: a participant with a different schema deletes
 * the blocks it does not know, for everyone in the room.
 */
export const SCHEMA_VERSION = 8;

/**
 * The lexicon's term style: a text run's `styles.term` is the term's id. The
 * same string as `TERM_STYLE` in `@classmoji/utils` (which this package does
 * not depend on; the pages app's parity test pins the two).
 */
export const TERM_STYLE_TYPE = 'term' as const;

/**
 * The Y.XmlFragment the page's blocks live in. BlockNote's server-util and
 * core/yjs helpers default to "prosemirror", so this must be passed
 * everywhere (editor binding, server reads and writes, the git worker).
 */
export const FRAGMENT = 'document-store';

/** Empty `navGrid.entries` — a JSON string, block props must be primitives. */
export const NAV_GRID_EMPTY_ENTRIES = '[]';

/** The Y.Map holding page-level fields that live outside the blocks. */
export const META_MAP = 'meta';

/** Key in META_MAP for `content.json.coverImage` (absent = no cover). */
export const COVER_IMAGE_KEY = 'coverImage';
