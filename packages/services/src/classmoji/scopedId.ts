/**
 * A usable id for a scoped `where`: a non-empty string, nothing else. A
 * function that reads or writes one row by a caller's id checks it first.
 */
export const isScopedId = (value: unknown): value is string =>
  typeof value === 'string' && value !== '';

/** A usable list of ids: an array whose every entry is a usable id. */
export const isScopedIdList = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every(isScopedId);

/** Unset (`undefined` or `null`), or a usable id. */
const isUnsetOrScopedId = (value: unknown) =>
  value === undefined || value === null || isScopedId(value);

/**
 * Why the ids of an assignment write are refused, or null when each one it
 * names is usable: a target or the instructions page is unset or a string id,
 * and the linked pages and decks are left out or given as a list of string
 * ids. The assignment service checks it before anything is written; the
 * Assignments page checks it before it makes a repository for the assignment.
 */
export const assignmentIdsRefusal = (input: {
  repository_id?: unknown;
  quiz_id?: unknown;
  form_id?: unknown;
  instructions_page_id?: unknown;
  page_ids?: unknown;
  slide_ids?: unknown;
}): string | null => {
  if (![input.repository_id, input.quiz_id, input.form_id].every(isUnsetOrScopedId)) {
    return 'Target not found in classroom';
  }
  if (!isUnsetOrScopedId(input.instructions_page_id)) {
    return "The instructions page must be one of the assignment's linked pages";
  }
  if (input.page_ids !== undefined && !isScopedIdList(input.page_ids)) {
    return 'Linked pages must be a list of page ids';
  }
  if (input.slide_ids !== undefined && !isScopedIdList(input.slide_ids)) {
    return 'Linked slide decks must be a list of deck ids';
  }
  return null;
};

/**
 * `assignmentIdsRefusal` for a new assignment, which also names its module:
 * a module id that is missing or not a string is refused first.
 */
export const assignmentCreateIdsRefusal = (
  input: Parameters<typeof assignmentIdsRefusal>[0] & { module_id?: unknown }
): string | null =>
  isScopedId(input.module_id) ? assignmentIdsRefusal(input) : 'A module is required';
