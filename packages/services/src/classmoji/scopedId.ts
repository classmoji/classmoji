/**
 * A usable id for a scoped `where`: a non-empty string, nothing else. A
 * function that reads or writes one row by a caller's id checks it first.
 */
export const isScopedId = (value: unknown): value is string =>
  typeof value === 'string' && value !== '';

/** A usable list of ids: an array whose every entry is a usable id. */
export const isScopedIdList = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every(isScopedId);
