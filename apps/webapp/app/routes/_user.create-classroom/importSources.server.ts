import getPrisma from '@classmoji/database';
import { SOURCE_ROLES } from './sourceAccess';

/**
 * The classrooms this user may import FROM: ones they own or teach, as an
 * accepted member (a teacher may copy a class they teach, minus the API keys;
 * see `ClassmojiService.classroomImport`), on either provider, with the counts
 * the import step shows. `is_owner` replaces the viewer's membership rows,
 * which are dropped.
 */
export async function loadImportableClassrooms(userId: string) {
  const user = { id: userId };
  const classrooms = await getPrisma().classroom.findMany({
    where: {
      memberships: {
        some: {
          user_id: user.id,
          // Shared with the action's re-verification. If these two ever drift,
          // the picker offers a source the action refuses — a dead end reached
          // only after the whole wizard has been filled in.
          role: { in: [...SOURCE_ROLES] },
          has_accepted_invite: true,
        },
      },
    },
    select: {
      id: true,
      slug: true,
      name: true,
      // THIS viewer's roles only, and only the role column — enough to derive
      // `is_owner` below. A wider select would serialize every member's
      // membership rows into the picker payload.
      // Accepted rows only, so a pending OWNER invite is not read as owning.
      memberships: {
        where: { user_id: user.id, has_accepted_invite: true },
        select: { role: true },
      },
      git_organization: {
        select: {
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
      repositories: repositories.map(repository => ({
        ...repository,
        quizzes_in_no_module: inNoModule.get(repository.id) ?? 0,
      })),
      _count: counts,
      quizzes_in_no_module: quizzesInNoModule,
      placed_quizzes_without_repository: placed.get(classroom.id) ?? 0,
      is_owner: memberships.some(m => m.role === 'OWNER'),
    })
  );
}
