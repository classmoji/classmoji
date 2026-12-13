/**
 * Repository naming helpers (browser-safe)
 */

/**
 * @deprecated LEGACY PATTERN — the content repo name is now STORED on
 * `Classroom.content_repo` and fully user-editable. Nothing derives it at
 * runtime any more; read `classroom.content_repo` instead. Kept only to
 * document the historical name (`content-{orgLogin}-{contentNamespace}`, e.g.
 * `content-dali-26w`) that the 20260813150000_classroom_content_repo migration
 * backfilled existing rows with, and for one-off migration scripts that must
 * reconstruct pre-backfill names.
 *
 * Distinct from the legacy org-level helper `getContentRepoName` in
 * `content.ts` (`content-{login}`, with a settings override) — that names a
 * DIFFERENT repo; do not unify them.
 */
export function classroomContentRepoName({
  login,
  namespace,
}: {
  login: string;
  namespace: string;
}): string {
  return `content-${login}-${namespace}`;
}

/** GitHub caps repository names at 100 characters. */
export const GITHUB_REPO_NAME_MAX = 100;

/** Gitlab caps a project path at 255 characters. */
export const GITLAB_PROJECT_PATH_MAX = 255;

/** The longest repository name (on Gitlab, project path) the provider accepts. */
export const repoNameMax = (isGitLab: boolean): number =>
  isGitLab ? GITLAB_PROJECT_PATH_MAX : GITHUB_REPO_NAME_MAX;

/**
 * Whether a student or team repo is ready: the run that created it finished
 * everything the student needs (template, Gitlab push hook, autograding,
 * access). A row without the mark only claims the name: Sync and the release
 * job create it again (the claim gives the row back and set-up resumes), and
 * no assignment is opened in it until then.
 */
export const isRepoSetUp = (repo: { setup_finished_at: Date | string | null }): boolean =>
  repo.setup_finished_at != null;

/**
 * The name a student or team repo takes when its usual one
 * (`<repository slug>-<login, Gitlab username or team slug>`) is not free in
 * the organization: the classroom's slug goes in between, so another class's
 * repo of the same name (a student retaking the course, two classes sharing an
 * organization) never blocks it. Lowercased on Gitlab, whose project paths
 * are. It may exceed `repoNameMax`; the caller checks.
 */
export const classSpecificRepoName = (
  repositorySlug: string,
  classroomSlug: string,
  ownerPart: string,
  isGitLab: boolean
): string => {
  const name = `${repositorySlug}-${classroomSlug}-${ownerPart}`;
  return isGitLab ? name.toLowerCase() : name;
};

/**
 * The longest Github team name Classmoji makes. Github derives the team's slug
 * from its name; past this the name is refused before Github is asked.
 */
export const GITHUB_TEAM_NAME_MAX = 100;

/**
 * The name a Github team takes when its usual one is not free in the
 * organization (teams are organization-wide, so another class sharing the
 * organization may have a team of the same name): the classroom's slug goes
 * after it, as `classSpecificRepoName` does for repos. Github derives the slug
 * `<team slug>-<classroom slug>` from it. It may exceed
 * `GITHUB_TEAM_NAME_MAX`; the caller checks.
 */
export const classSpecificTeamName = (teamName: string, classroomSlug: string): string =>
  `${teamName.trim()} ${classroomSlug}`;

/**
 * Default content repo name for a NEW classroom: `content-{namespace}`.
 *
 * Deliberately does NOT embed the org login — the repo already lives inside the
 * org, so `content-dartmouth-cs52-26f` under org `dartmouth-cs52` just repeated
 * it. Only a default: `Classroom.content_repo` is stored and fully editable, so
 * this is never used to re-derive an existing classroom's repo name.
 *
 * Every classroom-creation path MUST set content_repo (the column is NOT NULL);
 * use this when the caller has no user-supplied name.
 */
export function defaultContentRepoName(namespace: string): string {
  return sanitizeRepoName(`content-${namespace}`);
}

/**
 * Normalize user input into a name GitHub will accept for a repository.
 *
 * GitHub allows only [A-Za-z0-9._-] in repo names; anything else it silently
 * rewrites, so a name that round-trips differently would leave the DB pointing
 * at a repo that doesn't exist. Normalizing up front keeps the stored name and
 * the real repo identical.
 *
 * Rules: lowercase; every run of disallowed characters collapses to a single
 * '-'; leading/trailing dashes and dots are trimmed (GitHub rejects '.' and
 * '..' and dislikes edge punctuation); truncated to GitHub's 100-char cap,
 * then re-trimmed so truncation can't leave a trailing dash.
 *
 * Returns '' when nothing usable survives — callers MUST fall back to a
 * default rather than storing an empty name.
 */
export function sanitizeRepoName(input: string): string {
  const collapsed = String(input ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-');
  const trimmed = collapsed.replace(/^[-.]+/, '').replace(/[-.]+$/, '');
  return trimmed.slice(0, GITHUB_REPO_NAME_MAX).replace(/[-.]+$/, '');
}

/**
 * Longest content namespace that keeps `content-{login}-{namespace}` within
 * GitHub's repo-name limit for the given org login.
 */
export function maxContentNamespaceLength(login: string): number {
  return GITHUB_REPO_NAME_MAX - 'content-'.length - login.length - 1;
}

/**
 * Suggested content namespace for a new classroom: the classroom slug with the
 * git org's login stripped off the front, so the derived repo name
 * `content-{login}-{namespace}` doesn't repeat the org (classroom slugs
 * conventionally start with the course/org name — `dartmouth-cs52-26f` under
 * org `dartmouth-cs52` would otherwise mint
 * `content-dartmouth-cs52-dartmouth-cs52-26f`).
 *
 * Falls back to the full slug when stripping wouldn't help: no prefix overlap,
 * or nothing meaningful left after the strip (slug === login).
 */
export function suggestContentNamespace({
  orgLogin,
  slug,
}: {
  orgLogin: string;
  slug: string;
}): string {
  const login = orgLogin.toLowerCase();
  const prefix = `${login}-`;
  if (slug.startsWith(prefix)) {
    const rest = slug.slice(prefix.length);
    if (rest.length > 0) return rest;
  }
  return slug;
}

/**
 * Resolve a template repository reference to `owner/repo`.
 *
 * A bare name is what an instructor types when the template lives in their own
 * classroom org, which is where templates almost always live. Splitting it on
 * `/` regardless left the repo half undefined and produced clone URLs like
 * `github.com/kotlin-quiz-app-task-1/undefined.git`, which failed once per
 * student with nothing in the message pointing at the template field.
 *
 * Returns null when there is nothing usable, so callers can say which field is
 * wrong instead of building a URL out of it.
 */
export function resolveTemplateRef(
  template: string | null | undefined,
  orgLogin: string | null | undefined
): { owner: string; repo: string } | null {
  const trimmed = (template ?? '').trim().replace(/^\/+|\/+$/g, '');
  if (!trimmed) return null;

  // Split on the LAST slash: a GitLab template can sit in a nested group
  // (`dept/cs10/starter` → owner `dept/cs10`). Github owners never contain one.
  const slash = trimmed.lastIndexOf('/');
  if (slash !== -1) {
    return { owner: trimmed.slice(0, slash), repo: trimmed.slice(slash + 1) };
  }

  const owner = (orgLogin ?? '').trim();
  return owner ? { owner, repo: trimmed } : null;
}

/**
 * A GitLab class subgroup's layout: the content project at its root, student
 * and team projects in `projects/`, team subgroups in `teams/`.
 */
export const GITLAB_PROJECTS_SUBGROUP = 'projects';
export const GITLAB_TEAMS_SUBGROUP = 'teams';

/**
 * Where a classroom's student and team repos live: the class subgroup's
 * `projects` subgroup on GitLab, the org itself on Github (no namespace).
 */
export function repoNamespace(classroom: {
  git_namespace?: string | null;
  git_organization: { login: string | null };
}): string | null {
  return classroom.git_namespace
    ? `${classroom.git_namespace}/${GITLAB_PROJECTS_SUBGROUP}`
    : classroom.git_organization.login;
}

/**
 * The Gitlab project a code-aware quiz explores, as namespace and project
 * name. A student's project is in the classroom's `projects` subgroup
 * (`repoNamespace`). A staff preview (`fullPath`) may name a project by its
 * full path instead (any project in the class's Gitlab group, e.g. a solution
 * under templates/); that path must stay inside the group. Null when it does
 * not, or when the classroom has no namespace to read from.
 */
export function gitlabQuizProject(
  classroom: {
    git_namespace?: string | null;
    git_organization: { login: string | null };
  },
  repoName: string,
  { fullPath = false }: { fullPath?: boolean } = {}
): { namespace: string; repo: string } | null {
  const slash = repoName.lastIndexOf('/');
  if (fullPath && slash > 0) {
    const namespace = repoName.slice(0, slash);
    const group = (classroom.git_organization.login ?? '').toLowerCase();
    const ns = namespace.toLowerCase();
    // Each segment a real name: `cs/../other` must not pass for inside `cs`.
    if (ns.split('/').some(segment => segment === '' || segment === '.' || segment === '..')) {
      return null;
    }
    if (!group || (ns !== group && !ns.startsWith(`${group}/`))) return null;
    return { namespace, repo: repoName.slice(slash + 1) };
  }
  const namespace = repoNamespace(classroom);
  return namespace ? { namespace, repo: repoName } : null;
}

/**
 * Where a classroom's own content repo lives: the class subgroup on GitLab,
 * the org on Github.
 */
export function classNamespace(classroom: {
  git_namespace?: string | null;
  git_organization: { login: string | null };
}): string | null {
  return classroom.git_namespace || classroom.git_organization.login;
}

/**
 * Where a classroom's teams live on its provider: the org itself on Github
 * (teams are org-level), `<class subgroup>/teams` on GitLab (each team a
 * subgroup there, its projects shared with it).
 */
export function teamsNamespace(classroom: {
  git_namespace?: string | null;
  git_organization: { login: string | null; provider?: string | null };
}): string | null {
  if (classroom.git_organization.provider === 'GITLAB') {
    return classroom.git_namespace ? `${classroom.git_namespace}/${GITLAB_TEAMS_SUBGROUP}` : null;
  }
  return classroom.git_organization.login;
}
