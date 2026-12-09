/**
 * The Github Project template of a repository a class-to-class import copies.
 *
 * The copy keeps the source's `project_template_id` (a Projects V2 node id)
 * and `project_template_title` as they are. Nothing stores which organization
 * owns that project. When it is not the new classroom's, its team
 * repositories are made without a board and no one is told
 * (`createProjectForRepo` in packages/tasks logs and carries on). So the
 * import says so, once, in its plan and in its job's warnings: the one rule
 * below, read by the plan (`classroomImport.planImport`), the import itself
 * (`classroomImport.run`) and the create wizard's Review step.
 *
 * The rule: a team (GROUP) repository with a project template, copied into a
 * Github classroom whose organization is not the source classroom's. Only
 * team repositories get boards (and only their form shows the Github Project
 * section); a Gitlab classroom never makes boards. The note claims only what
 * the rule knows: the template came from a class in another organization and
 * may not belong to this one.
 *
 * Known limits (the first three because the owner is not stored):
 *   - Missed: a copy within one organization whose source was itself copied
 *     from another one (X in org A to Y in org B, then Y to Z in org B) keeps
 *     org A's template and gets no note.
 *   - Said needlessly: copied back into the template's own organization (Y in
 *     org B back to org A), the template works; and a source class on Gitlab
 *     can still hold a template from an earlier Github import.
 *   - Missed: an individual repository's template is copied without a note,
 *     and comes into use if the repository is later changed to a team one.
 */

/** How every project template note starts: what tells it apart (`isProjectTemplateNote`). */
export const PROJECT_TEMPLATE_NOTE_PREFIX = 'Github Project template: ';

/** How many repositories a note names before "and N more". */
export const PROJECT_TEMPLATE_NOTE_TITLES = 2;

/** The longest repository title a note names, in code points. */
export const PROJECT_TEMPLATE_NOTE_TITLE_MAX = 20;

/** The new classroom, as the rule reads it. */
export interface ImportTargetOrganization {
  provider: 'GITHUB' | 'GITLAB';
  /**
   * Its `GitOrganization` row id, or null when Classmoji has not recorded the
   * organization yet (it is then not the source's, which is recorded).
   */
  organizationId: string | null;
}

/**
 * Whether a project template copied from a classroom in `sourceOrganizationId`
 * may not work in `target`: a Github target in another organization.
 */
export const projectTemplateMayBeForeign = (
  sourceOrganizationId: string | null | undefined,
  target: ImportTargetOrganization
): boolean =>
  target.provider === 'GITHUB' &&
  (target.organizationId === null || target.organizationId !== sourceOrganizationId);

/**
 * A repository title as a note names it: control characters become a space,
 * and it is cut to `PROJECT_TEMPLATE_NOTE_TITLE_MAX` code points.
 */
const noteTitle = (title: string): string => {
  // oxlint-disable-next-line no-control-regex -- matching them is the point
  const flat = title.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ').trim();
  const points = Array.from(flat);
  return points.length > PROJECT_TEMPLATE_NOTE_TITLE_MAX
    ? `${points.slice(0, PROJECT_TEMPLATE_NOTE_TITLE_MAX - 1).join('')}…`
    : flat;
};

/** 'a'; 'a' and 'b'; 'a', 'b' and 3 more. */
const namedList = (titles: readonly string[]): string => {
  const named = titles.slice(0, PROJECT_TEMPLATE_NOTE_TITLES).map(t => `'${noteTitle(t)}'`);
  const more = titles.length - named.length;
  if (more > 0) return `${named.join(', ')} and ${more} more`;
  if (named.length === 1) return named[0];
  return `${named.slice(0, -1).join(', ')} and ${named[named.length - 1]}`;
};

/**
 * The one note for the team repositories in `titles` (their titles in the new
 * classroom, at least one), in the singular or the plural.
 */
export const projectTemplateNote = (titles: readonly string[]): string => {
  const one = titles.length === 1;
  return one
    ? `${PROJECT_TEMPLATE_NOTE_PREFIX}${namedList(titles)} came from a class in another ` +
        'organization, so its template may not belong to this one. If not, its teams get no ' +
        "project board: on the repository's form, choose a template from this organization " +
        'or clear it.'
    : `${PROJECT_TEMPLATE_NOTE_PREFIX}${namedList(titles)} came from a class in another ` +
        'organization, so their templates may not belong to this one. If not, their teams get ' +
        "no project board: on each repository's form, choose one from this organization or " +
        'clear it.';
};

/** Whether a stored import warning is a project template note. */
export const isProjectTemplateNote = (warning: unknown): boolean =>
  typeof warning === 'string' && warning.startsWith(PROJECT_TEMPLATE_NOTE_PREFIX);

/** Title order by code unit, so every caller names the same repositories. */
const byTitle = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/**
 * The note for the repositories an import copies, as a list of none or one:
 * the team repositories with a project template, in title order (whatever
 * order the caller has them in), when the template may not work in the target
 * (`projectTemplateMayBeForeign`). `title` is the repository's title in the
 * new classroom.
 */
export const projectTemplateNotes = ({
  sourceOrganizationId,
  target,
  repositories,
}: {
  sourceOrganizationId: string | null | undefined;
  target: ImportTargetOrganization;
  repositories: ReadonlyArray<{ title: string; type: string; hasProjectTemplate: boolean }>;
}): string[] => {
  if (!projectTemplateMayBeForeign(sourceOrganizationId, target)) return [];
  const titles = repositories
    .filter(r => r.type === 'GROUP' && r.hasProjectTemplate)
    .map(r => r.title)
    .sort(byTitle);
  return titles.length > 0 ? [projectTemplateNote(titles)] : [];
};
