import { Await, type ShouldRevalidateFunctionArgs } from 'react-router';
import { Suspense } from 'react';
import { Skeleton } from 'antd';

import GradesTable from './GradesTable';
import PageTitle from '~/components/ui/display/PageTitle';
import { ClassmojiService } from '@classmoji/services';
import {
  STAFF_NOTE_MAX_CHARS,
  isLetterOverrideAllowed,
  quizAttemptGrade,
  quizStanding,
  type GradedItem,
} from '@classmoji/utils';
import { addAuditLog, addClassroomAuditLog } from '~/utils/helpers';
import { pickOwnerOnlyContactFields } from '~/utils/studentFields.server';
import { auditActor } from '~/utils/auditActor.server';
import {
  requireClassroomAdmin,
  requireClassroomStaff,
  assertClassroomMutationAllowed,
} from '~/utils/routeAuth.server';
import type { Route } from './+types/route';
import { recordMutationRefusal, recordRefusal } from '@classmoji/auth/refusal-audit';

/** A grade item as the table reads it, and nothing more. */
const projectGradedItem = (item: GradedItem): GradedItem => ({
  assignment_id: item.assignment_id,
  module_id: item.module_id,
  weight: item.weight,
  is_extra_credit: item.is_extra_credit,
  grade: item.grade,
  raw_grade: item.raw_grade,
  counts_as_zero: item.counts_as_zero,
  late_hours: item.late_hours,
  counting_raw_percentage: item.counting_raw_percentage,
  // The cell's "adjusted" chip (D8), and the emoji staff picked (shown as is when on time).
  counting_adjusted: item.counting_adjusted ?? false,
  counting_adjusted_emoji: item.counting_adjusted_emoji ?? null,
  // The cell's "needs remap" chip: an adjustment off the scale (E17).
  counting_orphaned: item.counting_orphaned ?? false,
  // The cell's "waived" chip: staff waived this student's quiz late penalty.
  late_waived: item.late_waived ?? false,
});

export const loader = async ({ request, params }: Route.LoaderArgs) => {
  const { class: classSlug } = params;

  // OWNER and TEACHER. Letter grades are a teaching-staff surface rather than
  // an owner-only one, and this route is served under both the /admin and
  // /teacher prefixes.
  const {
    userId: viewerId,
    classroom,
    membership,
  } = await requireClassroomStaff(request, classSlug!, {
    resourceType: 'GRADES',
    action: 'view_grades',
  });

  // `membership.role` is the caller's HIGHEST role in this classroom, resolved
  // in privilege order — an owner who also holds another role here still
  // resolves as OWNER. Same split the roster route applies, and the contact
  // trio is shared with it so the two cannot drift.
  const isRealOwner = membership?.role === 'OWNER';

  // One answer for the quiz columns AND the quiz grade items in the totals, the
  // same predicate the student report and the leaderboard use. A failed lookup
  // rejects (the page errors) rather than silently dropping quizzes out of
  // every total.
  const quizzesVisible = ClassmojiService.entitlement.quizzesVisibleOrThrow(classroom.id);

  // Each student's quiz grade items (user id → items), one batched read for the
  // roster. Projected to the item fields so nothing else reaches the page.
  // Hand-in (SUBMISSION) items ride in the same map: their cells and the totals.
  // The viewer's own hand-ins (staff also enrolled) count only once released.
  const quizItems = quizzesVisible.then(visible =>
    ClassmojiService.assignmentSubmission.loadGradeItems({
      classroomId: classroom.id,
      quizzesVisible: visible,
      viewerId,
    })
  );

  // The classroom's scale (emoji → grade), read once: the repo totals, the
  // grading picker and every quiz cell's emoji.
  const scale = ClassmojiService.emojiMapping.findScaleByClassroomId(classroom.id);

  // Read once: the columns below, and the quiz waivers.
  const publishedAssignments = ClassmojiService.assignment.listForClassroom(classroom.id, {
    publishedOnly: true,
  });
  const studentRows = ClassmojiService.user.findRepositoriesPerStudent(classroom);

  // The quizzes on which staff waived each student's late penalty (#813),
  // student id → assignment ids: the cell's "waived" chip, also on a finished
  // attempt still waiting for its score (no grade item yet). Taking the quiz
  // is not waived: a student with no attempt is Missing as anyone else.
  const quizWaivers = Promise.all([studentRows, publishedAssignments, quizzesVisible]).then(
    ([students, assignments, visible]) =>
      visible
        ? ClassmojiService.quizLateWaiver.waivedByStudent({
            classroomId: classroom.id,
            studentIds: students.map(student => student.id),
            assignmentIds: assignments.flatMap(a => (a.type === 'QUIZ' ? [a.id] : [])),
          })
        : new Map<string, Set<string>>()
  );

  const promises = {
    emojiMappings: scale,
    // Modules, in course order: the grid groups its columns under them.
    modules: ClassmojiService.module
      .findByClassroomSlug(classSlug!)
      .then(modules => modules.map(m => ({ id: m.id, title: m.title, position: m.position }))),
    // Everything below is serialised to the browser, so each source is
    // projected down to the fields the table renders. The services return whole
    // `User` and `ClassroomMembership` rows — which carry contact details, the
    // global better-auth role, ban state and the Stripe customer id — and none
    // of that belongs in a page.
    students: Promise.all([studentRows, quizItems, quizWaivers]).then(
      ([students, itemsByUser, waivers]) =>
        students.map(student => ({
          id: student.id,
          name: student.name,
          login: student.login,
          // UserThumbnailView reads `avatar_url`; the User column is `image`.
          // Without the mapping the table rendered no avatars at all.
          avatar_url: student.image,
          // Passed through whole and untouched: calculateStudentFinalGrade
          // walks the nested assignments, grades and token transactions.
          git_repos: student.git_repos,
          // Quiz assignments in the totals: the same items the leaderboard and
          // the student report count.
          quiz_items: (itemsByUser.get(student.id) ?? []).map(projectGradedItem),
          // The quiz assignments staff waived this student's late penalty on.
          quiz_waived_ids: [...(waivers.get(student.id) ?? [])],
          ...pickOwnerOnlyContactFields(student, isRealOwner),
        }))
    ),
    // The table reads exactly one field out of the settings row — the late
    // penalty used by calculateStudentFinalGrade.
    settings: ClassmojiService.classroom
      .getClassroomSettingsForServer(classroom.id)
      .then(settings => ({
        late_penalty_points_per_hour: settings?.late_penalty_points_per_hour ?? 0,
      })),
    letterGradeMappings: ClassmojiService.letterGradeMapping.findByClassroomId(classroom.id),
    // STUDENT rows only. ClassroomMembership is unique on
    // (classroom_id, user_id, role), so one person routinely holds several rows
    // in the same classroom — and the table joins these to students by
    // `user_id` with a `find`. Handed every role, that find could return a
    // teaching-staff row for a dual-role user, which would both display the
    // wrong grade and send that row's id back as the write target.
    memberships: ClassmojiService.classroomMembership
      .findByClassroomId(classroom.id, 'STUDENT')
      .then(memberships =>
        memberships.map(m => ({
          id: m.id,
          user_id: m.user_id,
          // Neither for the viewer's own row (below): staff-only until release.
          letter_grade: m.user_id === viewerId ? null : m.letter_grade,
          // The private staff note (row's note button). Owner and teacher, the
          // same two roles as this page and the student report that also shows
          // it; never the note about the viewer (staff who are also enrolled),
          // whose own row takes no override or note (the action refuses it).
          comment: m.user_id === viewerId ? null : m.comment,
          ...(m.user_id === viewerId ? { is_viewer: true } : {}),
          // The creator's own Student view: listed, tagged "Test student".
          ...(m.is_test_student ? { is_test_student: true } : {}),
        }))
      ),
    // The columns: every published assignment, grouped under its module in the
    // grid (module order, then creation order). Grading weight lives here.
    // Where quizzes are hidden their assignments are no column at all, so the
    // attempt lookups below never run for them either.
    assignments: Promise.all([publishedAssignments, quizzesVisible]).then(
      ([assignments, showQuizzes]) =>
        assignments
          .filter(a => showQuizzes || a.type !== 'QUIZ')
          .map(a => ({
            id: a.id,
            title: a.title,
            weight: a.weight,
            is_extra_credit: a.is_extra_credit,
            type: a.type,
            module_id: a.module_id,
            module_title: a.module?.title,
            repository_id: a.repository_id,
            quiz_id: a.quiz_id,
            form_id: a.form_id,
            student_deadline: a.student_deadline,
            // A quiz column reads "Opens <date>" until it opens.
            release_at: a.release_at,
            created_at: a.created_at,
            submission_mode: a.submission_mode,
            grades_released: a.grades_released,
            // INDIVIDUAL or GROUP: the Teams view shows GROUP columns only.
            repository_type: a.repository?.type ?? null,
          }))
    ),
    // Open repo-assignment regrade requests, ids only, by submission id (the
    // cell and the grading walk) — the only ones the gradebook shows.
    openRegrades: ClassmojiService.regradeRequest.openForGradebook(classroom.id),
    // Resolved-and-accepted repo-assignment requests, same shape: the cell's
    // own "Adjusted" marker on a grade a regrade changed.
    approvedRegrades: ClassmojiService.regradeRequest.approvedForGradebook(classroom.id),
    // The Teams view's rows: each team by id and name, with the ids of its
    // members on the student roster (no one else's id is sent), and only
    // teams that have such a member. Names come from the student rows above.
    teams: Promise.all([
      ClassmojiService.team.findMemberIdsByClassroomId(classroom.id),
      studentRows,
    ]).then(([teams, students]) => {
      const rostered = new Set(students.map(student => student.id));
      return teams
        .map(team => ({ ...team, member_ids: team.member_ids.filter(id => rostered.has(id)) }))
        .filter(team => team.member_ids.length > 0);
    }),
  };

  // Quiz and form assignments have no submission row; their per-student state
  // comes from attempts (one query per quiz) and from one grouped read of who
  // submitted each form, keyed by assignment id then user id.
  const activity = promises.assignments.then(async assignments => {
    // Cell states only, and the counting attempt's grade as the classroom's
    // emoji: no quiz number leaves the server here (E1).
    // `scored`: the counting attempt has a score, shown or not (a classroom
    // with no grading scale has no emoji for it).
    const quiz: Record<
      string,
      Record<
        string,
        { completed: boolean; scored: boolean; emoji: string | null; orphaned: boolean }
      >
    > = {};
    const form: Record<string, Record<string, { submitted: boolean }>> = {};
    const quizIds = assignments.flatMap(a => (a.type === 'QUIZ' && a.quiz_id ? [a.quiz_id] : []));
    const gradingStrategies =
      quizIds.length > 0 ? ClassmojiService.quiz.findGradingStrategies(quizIds) : null;
    // A form cell says only whether the student sent something: one grouped
    // read of who submitted, for every form column at once, and no answers.
    const formIds = assignments.flatMap(a => (a.type === 'FORM' && a.form_id ? [a.form_id] : []));
    const submittedByForm =
      formIds.length > 0
        ? ClassmojiService.formResponse.submittedUserIdsByFormIds(formIds)
        : Promise.resolve(new Map<string, Set<string>>());
    await Promise.all(
      assignments.map(async a => {
        if (a.type === 'QUIZ' && a.quiz_id) {
          const [attempts, strategies, emojiScale] = await Promise.all([
            ClassmojiService.quizAttempt.findByQuiz(a.quiz_id),
            gradingStrategies,
            scale,
          ]);
          const byUser = new Map<string, typeof attempts>();
          for (const attempt of attempts) {
            byUser.set(attempt.user_id, [...(byUser.get(attempt.user_id) ?? []), attempt]);
          }
          // Each student's counting attempt under the quiz's grading strategy
          // (the shared selector): completed attempts only, scored by
          // effective score (a staff adjustment when there is one), so a running
          // retake never hides a finished attempt. Cell states only (in
          // progress, unscored); the totals, sorter and column mean read the
          // grade items.
          quiz[a.id] = {};
          for (const [userId, own] of byUser) {
            const standing = quizStanding(own, strategies?.[a.quiz_id], emojiScale);
            const grade = standing.counting
              ? quizAttemptGrade(standing.counting, emojiScale)
              : null;
            quiz[a.id][userId] = {
              completed: standing.completed,
              scored: standing.counting !== null,
              emoji: grade?.effective.emoji ?? null,
              orphaned: grade?.orphaned ?? false,
            };
          }
        } else if (a.type === 'FORM' && a.form_id) {
          const submitted = (await submittedByForm).get(a.form_id) ?? new Set<string>();
          form[a.id] = Object.fromEntries(
            [...submitted].map(userId => [userId, { submitted: true }])
          );
        }
      })
    );
    // Hand-in cells: who handed in and whether it is graded (no text).
    const handin = assignments.some(a => a.type === 'SUBMISSION')
      ? await ClassmojiService.assignmentSubmission.submittedForGradebook(classroom.id, {
          viewerId,
        })
      : {};
    return { quiz, form, handin };
  });

  await addAuditLog({
    request,
    params,
    action: 'VIEW',
    resourceType: 'CLASS_GRADES_SCREEN',
    metadata: { tool: 'web:grades.view' },
  });

  // The header's link to Gradebook → LMS, for a class with an LMS course link.
  const hasCourseLink = await ClassmojiService.ltiGradebook.hasCourseLink(classroom.id);

  return {
    allData: Promise.all([...Object.values(promises), activity]),
    hasCourseLink,
    // Whether students see their final grade, and whether this viewer may
    // release or hide it (the action holds the owner gate itself).
    finalGradesReleased: classroom.settings?.final_grades_released === true,
    canReleaseFinalGrades: isRealOwner,
  };
};

/** `/<prefix>/<class>/grades` for a gradebook URL or one of its panel URLs, else null. */
const gradebookBase = (pathname: string) =>
  /^(\/[^/]+\/[^/]+\/grades)(?:\/submissions\/[^/]+)?\/?$/.exec(pathname)?.[1] ?? null;

/** A save of a submission's feedback (api.gitRepoAssignment `saveFeedback`). */
const isFeedbackSave = (formAction: string | undefined) => {
  if (!formAction) return false;
  const url = new URL(formAction, 'http://localhost');
  return (
    url.pathname.startsWith('/api/gitRepoAssignment/') &&
    url.searchParams.get('action') === 'saveFeedback'
  );
};

/**
 * Opening, walking and closing the submission panel is a path change under
 * the gradebook with the same search params: the gradebook's data has not
 * changed, so its (heavy) loader is skipped. So is a feedback save from the
 * panel: the gradebook shows no feedback, and each reload would record
 * another view of it (the panel's own loader still runs). Anything else
 * keeps the default: a submission (a grade, a regrade resolution) or a
 * revalidation still reloads it.
 */
export const shouldRevalidate = ({
  currentUrl,
  nextUrl,
  formMethod,
  formAction,
  defaultShouldRevalidate,
}: ShouldRevalidateFunctionArgs) => {
  if (formMethod && isFeedbackSave(formAction)) return false;
  const from = gradebookBase(currentUrl.pathname);
  if (
    !formMethod &&
    from !== null &&
    from === gradebookBase(nextUrl.pathname) &&
    currentUrl.pathname !== nextUrl.pathname &&
    currentUrl.search === nextUrl.search
  ) {
    return false;
  }
  return defaultShouldRevalidate;
};

const Grades = ({ loaderData }: Route.ComponentProps) => {
  const { allData, finalGradesReleased, canReleaseFinalGrades, hasCourseLink } = loaderData;

  return (
    <>
      {/* The submission panel (child route) renders from inside GradesTable,
          which hands it the grading walk. */}
      <Suspense
        fallback={
          <div className="min-h-full">
            <PageTitle className="mt-2 mb-4">Gradebook</PageTitle>
            <Skeleton active />
          </div>
        }
      >
        <Await
          resolve={allData}
          errorElement={
            <div className="text-center py-12 text-ink-3">
              <div className="font-medium">The gradebook could not be loaded</div>
              <div className="text-sm">Reload the page to try again.</div>
            </div>
          }
        >
          {([
            resolvedEmojiMappings,
            resolvedModules,
            resolvedStudents,
            resolvedSettings,
            resolvedLetterGradeMappings,
            resolvedMemberships,
            resolvedAssignments,
            resolvedOpenRegrades,
            resolvedApprovedRegrades,
            resolvedTeams,
            resolvedActivity,
          ]) => (
            <GradesTable
              emojiMappings={
                resolvedEmojiMappings as Parameters<typeof GradesTable>[0]['emojiMappings']
              }
              modules={resolvedModules as Parameters<typeof GradesTable>[0]['modules']}
              assignments={resolvedAssignments as Parameters<typeof GradesTable>[0]['assignments']}
              students={
                resolvedStudents as unknown as Parameters<typeof GradesTable>[0]['students']
              }
              settings={resolvedSettings as Parameters<typeof GradesTable>[0]['settings']}
              letterGradeMappings={
                resolvedLetterGradeMappings as Parameters<
                  typeof GradesTable
                >[0]['letterGradeMappings']
              }
              memberships={resolvedMemberships as Parameters<typeof GradesTable>[0]['memberships']}
              activity={resolvedActivity as Parameters<typeof GradesTable>[0]['activity']}
              openRegrades={
                resolvedOpenRegrades as Parameters<typeof GradesTable>[0]['openRegrades']
              }
              approvedRegrades={
                resolvedApprovedRegrades as Parameters<typeof GradesTable>[0]['approvedRegrades']
              }
              teams={resolvedTeams as Parameters<typeof GradesTable>[0]['teams']}
              finalGradesReleased={finalGradesReleased}
              canReleaseFinalGrades={canReleaseFinalGrades}
              hasCourseLink={hasCourseLink}
            />
          )}
        </Await>
      </Suspense>
    </>
  );
};

export const action = async ({ request, params }: Route.ActionArgs) => {
  const { class: classSlug } = params;

  // Same OWNER+TEACHER list as the loader. This action carries its own gate —
  // a layout loader does not gate it, because React Router runs the leaf action
  // before any loader.
  const { userId, classroom, membership } = await requireClassroomStaff(request, classSlug!, {
    resourceType: 'GRADES',
    action: 'update_grades',
  });
  await recordMutationRefusal(
    request,
    { userId, classroom, role: membership?.role },
    'web:admin.grades'
  );
  assertClassroomMutationAllowed({ status: classroom.status, role: membership!.role });

  const data = await request.json();
  if (data?.intent === 'set-final-grades-released') {
    return setFinalGradesReleased(request, classSlug!, data.final_grades_released);
  }
  if (data?.intent === 'update-comment') {
    return updateStaffNote(request, { userId, classroom, role: membership!.role }, data);
  }

  const membershipId = typeof data?.membership_id === 'string' ? data.membership_id : null;
  const rawLetterGrade = data?.letter_grade;
  const letterGradeIsValid =
    rawLetterGrade === undefined || rawLetterGrade === null || typeof rawLetterGrade === 'string';

  if (!membershipId || !letterGradeIsValid) {
    return { error: 'Invalid request.' };
  }
  // An override is one of the classroom's own letters; the Override column
  // offers only those, and a hand-made request cannot store another.
  if (
    rawLetterGrade &&
    !isLetterOverrideAllowed(
      rawLetterGrade,
      await ClassmojiService.letterGradeMapping.findByClassroomId(classroom.id)
    )
  ) {
    return { error: 'That letter is not on this classroom’s scale.' };
  }

  const target = await studentOfRow(
    request,
    { userId, classroom, role: membership!.role },
    membershipId
  );
  if ('refused' in target) return target.refused;
  const studentId = target.studentId;

  // Authorization binds to `params.class`, but the membership id arrives in the
  // JSON body — so the write is bound to `{ id, classroom_id }` and only counts
  // when it matched exactly one row. Same shape as the page and quiz writes on
  // this branch. An empty string clears the grade, which is how the table's
  // editable cell sends a cleared value.
  const updated = await ClassmojiService.classroomMembership.updateInClassroom(
    membershipId,
    classroom.id,
    { letter_grade: rawLetterGrade ? rawLetterGrade : null },
    { role: 'STUDENT' }
  );

  if (!updated) {
    return { error: 'Student not found.' };
  }

  // Audited only once the write has landed, so a row naming this classroom
  // always describes a change that happened in it — same rule the quiz and page
  // mutations follow. The loader logs a VIEW; this is the surface's only write,
  // and it now has a second role that can reach it.
  await addClassroomAuditLog({
    request,
    classroomId: classroom.id,
    userId,
    role: membership!.role,
    action: 'UPDATE',
    resourceType: 'GRADES',
    resourceId: studentId,
    metadata: {
      tool: 'web:grades.update_letter_grade',
      membership_id: membershipId,
      letter_grade: rawLetterGrade ? rawLetterGrade : null,
    },
  });

  return {
    success: true,
  };
};

/**
 * The student a body's membership id names, read bound to this classroom (a
 * row about a student names them by user id). Nobody sets their own letter or
 * the note about themselves (someone who is both staff and a student here),
 * as nobody waives their own late penalty: that refusal is recorded.
 */
const studentOfRow = async (
  request: Request,
  caller: { userId: string; classroom: { id: string }; role: string },
  membershipId: string
): Promise<{ studentId: string | null } | { refused: { error: string } }> => {
  const studentId = await ClassmojiService.classroomMembership.findUserIdInClassroom(
    membershipId,
    caller.classroom.id
  );
  if (
    studentId !== null &&
    studentId === caller.userId &&
    // A creator may grade their own test student.
    !(await ClassmojiService.classroomMembership.isTestStudent(caller.classroom.id, studentId))
  ) {
    await recordRefusal(request, caller, { tool: 'web:admin.grades', reason: 'self' });
    return { refused: { error: 'You cannot set your own letter or note.' } };
  }
  return { studentId };
};

/**
 * The private staff note on one student (the row's note button), the same
 * note the student report edits. Owner and teacher: this action's gate. The
 * membership id arrives in the body, so the write is bound to this classroom
 * and counts only when it matched a row; an empty note clears it.
 */
const updateStaffNote = async (
  request: Request,
  caller: { userId: string; classroom: { id: string }; role: string },
  data: { membership_id?: unknown; comment?: unknown }
) => {
  const membershipId = typeof data.membership_id === 'string' ? data.membership_id : null;
  // An empty note is legitimate (it clears it), so the type is checked, not truthiness.
  if (!membershipId || typeof data.comment !== 'string') return { error: 'Invalid request.' };
  if (data.comment.length > STAFF_NOTE_MAX_CHARS) {
    return {
      error: `A note can be at most ${STAFF_NOTE_MAX_CHARS.toLocaleString('en-US')} characters.`,
    };
  }
  const comment = data.comment;
  const target = await studentOfRow(request, caller, membershipId);
  if ('refused' in target) return target.refused;

  const updated = await ClassmojiService.classroomMembership.updateInClassroom(
    membershipId,
    caller.classroom.id,
    { comment },
    { role: 'STUDENT' }
  );
  if (!updated) return { error: 'Student not found.' };
  // The note's text is private: the row says who changed it and when, never what it says.
  await addClassroomAuditLog({
    request,
    classroomId: caller.classroom.id,
    userId: caller.userId,
    role: caller.role,
    action: 'UPDATE',
    resourceType: 'GRADES',
    resourceId: target.studentId,
    metadata: {
      tool: 'web:grades.update_comment',
      membership_id: membershipId,
      cleared: comment === '',
    },
  });
  return { success: true, intent: 'update-comment' };
};

/**
 * Release (or hide) every student's final grade at once: the gradebook's
 * Override where set, else its Letter, which students otherwise never see. OWNER only: the gradebook admits teachers, so this intent carries its
 * own owner gate (a refused attempt is audited by the gate).
 */
const setFinalGradesReleased = async (request: Request, classSlug: string, released: unknown) => {
  const gate = await requireClassroomAdmin(request, classSlug, {
    resourceType: 'GRADES',
    action: 'release_final_grades',
  });
  if (typeof released !== 'boolean') {
    return { error: 'Invalid request.' };
  }

  // The settings service records the change on the GRADES row this intent
  // always wrote (none when the setting already had that value).
  await ClassmojiService.classroom.updateSettings(
    gate.classroom.id,
    { final_grades_released: released },
    await auditActor(
      request,
      gate,
      released ? 'web:grades.release_final_grades' : 'web:grades.hide_final_grades'
    ),
    { resourceType: 'GRADES', topLevelFields: ['final_grades_released'] }
  );

  return { success: true, final_grades_released: released };
};

export default Grades;
