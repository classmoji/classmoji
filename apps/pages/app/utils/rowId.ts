/** The longest row id (page, term, thread) a request may name. */
export const ROW_ID_MAX_LENGTH = 255;

/** A row id from a request: a non-empty string of sane length, checked before any read. */
export const isRowId = (value: unknown): value is string =>
  typeof value === 'string' && value !== '' && value.length <= ROW_ID_MAX_LENGTH;
