/**
 * The template copies of a class-to-class import, as far as the database tells
 * them: which installation of the import reads a template repository, and the
 * warning the copy gives for one none reads. Pure and dependency-free, so the
 * template phase (`templateImport.service`), the import's plan and the create
 * wizard's Review step read the one rule.
 */

/** How many warnings the template phase keeps, and the forecast gives. */
export const TEMPLATE_WARNINGS_MAX = 50;

/** The longest detail a template warning keeps. */
const WARNING_DETAIL_MAX = 200;

export interface TemplateRef {
  owner: string;
  name: string;
}

/**
 * Parse a stored `Repository.template`. The canonical form is owner-qualified
 * (`owner/name` — the repo-form autocomplete writes GitHub's `full_name`, and
 * three consumers do `template.split('/')`), but `repo_create` over MCP accepts
 * a bare name, so bare rows exist: those resolve against `fallbackOwner`.
 * Returns null for empty/unusable refs.
 */
export function parseTemplateRef(
  ref: string | null | undefined,
  fallbackOwner: string
): TemplateRef | null {
  const segments = (ref ?? '')
    .split('/')
    .map(segment => segment.trim())
    .filter(Boolean);
  if (segments.length === 1) {
    return fallbackOwner ? { owner: fallbackOwner, name: segments[0]! } : null;
  }
  // A URL (`https://…`) is not a ref.
  if (segments.some(segment => segment.includes(':'))) return null;
  if (segments.length >= 2) {
    // Split on the LAST slash: a GitLab template sits in a (nested) group,
    // `group/templates/name`. Github owners never contain a slash.
    return { owner: segments.slice(0, -1).join('/'), name: segments[segments.length - 1]! };
  }
  // Empty — unusable.
  return null;
}

/** Canonical `owner/name`, the format every `template.split('/')` consumer needs. */
export function formatTemplateRef(ref: TemplateRef): string {
  return `${ref.owner}/${ref.name}`;
}

/** Grouping key for a template ref — GitHub logins and repo names are case-insensitive. */
export function templateRefKey(ref: TemplateRef): string {
  return `${ref.owner.toLowerCase()}/${ref.name.toLowerCase()}`;
}

/** One distinct template plus every raw `template` string that resolved to it. */
export interface TemplateRefGroup {
  ref: TemplateRef;
  /** the exact stored strings — relinks match on these, never on the canonical form */
  rawRefs: string[];
}

/**
 * Collapse the imported rows' `template` values into distinct templates. Bare
 * and owner-qualified spellings of the same repo group together, so a template
 * shared by several rows is duplicated ONCE and every spelling gets relinked.
 */
export function groupTemplateRefs(
  rows: ReadonlyArray<{ template: string | null }>,
  fallbackOwner: string
): TemplateRefGroup[] {
  const groups = new Map<string, TemplateRefGroup>();
  for (const row of rows) {
    const ref = parseTemplateRef(row.template, fallbackOwner);
    if (!ref) continue;
    const key = templateRefKey(ref);
    const existing = groups.get(key);
    const raw = row.template as string;
    if (existing) {
      if (!existing.rawRefs.includes(raw)) existing.rawRefs.push(raw);
      continue;
    }
    groups.set(key, { ref, rawRefs: [raw] });
  }
  return [...groups.values()];
}

/** Format one warning with truncated detail: `scope: detail…`. */
export function formatWarning(scope: string, detail: string): string {
  const trimmed =
    detail.length > WARNING_DETAIL_MAX ? `${detail.slice(0, WARNING_DETAIL_MAX)}…` : detail;
  return `${scope}: ${trimmed}`;
}

/** An organization as the template rule reads it. */
export interface TemplateOrgRef {
  provider: string;
  login: string | null;
}

/**
 * The organization whose connection can read `owner`'s repositories: the
 * target's or the source classroom's, with `login` set to the owner itself (a
 * Gitlab template's owner is a group path under the top group). Null for
 * anything else (a third organization, a personal account): no installation
 * the import holds reads it, so the copy keeps the original link.
 */
export function templateReaderFor<Org extends TemplateOrgRef>(
  owner: string,
  targetOrg: Org | null | undefined,
  sourceOrg: Org | null | undefined
): Org | null {
  const lower = owner.toLowerCase();
  for (const org of [targetOrg, sourceOrg]) {
    if (!org?.login || (org.provider !== 'GITHUB' && org.provider !== 'GITLAB')) continue;
    const login = org.login.toLowerCase();
    if (lower === login) return org;
    if (org.provider === 'GITLAB' && lower.startsWith(`${login}/`)) return { ...org, login: owner };
  }
  return null;
}

/** The warning for a template no installation of the import can read (`templateReaderFor`). */
export const unreadableTemplateWarning = (ref: TemplateRef, targetLogin: string) =>
  formatWarning(
    `template ${formatTemplateRef(ref)}`,
    `not readable from ${targetLogin} — keeping the original link`
  );

/**
 * What the template phase (`duplicateImportedTemplates`) can be told of from
 * the database alone, before it runs: the warning of each distinct template
 * no installation reads (`templateReaderFor`, the phase's own rule), in the
 * order of `rows` (the phase reads its rows unordered, so the two lists may
 * differ in order, never in content) and under its cap, and how many it would
 * read through an installation (Github or Gitlab).
 * Those it reads can still end in a warning only the copy finds (gone, too
 * many files, too large, no free name, a failed create, a copy it could not
 * mark as a template).
 */
export function templateCopyForecast({
  rows,
  sourceOrg,
  targetOrg,
}: {
  /** The copied repositories' `template` values (the copy keeps the source's). */
  rows: ReadonlyArray<{ template: string | null }>;
  sourceOrg: TemplateOrgRef | null | undefined;
  targetOrg: TemplateOrgRef & { login: string };
}): { warnings: string[]; readable: number } {
  const warnings: string[] = [];
  let readable = 0;
  for (const group of groupTemplateRefs(rows, sourceOrg?.login ?? targetOrg.login)) {
    if (templateReaderFor(group.ref.owner, targetOrg, sourceOrg)) readable++;
    else if (warnings.length < TEMPLATE_WARNINGS_MAX) {
      warnings.push(unreadableTemplateWarning(group.ref, targetOrg.login));
    }
  }
  return { warnings, readable };
}

/**
 * The plan's one line when the template copies will read some templates
 * through an installation of the import (Github or Gitlab): what that reading
 * finds is not in the plan, and the examples do not pretend to be all of it.
 * Said of the templates the import can read, so it never doubles a forecast
 * "not readable" line. Plan only: the copy says what it found in the import's
 * warnings.
 */
export const TEMPLATE_COPY_PLAN_NOTE =
  'Each template this import can read may still end in a warning only the copy finds, for ' +
  'example: the template repository is gone or too large, no free name is left for the copy, ' +
  "or the copy fails or cannot be marked as a template. The import's warnings will list them.";

/**
 * The plan's template lines for the copied repositories: `TEMPLATE_COPY_PLAN_NOTE`
 * when at least one template is read through an installation (first, so a cut
 * to the first 50 keeps it), then the warning of each template none reads
 * (`templateCopyForecast`). For template copies that run; the caller decides
 * that (the copies switched on, a repository picked, the background available).
 */
export function templateCopyPlanLines(args: Parameters<typeof templateCopyForecast>[0]): string[] {
  const forecast = templateCopyForecast(args);
  return [...(forecast.readable > 0 ? [TEMPLATE_COPY_PLAN_NOTE] : []), ...forecast.warnings];
}
