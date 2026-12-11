/**
 * The class-to-class import part of a create request (`importConfig`), read by
 * its types before anything uses it, and the same read for the `selections` an
 * `ImportJob` row stores.
 *
 * The request arrives as JSON, so every field is checked here: the source id
 * is an id (`ID_PATTERN`), repositories are a list of `{ id, includeQuizzes }`
 * with such an id, and the settings and content switches are objects whose
 * known names are kept as booleans (`=== true`). Absent or null fields read as
 * empty, as before. Anything else is not a request this reads: `prepare`
 * answers it with the refusal it gives a source the creator may not use.
 *
 * Pure: no imports but types, so the import task can use it too.
 */
import type { ConfigImportSelections } from './classroomConfigImport.service.ts';
import type { ImportJobSelections } from './importProgress.ts';

/** The settings switches (`classroomConfigImport.importClassroomConfig`). */
export const CONFIG_SWITCHES = [
  'grading',
  'gradeScales',
  'tokens',
  'features',
  'aiConfig',
  'apiKeys',
  'calendar',
] as const satisfies ReadonlyArray<keyof ConfigImportSelections>;

/** The content switches (`classroomImport.run` and the import task). */
export const CONTENT_SWITCHES = [
  'pages',
  'slides',
  'modules',
  'forms',
  'duplicateTemplates',
  'lexicon',
] as const satisfies ReadonlyArray<keyof NonNullable<ImportJobSelections['content']>>;

/** The longest id read (a classroom or repository id is a 36-character uuid). */
export const MAX_IMPORT_ID_LENGTH = 128;

/**
 * The characters of an id: classroom and repository ids are uuids
 * (`@default(uuid())`), which this covers with room to spare.
 */
const ID_PATTERN = /^[A-Za-z0-9_-]+$/;

/** The most repositories one request names. */
export const MAX_IMPORT_REPOSITORIES = 500;

/**
 * A type, not an interface, so it is assignable to a Json column.
 * `includeQuizzes` is absent when the request left it out, as before.
 */
export type ImportRepositoryRequest = {
  id: string;
  includeQuizzes?: boolean;
};

/** An import request after the type checks. */
export interface ImportRequest {
  /** Null when the request names no source. */
  sourceClassroomId: string | null;
  repositories: ImportRepositoryRequest[];
  /** Only the known switches the request named, each `=== true`. */
  config: Record<string, boolean>;
  content: Record<string, boolean>;
}

export type ParsedImportRequest = { ok: true; request: ImportRequest } | { ok: false };

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' &&
  value !== null &&
  !Array.isArray(value) &&
  (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);

/**
 * Whether `value` is an id an import request may name (`ID_PATTERN`, at most
 * `MAX_IMPORT_ID_LENGTH`): the one rule for the request's ids and for any
 * other read of a source by its id (`classroomCreateOptions.loadImportSource`).
 */
export const isImportId = (value: unknown): value is string =>
  typeof value === 'string' && value.length <= MAX_IMPORT_ID_LENGTH && ID_PATTERN.test(value);

const own = (object: Record<string, unknown>, key: string) =>
  Object.prototype.hasOwnProperty.call(object, key) ? object[key] : undefined;

/**
 * Switches: absent or null is none; an object keeps the names in `names` it
 * has, each read as `=== true`; any other value is refused (null returned).
 * With `booleansOnly`, a named switch whose value is not a boolean is refused
 * too.
 */
function readSwitches(
  value: unknown,
  names: readonly string[],
  { booleansOnly = false } = {}
): Record<string, boolean> | null {
  if (value === undefined || value === null) return {};
  if (!isPlainObject(value)) return null;
  const switches: Record<string, boolean> = {};
  for (const name of names) {
    if (Object.prototype.hasOwnProperty.call(value, name)) {
      if (booleansOnly && typeof value[name] !== 'boolean') return null;
      switches[name] = value[name] === true;
    }
  }
  return switches;
}

/**
 * Repositories: absent or null is none; a list (at most
 * `MAX_IMPORT_REPOSITORIES`) of objects with a string `id` and, when present,
 * `includeQuizzes` read as `=== true`, each id read once (the first wins; a
 * later one asking for quizzes turns them on); any other value is refused
 * (null returned).
 */
function readRepositories(value: unknown): ImportRepositoryRequest[] | null {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.length > MAX_IMPORT_REPOSITORIES) return null;
  const byId = new Map<string, ImportRepositoryRequest>();
  for (const entry of value) {
    if (!isPlainObject(entry)) return null;
    const id = own(entry, 'id');
    if (!isImportId(id)) return null;
    const asked = Object.prototype.hasOwnProperty.call(entry, 'includeQuizzes');
    const includeQuizzes = own(entry, 'includeQuizzes') === true;
    const seen = byId.get(id);
    if (seen) {
      if (includeQuizzes) seen.includeQuizzes = true;
    } else {
      byId.set(id, asked ? { id, includeQuizzes } : { id });
    }
  }
  return [...byId.values()];
}

/**
 * A create request's `importConfig`. Absent or null is a create with no
 * import; a source that is absent or null is no source. Every other value of
 * the wrong type is refused.
 */
export function parseImportRequest(raw: unknown): ParsedImportRequest {
  if (raw === undefined || raw === null) {
    return {
      ok: true,
      request: { sourceClassroomId: null, repositories: [], config: {}, content: {} },
    };
  }
  if (!isPlainObject(raw)) return { ok: false };

  const source = own(raw, 'sourceClassroomId');
  if (source !== undefined && source !== null && !isImportId(source)) return { ok: false };

  const repositories = readRepositories(own(raw, 'repositories'));
  const config = readSwitches(own(raw, 'config'), CONFIG_SWITCHES);
  const content = readSwitches(own(raw, 'content'), CONTENT_SWITCHES);
  if (!repositories || !config || !content) return { ok: false };

  return {
    ok: true,
    request: {
      sourceClassroomId: (source as string | null | undefined) ?? null,
      repositories,
      config,
      content,
    },
  };
}

/**
 * The `selections` an `ImportJob` row stores, read the same way: `config`,
 * `repositories` and `content` as above, except that a stored switch must be
 * a boolean (a create stores only booleans), and `quizzes` kept only as a
 * boolean (absent on a job saved before it existed, which the task reads as
 * such). Null when the row holds anything else.
 */
export function parseStoredSelections(raw: unknown): ImportJobSelections | null {
  if (raw === undefined || raw === null) return {};
  if (!isPlainObject(raw)) return null;
  const repositories = readRepositories(own(raw, 'repositories'));
  const config = readSwitches(own(raw, 'config'), CONFIG_SWITCHES, { booleansOnly: true });
  const content = readSwitches(own(raw, 'content'), CONTENT_SWITCHES, { booleansOnly: true });
  const quizzes = own(raw, 'quizzes');
  if (!repositories || !config || !content) return null;
  if (quizzes !== undefined && quizzes !== null && typeof quizzes !== 'boolean') return null;
  return {
    config,
    repositories,
    content,
    ...(typeof quizzes === 'boolean' ? { quizzes } : {}),
  };
}
