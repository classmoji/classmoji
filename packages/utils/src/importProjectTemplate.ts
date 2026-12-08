/**
 * The Github Project template of a repository a class-to-class import copies.
 *
 * The copy keeps the source's `project_template_id` (a Projects V2 node id)
 * and `project_template_title` as they are. Nothing stores which organization
 * owns that project; it was picked from the source classroom's organization
 * (the repository form lists that organization's projects). When the new
 * classroom is in another Github organization, the team repositories' boards
 * are copied from a project of an organization the new class's installation
 * may not reach, and repository creation then makes the repository without a
 * board and tells no one (`createProjectForRepo` in packages/tasks logs and
 * carries on). So the import says so, in its plan and in its job's warnings:
 * the one rule below, read by the plan (`classroomImport.planImport`), the
 * import itself (`classroomImport.run`) and the create wizard's Review step.
 *
 * The rule: the repository has a project template, the new classroom is on
 * Github, and its organization is not the source classroom's. A Gitlab
 * classroom never makes Github Projects boards (and its repository form has
 * no project section), so it gets no note. A copy within one organization
 * gets none either, though its template can still be another organization's
 * when the source was itself copied across organizations: the owner is not
 * stored, so that case is not detected.
 */

/** How every project template note starts: what tells it apart (`isProjectTemplateNote`). */
export const PROJECT_TEMPLATE_NOTE_PREFIX = 'Github Project template: ';

/** The longest repository title a note names, in code points. */
export const PROJECT_TEMPLATE_NOTE_TITLE_MAX = 80;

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

/** The note for one repository, named by its title in the new classroom. */
export const projectTemplateNote = (title: string): string =>
  `${PROJECT_TEMPLATE_NOTE_PREFIX}'${noteTitle(title)}' still points to a project in the ` +
  "source class's organization, so its teams may get no project board. On the repository's " +
  'form, choose a template from this organization or clear it.';

/** Whether a stored import warning is a project template note. */
export const isProjectTemplateNote = (warning: unknown): boolean =>
  typeof warning === 'string' && warning.startsWith(PROJECT_TEMPLATE_NOTE_PREFIX);

/**
 * The notes for the repositories an import copies, in their order: one for
 * each that has a project template, when the template may not work in the
 * target (`projectTemplateMayBeForeign`). `title` is the repository's title
 * in the new classroom.
 */
export const projectTemplateNotes = ({
  sourceOrganizationId,
  target,
  repositories,
}: {
  sourceOrganizationId: string | null | undefined;
  target: ImportTargetOrganization;
  repositories: ReadonlyArray<{ title: string; hasProjectTemplate: boolean }>;
}): string[] =>
  projectTemplateMayBeForeign(sourceOrganizationId, target)
    ? repositories.filter(r => r.hasProjectTemplate).map(r => projectTemplateNote(r.title))
    : [];
