/**
 * A published page or slide deck linked to a coursework row's assignment, with
 * where it opens (built on the server: `courseworkMaterials.server`). Shown
 * on the assignment's own instructions page (student.$class.assignments_.$id's
 * "other pages" dropdown and slide-deck link), not repeated on the
 * Assignments table.
 */
export interface CourseworkMaterial {
  kind: 'PAGE' | 'SLIDE';
  id: string;
  title: string;
  /** The pages app for a page, the slides app for a deck. */
  href: string;
}
