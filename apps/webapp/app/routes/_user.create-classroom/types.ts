export interface GitOrganizationOption {
  id: string;
  login: string;
  avatar_url: string | null;
  classrooms: Array<{
    id: string;
    slug: string;
    name: string;
  }>;
}

export interface ClassroomModule {
  id: string;
  title: string;
  template?: string | null;
  type: string;
  module?: { id: string; title: string } | null;
  _count?: {
    assignments?: number;
    quizzes?: number;
  };
  /** Of its quizzes, those with no assignment (in no module). */
  quizzes_in_no_module?: number;
  /** Whether it has a Github Project template (its copy keeps it). */
  has_project_template?: boolean;
}

/**
 * A classroom the viewer may import FROM — one they OWN or TEACH.
 *
 * `is_owner` is derived server-side in the loader and decides one thing only:
 * whether the API-keys option is offered. Teachers may copy everything else.
 * It is display logic — the server strips the keys regardless (action.ts).
 */
export interface ImportableClassroom {
  id: string;
  slug?: string;
  name: string;
  is_owner: boolean;
  git_organization?: {
    /** Its `GitOrganization` row id, compared with the new classroom's. */
    id?: string;
    login: string;
    /** Its provider (`GITHUB` / `GITLAB`): whose installation reads a template. */
    provider?: string;
    avatar_url?: string | null;
    [key: string]: unknown;
  } | null;
  repositories?: ClassroomModule[];
  /**
   * Quizzes with no assignment and no repository: the import copies them
   * whenever it copies quizzes, beside the picked repositories' quizzes.
   */
  quizzes_in_no_module?: number;
  /** Quizzes placed in a module (with an assignment) and no repository. */
  placed_quizzes_without_repository?: number;
  /** The source's quizzes switch, which the "features" settings group copies. */
  quizzes_enabled?: boolean;
  _count?: {
    pages: number;
    slides: number;
    modules: number;
    forms: number;
    calendar_events: number;
    emoji_mappings: number;
    letter_grade_mappings: number;
    lexicon_terms?: number;
  };
}

/**
 * The "Also copy" toggles on the import step. Settings groups mirror the
 * server's ConfigImportSelections; pages/slides/modules/forms are the content
 * copiers. apiKeys (secrets) and calendar (verbatim dates) are opt-in.
 */
export interface ImportSelections {
  grading: boolean;
  gradeScales: boolean;
  tokens: boolean;
  features: boolean;
  aiConfig: boolean;
  apiKeys: boolean;
  calendar: boolean;
  pages: boolean;
  slides: boolean;
  modules: boolean;
  /** Copy each form's definition and assignment (never its responses). */
  forms: boolean;
  /**
   * Copy the lexicon's terms ("Know it" ticks stay behind). Without it, the
   * copied pages' term marks are dropped and their words kept.
   */
  lexicon: boolean;
  /** Copy each imported repo's template into this org as a private repo. */
  duplicateTemplates: boolean;
}

export interface ModuleConfig {
  includeQuizzes: boolean;
}

export interface CreateClassroomFormValues {
  git_org_id: string;
  name: string;
  slug: string;
  /** Manual content-repo override; '' = default to `content-{namespace}`. */
  content_repo: string;
}
