/**
 * What a person can create a classroom from: the classrooms they may import
 * from, with the counts an import shows, and the Gitlab groups their own
 * connection administers. Read for the create wizard's page (apps/webapp
 * `_user.create-classroom`) and for any other caller acting as that person.
 *
 * Every read is scoped by the caller's user id: an import source is a
 * classroom where they are an accepted OWNER or TEACHER (`SOURCE_ROLES`, the
 * rule `classroomImport.prepare` and the background run check again), and the
 * Gitlab groups come from their own connection.
 */
import getPrisma from '@classmoji/database';
import type { RepositoryType } from '@classmoji/database/client';
import { GitLabProvider } from '../git/index.ts';
import { isImportId } from './classroomImportRequest.ts';
import { sourceMembershipWhere } from './classroomImportSource.ts';
import * as gitlabConnectionService from './gitlabConnection.service.ts';
import * as gitlabInstanceService from './gitlabInstance.service.ts';

/**
 * The classrooms this user may import FROM: ones they own or teach, as an
 * accepted member (a teacher may copy a class they teach, minus the API keys;
 * see `classroomImport.prepare`), on either provider, with the counts the
 * import step shows. `is_owner` replaces the viewer's membership rows, which
 * are dropped.
 *
 * `classroomId` narrows the list to that one classroom, under the same
 * membership rule: a classroom the user may not import from answers nothing.
 */
export async function loadImportableClassrooms(
  userId: string,
  { classroomId }: { classroomId?: string } = {}
) {
  const user = { id: userId };
  const classrooms = await getPrisma().classroom.findMany({
    where: {
      ...(classroomId !== undefined ? { id: classroomId } : {}),
      // The rule `classroomImport.prepare` checks again before the create
      // (`sourceMembershipWhere`). If the two ever drifted, the picker would
      // offer a source the create refuses: a dead end reached only after the
      // whole wizard has been filled in.
      memberships: { some: sourceMembershipWhere(user.id) },
    },
    select: {
      id: true,
      slug: true,
      name: true,
      // THIS viewer's roles only, and only the role column — enough to derive
      // `is_owner` below. A wider select would serialize every member's
      // membership rows into the picker payload. The source rule's rows only,
      // so a pending OWNER invite is not read as owning.
      memberships: {
        where: sourceMembershipWhere(user.id),
        select: { role: true },
      },
      git_organization: {
        select: {
          // Compared with the new classroom's organization: a copied project
          // template may not work in another one (`projectTemplateNotes`).
          id: true,
          login: true,
        },
      },
      // Copied with the "features" settings group: when it says no, the new
      // class gets no quizzes (`quizzesToImport`).
      settings: { select: { quizzes_enabled: true } },
      // Counts drive the "Also copy" checkboxes on the import step.
      _count: {
        select: {
          pages: true,
          slides: true,
          modules: true,
          forms: true,
          calendar_events: true,
          emoji_mappings: true,
          letter_grade_mappings: true,
          // The quizzes in no module with no repository: the import copies
          // them whenever it copies quizzes (`quizzes_in_no_module` below).
          // Each repository's `quizzes` counts all of its quizzes.
          quizzes: { where: { repository_id: null, assignment: { is: null } } },
        },
      },
      repositories: {
        select: {
          id: true,
          title: true,
          template: true,
          type: true,
          // Read only to say whether there is one (`has_project_template`
          // below): the id itself never leaves the server.
          project_template_id: true,
          _count: {
            select: {
              assignments: true,
              quizzes: true,
            },
          },
        },
        orderBy: { title: 'asc' },
      },
    },
    orderBy: { created_at: 'desc' },
  });
  // What the quiz count needs beyond those counts (`quizzesToImport`): each
  // repository's quizzes in no module, and each classroom's placed quizzes
  // with no repository. Grouped over these classrooms only.
  const classroomIds = classrooms.map(c => c.id);
  const [inNoModuleByRepository, placedWithoutRepository] =
    classroomIds.length > 0
      ? await Promise.all([
          getPrisma().quiz.groupBy({
            by: ['repository_id'],
            where: {
              classroom_id: { in: classroomIds },
              repository_id: { not: null },
              assignment: { is: null },
            },
            _count: { _all: true },
          }),
          getPrisma().quiz.groupBy({
            by: ['classroom_id'],
            where: {
              classroom_id: { in: classroomIds },
              repository_id: null,
              assignment: { isNot: null },
            },
            _count: { _all: true },
          }),
        ])
      : [[], []];
  const inNoModule = new Map(
    inNoModuleByRepository.map(row => [row.repository_id, row._count._all])
  );
  const placed = new Map(placedWithoutRepository.map(row => [row.classroom_id, row._count._all]));
  return classrooms.map(
    ({
      memberships,
      _count: { quizzes: quizzesInNoModule, ...counts },
      repositories,
      settings,
      ...classroom
    }) => ({
      ...classroom,
      // No settings row: nothing is copied, and the new class keeps quizzes on.
      quizzes_enabled: settings?.quizzes_enabled !== false,
      repositories: repositories.map(({ project_template_id, ...repository }) => ({
        ...repository,
        quizzes_in_no_module: inNoModule.get(repository.id) ?? 0,
        /** Whether it has a Github Project template, which its copy keeps. */
        has_project_template: !!project_template_id,
      })),
      _count: counts,
      quizzes_in_no_module: quizzesInNoModule,
      placed_quizzes_without_repository: placed.get(classroom.id) ?? 0,
      is_owner: memberships.some(m => m.role === 'OWNER'),
    })
  );
}

/** One classroom the user may import from, as `loadImportableClassrooms` reads it. */
export type ImportableClassroomSource = Awaited<
  ReturnType<typeof loadImportableClassrooms>
>[number];

/**
 * One import source, or null when `classroomId` is not a classroom this user
 * may import from (one query, the user's membership in its `where`). An id
 * the import request would refuse (`isImportId`, the parser's rule) answers
 * null without a query, so a dry run and a create refuse the same ids.
 */
export async function loadImportSource(
  userId: string,
  classroomId: string
): Promise<ImportableClassroomSource | null> {
  if (!isImportId(classroomId)) return null;
  const [source] = await loadImportableClassrooms(userId, { classroomId });
  return source ?? null;
}

/** A source's repository, as a caller choosing what to import is shown it. */
export interface ImportSourceRepository {
  id: string;
  title: string;
  type: RepositoryType;
  /** The template repository the student repositories are made from. */
  template: string;
  /** Its assignments (REPO assignments submitting through it). */
  assignments: number;
  /**
   * Every quiz of the repository, placed in a module or not. They come with
   * an import only when it is picked with its quizzes (or, placed ones, with
   * the modules), so this alone cannot give the import's quiz total: that is
   * `quizzesToImport` over the whole source (`planImport`'s count).
   */
  quizzes: number;
}

/**
 * The repositories of one import source, or null when `classroomId` is not a
 * classroom this user may import from.
 */
export async function importSourceRepositories(
  userId: string,
  classroomId: string
): Promise<ImportSourceRepository[] | null> {
  const source = await loadImportSource(userId, classroomId);
  if (!source) return null;
  return source.repositories.map(repository => ({
    id: repository.id,
    title: repository.title,
    type: repository.type,
    template: repository.template,
    assignments: repository._count.assignments,
    quizzes: repository._count.quizzes,
  }));
}

export interface GitLabOptions {
  /** GitLab sign-in/connect is configured on this deployment. */
  enabled: boolean;
  /** The user's GitLab connection, if they've connected one. */
  connection: { username: string } | null;
  /** The GitLab host they'd connect to (their school's, or gitlab.com). */
  host: string | null;
  /** Groups the connection administers (Maintainer+), for the picker. */
  groups: Array<{ id: number; full_path: string; name: string; avatar_url: string | null }>;
  /** Set when the connection exists but GitLab refused it (reconnect needed). */
  error: string | null;
}

/** The Gitlab host this user would create on, with their connection; host null when none is offered. */
const gitlabHostFor = async (userId: string) => {
  const instances = gitlabInstanceService;
  const connection = await gitlabConnectionService.findForUser(userId);
  // The connection's instance, else the one the user signs in with.
  const instanceId = connection
    ? connection.gitlab_instance_id
    : ((await instances.instanceForUser(userId)) ?? null);
  const host = await instances.hostFor(instanceId).catch(() => null);
  if (!host || (!instanceId && !instances.defaultConfigured())) {
    return { connection, host: null };
  }
  return { connection, host };
};

/**
 * Whether this deployment offers this user Gitlab at all (`loadGitLabOptions`'
 * `enabled`), without asking Gitlab for their groups: for the create page's
 * provider switch when another side is open.
 */
export async function gitlabOffered(userId: string): Promise<boolean> {
  return (await gitlabHostFor(userId)).host !== null;
}

/**
 * What the GitLab side of "create classroom" can offer this user: the
 * counterpart of the installed-orgs list on the Github side.
 */
export async function loadGitLabOptions(userId: string): Promise<GitLabOptions> {
  const { connection, host } = await gitlabHostFor(userId);
  if (!host) {
    return { enabled: false, connection: null, host: null, groups: [], error: null };
  }
  if (!connection) return { enabled: true, connection: null, host, groups: [], error: null };

  try {
    const provider = new GitLabProvider(
      '',
      null,
      () => gitlabConnectionService.getConnectionToken(connection.id),
      host
    );
    return {
      enabled: true,
      connection: { username: connection.gitlab_username },
      host,
      groups: await provider.listGroups(),
      error: null,
    };
  } catch (error: unknown) {
    return {
      enabled: true,
      connection: { username: connection.gitlab_username },
      host,
      groups: [],
      error: error instanceof Error ? error.message : 'Could not reach Gitlab',
    };
  }
}
