import { Button, Input, Select, Tooltip } from 'antd';
import { gitContextFor, gitWeb } from '~/utils/gitWeb';
import dayjs from 'dayjs';
import { Link, useFetcher, useLocation, useNavigate } from 'react-router';
import { useEffect, useMemo, useState } from 'react';

import {
  Avatar,
  avatarSeed,
  Button as ClassmojiButton,
  Panel,
  Pill,
} from '@classmoji/ui-components';
import { ClassmojiService } from '@classmoji/services';
import {
  gitUsername,
  calculateAssignmentGrade,
  calculateGrades,
  calculateLetterGrade,
  gradedItemValue,
  isLetterOverrideAllowed,
  isReleased,
  STAFF_NOTE_MAX_CHARS,
  memberPathKey,
  quizAttemptGrade,
  quizItemEmoji,
  quizPercentageEmoji,
  quizStanding,
  studentsWithoutGit,
  type GradedItem,
  type LetterGradeMappingEntry,
  type OrganizationSettings,
} from '@classmoji/utils';
import {
  BreadcrumbTrail,
  Eyebrow,
  LateOverrideButton,
  QuizLateWaiverButton,
  TextLink,
} from '~/components';
import GradeBadges from '~/components/features/grading/GradeBadges';
import QuizGradeEmoji from '~/components/features/quiz/QuizGradeEmoji';
import Emoji from '~/components/ui/display/Emoji';
import { ASSIGNMENT_TYPE_META } from '~/components/features/assignments/AssignmentsTable';
import { addAuditLog, addClassroomAuditLog, type AuditMetadata } from '~/utils/helpers';
import { requireClassroomStaff, assertClassroomMutationAllowed } from '~/utils/routeAuth.server';
import { canMutate } from '~/utils/mutationRefusal.server';
import { normalizeSchoolId } from '~/utils/schoolId';
import { isLaunchOnlyUser } from '@classmoji/services/launch-only';
import { useGitWeb } from '~/hooks/useGitWeb';
import { lateTileSummary, latePillText, quizScoreNote, repoPointsLost } from './reportLateness';
import type { Route } from './+types/route';
import { recordMutationRefusal, recordRefusal } from '@classmoji/auth/refusal-audit';

/**
 * One student, every assignment: the report a grade appeal or an office-hours
 * visit needs on one page. Replaces the old student drawer's grade table and
 * the grade-comment modal. Grading itself stays on the assignment page; this
 * page links there and only owns the letter override, the staff note and the
 * school id.
 */
export const loader = async ({ request, params }: Route.LoaderArgs) => {
  const classSlug = params.class!;

  const {
    userId: viewerId,
    classroom,
    membership: viewer,
  } = await requireClassroomStaff(request, classSlug, {
    resourceType: 'STUDENT_GRADES_SCREEN',
    action: 'view_student_report',
  });

  // Classroom-scoped, role-pinned, projected: never the global user graph. The
  // segment is a git username or, for a student with none, their user id
  // (`memberPathKey`).
  const enrollment = await ClassmojiService.classroomMembership.findStudentByLoginInClassroom(
    classroom.id,
    params.login!
  );
  if (!enrollment) throw new Response('Student not found', { status: 404 });
  const studentId = enrollment.user.id;
  // A learner an LMS launch enrolled: no git login, and no school id set here.
  const launchOnly = enrollment.user.launch_only;

  const [
    publishedAssignments,
    repoAssignments,
    emojiMappings,
    settingsRow,
    letterGradeMappings,
    tokenBalance,
    quizzesVisible,
    studentTeams,
  ] = await Promise.all([
    ClassmojiService.assignment.listForClassroom(classroom.id, { publishedOnly: true }),
    // Individual repos AND team repos: a team member's submission row hangs
    // off the team's git repo, not off the student.
    ClassmojiService.helper.findAllAssignmentsForStudent(studentId, classSlug),
    // The classroom's scale, read once: repo totals and every quiz emoji.
    ClassmojiService.emojiMapping.findScaleByClassroomId(classroom.id),
    ClassmojiService.classroom.getClassroomSettingsForServer(classroom.id),
    ClassmojiService.letterGradeMapping.findByClassroomId(classroom.id),
    ClassmojiService.token.getBalance(classroom.id, studentId),
    // The predicate the gradebook and the leaderboard use, so this report's
    // total agrees with theirs. A failed lookup errors the page rather than
    // silently dropping quizzes from the total.
    ClassmojiService.entitlement.quizzesVisibleOrThrow(classroom.id),
    // The teams this student is in, in THIS classroom only.
    ClassmojiService.team.findTeamsForStudentInClassroom(classroom.id, studentId),
  ]);

  // Where quizzes are hidden their assignments are no row here, and no attempt
  // is looked up for them.
  const assignments = quizzesVisible
    ? publishedAssignments
    : publishedAssignments.filter(a => a.type !== 'QUIZ');
  // Quizzes whose release date is still ahead: listed with when they open,
  // and not yet counted among the assignments to grade.
  const now = new Date();
  const unopenedQuizIds = assignments
    .filter(a => a.type === 'QUIZ' && !isReleased(a.release_at, now))
    .map(a => a.id);

  // Quiz attempts for this student in one lookup, scored by each quiz's
  // grading strategy through the shared selector (the gradebook's rule); form
  // responses in one grouped lookup below.
  const quizIds = assignments.flatMap(a => (a.type === 'QUIZ' && a.quiz ? [a.quiz.id] : []));
  const hasQuizzes = quizIds.length > 0;
  const handInAssignments = assignments.filter(a => a.type === 'SUBMISSION');
  const hasHandIns = handInAssignments.length > 0;
  const [quizAttempts, gradingStrategies, quizItemsByUser, quizWaived, handInStates] =
    await Promise.all([
      hasQuizzes ? ClassmojiService.quizAttempt.findForUserByQuizIds(studentId, quizIds) : [],
      hasQuizzes
        ? ClassmojiService.quiz.findGradingStrategies(quizIds)
        : ({} as Record<string, string>),
      // This student's quiz and hand-in grade items: what each adds to the
      // total (the late-penalised score, a counted zero, the late hours). A
      // staff member reading their own report as an enrolled student sees
      // only released hand-in grades, as on their dashboard.
      hasQuizzes || hasHandIns
        ? ClassmojiService.assignmentSubmission.loadGradeItems({
            classroomId: classroom.id,
            quizzesVisible,
            userIds: [studentId],
            releasedHandInsOnly: studentId === viewerId,
            // A teammate's report: the viewer's own team's grade only once released.
            viewerId,
          })
        : new Map<string, GradedItem[]>(),
      // The quizzes on which staff waived this student's late penalty (#813):
      // the "Late waived" pill on a finished quiz (scored or not yet) and the
      // shield's state.
      hasQuizzes
        ? ClassmojiService.quizLateWaiver.waivedAssignmentIdsForStudent({
            classroomId: classroom.id,
            studentId,
            assignmentIds: assignments.flatMap(a => (a.type === 'QUIZ' ? [a.id] : [])),
          })
        : new Set<string>(),
      // Whether and when this student handed in each hand-in (no grade: that
      // comes from the items above).
      hasHandIns
        ? ClassmojiService.assignmentSubmission.ownStatesForStudent({
            classroomId: classroom.id,
            studentId,
            assignments: handInAssignments.map(a => ({
              id: a.id,
              student_deadline: a.student_deadline,
            })),
          })
        : new Map(),
    ]);
  const handInStatus: Record<string, { submittedAt: string; lateHours: number }> =
    Object.fromEntries(
      [...handInStates].map(([id, st]) => [
        id,
        { submittedAt: new Date(st.submittedAt).toISOString(), lateHours: st.lateHours },
      ])
    );
  const quizItems: GradedItem[] = (quizItemsByUser.get(studentId) ?? []).map(item => ({
    assignment_id: item.assignment_id,
    module_id: item.module_id,
    weight: item.weight,
    is_extra_credit: item.is_extra_credit,
    grade: item.grade,
    raw_grade: item.raw_grade,
    counts_as_zero: item.counts_as_zero,
    late_hours: item.late_hours,
    counting_raw_percentage: item.counting_raw_percentage,
    // The row's "adjusted" chip (D8), and the emoji staff picked (shown as is when on time).
    counting_adjusted: item.counting_adjusted ?? false,
    counting_adjusted_emoji: item.counting_adjusted_emoji ?? null,
    // The row's "needs remap" chip: an adjustment off the scale (E17).
    counting_orphaned: item.counting_orphaned ?? false,
    // The "Late waived" pill: staff waived this student's quiz late penalty.
    late_waived: item.late_waived ?? false,
  }));
  const quizStatus: Record<
    string,
    // `emoji`: the counting attempt's effective grade as the classroom's
    // emoji; no quiz number leaves the server outside the grade items (E1).
    {
      attempted: boolean;
      completed: boolean;
      /** An attempt is still running (an unfinished legacy one is not). */
      inProgress: boolean;
      /** The counting attempt has a score, shown or not (no grading scale). */
      scored: boolean;
      emoji: string | null;
      adjusted: boolean;
      /** The counting attempt's adjustment left the scale (E17). */
      orphaned: boolean;
    }
  > = {};
  const formStatus: Record<string, { responded: boolean; draft: boolean }> = {};
  // One grouped read for every form assignment (a MANY form can hold several
  // responses per student, so no single row answers this).
  const formIds = assignments.flatMap(a => (a.type === 'FORM' && a.form ? [a.form.id] : []));
  const formResponseStatus = await ClassmojiService.formResponse.responseStatusForUserByFormIds(
    studentId,
    formIds
  );
  await Promise.all(
    assignments.map(async a => {
      if (a.type === 'QUIZ' && a.quiz) {
        const quizId = a.quiz.id;
        const standing = quizStanding(
          quizAttempts.filter(attempt => attempt.quiz_id === quizId),
          gradingStrategies[quizId],
          emojiMappings
        );
        const grade = standing.counting ? quizAttemptGrade(standing.counting, emojiMappings) : null;
        quizStatus[a.id] = {
          attempted: standing.attemptsUsed > 0,
          completed: standing.completed,
          inProgress: standing.inProgress !== null,
          scored: standing.counting !== null,
          emoji: grade?.effective.emoji ?? null,
          adjusted: grade?.adjusted ?? false,
          orphaned: grade?.orphaned ?? false,
        };
      } else if (a.type === 'FORM' && a.form) {
        const status = formResponseStatus.get(a.form.id);
        const responded = status?.submitted ?? false;
        formStatus[a.id] = { responded, draft: !responded && (status?.draft ?? false) };
      }
    })
  );

  await addAuditLog({
    request,
    params,
    action: 'VIEW',
    resourceType: 'STUDENT_GRADES_SCREEN',
    resourceId: String(studentId),
    metadata: { tool: 'web:student.view' },
  });

  return {
    rolePrefix: new URL(request.url).pathname.split('/')[1] || 'admin',
    isOwner: viewer!.role === 'OWNER',
    classroom: {
      slug: classroom.slug,
      gitOrgLogin: classroom.git_organization?.login ?? null,
      git: gitContextFor(classroom),
    },
    student: {
      id: studentId,
      name: enrollment.user.name,
      login: enrollment.user.login,
      school_id: enrollment.user.school_id,
      image: enrollment.user.image,
      launchOnly,
      // Said only where a student needs a git account.
      missingGitAccount: !enrollment.user.login && !launchOnly && !studentsWithoutGit(classroom),
    },
    // Staff who are also enrolled, on their own report: the note about them
    // and their override (staff-only until release) are not theirs to read or
    // set (the action refuses both).
    membership:
      String(studentId) === String(viewerId)
        ? { id: enrollment.id, comment: null, letter_grade: null, isViewer: true }
        : {
            id: enrollment.id,
            comment: enrollment.comment,
            letter_grade: enrollment.letter_grade,
            isViewer: false,
          },
    assignments,
    repoAssignments,
    quizStatus,
    quizItems,
    handInStatus,
    quizWaivedIds: [...quizWaived],
    // The quiz late shield is owner or teacher (this page's gate) where the
    // classroom takes the viewer's changes; api.quizLateWaiver re-checks. Not
    // on the viewer's own report (nobody waives their own penalty), and not
    // for a student who has not accepted their invite yet (the service sets
    // waivers on accepted students only).
    canWaiveQuizLate:
      canMutate(classroom, viewer?.role) &&
      String(studentId) !== String(viewerId) &&
      enrollment.has_accepted_invite === true,
    unopenedQuizIds,
    formStatus,
    emojiMappings,
    settings: { late_penalty_points_per_hour: settingsRow?.late_penalty_points_per_hour ?? 0 },
    // Whether students see the letter below as their final grade.
    finalGradesReleased: settingsRow?.final_grades_released === true,
    letterGradeMappings,
    tokenBalance,
    // Each team with its set, teammates (not the student) and repositories.
    // Logins are the classroom provider's username, as everywhere in a class.
    teams: studentTeams.map(team => ({
      id: team.id,
      name: team.name,
      slug: team.slug,
      teamSets: team.teamSets.map(s => s.name),
      teammates: team.members
        .filter(member => member.id !== studentId)
        .map(member => ({
          id: member.id,
          name: member.name,
          login: gitUsername(member, classroom.git_organization?.provider),
        })),
      repositories: team.repositories,
    })),
  };
};

/**
 * The three things this page owns: the staff note and the letter override
 * (owner and teacher), and the school id (owner only; it lives on the User
 * row, so it is the student's id in every classroom).
 */
export const action = async ({ request, params }: Route.ActionArgs) => {
  const classSlug = params.class!;

  const { userId, classroom, membership } = await requireClassroomStaff(request, classSlug, {
    resourceType: 'STUDENT_GRADES_SCREEN',
    action: 'update_student_report',
  });
  await recordMutationRefusal(
    request,
    { userId, classroom, role: membership?.role },
    'web:admin.students_.$login'
  );
  assertClassroomMutationAllowed({ status: classroom.status, role: membership!.role });

  const body = (await request.json()) as {
    intent?: string;
    comment?: unknown;
    letter_grade?: unknown;
    school_id?: unknown;
  };

  const enrollment = await ClassmojiService.classroomMembership.findStudentByLoginInClassroom(
    classroom.id,
    params.login!
  );
  if (!enrollment) throw new Response('Student not found', { status: 404 });

  // A row about a student names them by user id; the membership the change
  // was written to is kept beside it.
  const audit = (resourceType: 'GRADES', metadata: AuditMetadata) =>
    addClassroomAuditLog({
      request,
      classroomId: classroom.id,
      userId,
      role: membership!.role,
      action: 'UPDATE',
      resourceType,
      resourceId: enrollment.user.id,
      metadata: { ...metadata, membership_id: enrollment.id },
    });

  // Nobody sets their own letter or the note about themselves (someone who is
  // both staff and a student here), as on the gradebook and the MCP.
  const refuseOwnRow = async () => {
    if (String(enrollment.user.id) !== String(userId)) return null;
    // A creator may grade their own test student.
    if (enrollment.is_test_student) return null;
    await recordRefusal(
      request,
      { userId, classroom, role: membership?.role },
      { tool: 'web:admin.students_.$login', reason: 'self' }
    );
    return { error: 'You cannot set your own letter or note.' };
  };

  switch (body.intent) {
    case 'update-comment': {
      const ownRow = await refuseOwnRow();
      if (ownRow) return ownRow;
      // An empty comment clears the note, so the type is checked, not truthiness.
      if (typeof body.comment !== 'string') return { error: 'Invalid request.' };
      if (body.comment.length > STAFF_NOTE_MAX_CHARS) {
        return {
          error: `A note can be at most ${STAFF_NOTE_MAX_CHARS.toLocaleString('en-US')} characters.`,
        };
      }
      const updated = await ClassmojiService.classroomMembership.updateInClassroom(
        enrollment.id,
        classroom.id,
        { comment: body.comment }
      );
      if (!updated) return { error: 'Student not found.' };
      // The note's text is private; the audit says who changed it and when.
      await audit('GRADES', { tool: 'web:student.update_comment', cleared: body.comment === '' });
      return { ok: true, intent: body.intent };
    }
    case 'update-letter-grade': {
      const ownRow = await refuseOwnRow();
      if (ownRow) return ownRow;
      const raw = body.letter_grade;
      if (raw !== null && raw !== undefined && typeof raw !== 'string') {
        return { error: 'Invalid request.' };
      }
      const letter = raw ? String(raw) : null;
      // One of the classroom's own letters, as on the gradebook's Override column.
      if (
        letter &&
        !isLetterOverrideAllowed(
          letter,
          await ClassmojiService.letterGradeMapping.findByClassroomId(classroom.id)
        )
      ) {
        return { error: 'That letter is not on this classroom’s scale.' };
      }
      const updated = await ClassmojiService.classroomMembership.updateInClassroom(
        enrollment.id,
        classroom.id,
        { letter_grade: letter }
      );
      if (!updated) return { error: 'Student not found.' };
      await audit('GRADES', { tool: 'web:student.update_letter_grade', letter_grade: letter });
      return { ok: true, intent: body.intent };
    }
    case 'update-school-id': {
      if (membership!.role !== 'OWNER') {
        await recordRefusal(
          request,
          { userId, classroom, role: membership?.role },
          { tool: 'web:admin.students_.$login', reason: 'role' }
        );
        throw new Response('Only the owner can change a school id', { status: 403 });
      }
      const schoolId = normalizeSchoolId(body.school_id);
      if (schoolId === undefined) return { error: 'School ID must be 64 characters or fewer.' };
      // A school id belongs to the account, not to this classroom, and an
      // account an LMS launch made is shared by every course that launches
      // it: no one classroom's owner sets it.
      if (await isLaunchOnlyUser(enrollment.user.id)) {
        return {
          error:
            'This student opens the class from an LMS course, so their school ID can’t be set here.',
        };
      }
      await ClassmojiService.user.update(enrollment.user.id, { school_id: schoolId });
      await addAuditLog({
        request,
        params,
        action: 'UPDATE',
        resourceType: 'STUDENT_ROSTER',
        resourceId: String(enrollment.user.id),
        metadata: { tool: 'web:student.update_school_id', field: 'school_id' },
      });
      return { ok: true, intent: body.intent };
    }
    default:
      return { error: 'Unknown action.' };
  }
};

type LoaderData = Route.ComponentProps['loaderData'];
/**
 * A submission row plus the fields the Prisma client extension computes at
 * read time (late hours, missing-after-deadline), which the generated type
 * does not carry.
 */
type RepoAssignment = LoaderData['repoAssignments'][number] & {
  is_late?: boolean;
  is_late_override: boolean;
  num_late_hours?: number;
  extension_hours?: number;
  should_be_zero?: boolean;
};
type Assignment = LoaderData['assignments'][number];

const fmt = (value: string | Date | null | undefined, withTime = false) =>
  value ? dayjs(value).format(withTime ? 'MMM D, h:mm A' : 'MMM D') : null;

const Tile = ({ label, children }: { label: string; children: React.ReactNode }) => (
  <Panel className="px-4 py-3 flex flex-col gap-1">
    <span className="text-xs font-medium text-ink-3">{label}</span>
    <div className="text-xl font-bold text-ink-1 tabular-nums">{children}</div>
  </Panel>
);

/** School id, editable in place by the owner. */
const SchoolIdField = ({ value, editable }: { value: string | null; editable: boolean }) => {
  const fetcher = useFetcher<{ ok?: boolean; error?: string }>();
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(value ?? '');
  useEffect(() => {
    if (fetcher.state === 'idle' && fetcher.data?.ok) setEditing(false);
  }, [fetcher.state, fetcher.data]);
  const save = () =>
    fetcher.submit(
      { intent: 'update-school-id', school_id: draft },
      { method: 'POST', encType: 'application/json' }
    );
  if (!editing) {
    return (
      <span className="inline-flex items-center gap-1.5">
        <span>{value ? `ID ${value}` : 'No school ID'}</span>
        {editable && (
          <TextLink
            className="text-xs"
            onClick={() => {
              setDraft(value ?? '');
              setEditing(true);
            }}
          >
            Edit
          </TextLink>
        )}
      </span>
    );
  }
  return (
    <span className="inline-flex items-center gap-1.5">
      <Input
        size="small"
        autoFocus
        maxLength={64}
        placeholder="School ID"
        value={draft}
        onChange={e => setDraft(e.target.value)}
        onPressEnter={save}
        status={fetcher.data?.error ? 'error' : undefined}
        className="w-40"
      />
      <Button size="small" type="primary" onClick={save} loading={fetcher.state !== 'idle'}>
        Save
      </Button>
      <ClassmojiButton variant="ghost" className="btn-sm" onClick={() => setEditing(false)}>
        Cancel
      </ClassmojiButton>
      {fetcher.data?.error && <span className="text-xs text-red-500">{fetcher.data.error}</span>}
    </span>
  );
};

const StudentReport = ({ loaderData }: Route.ComponentProps) => {
  const web = useGitWeb();
  const {
    rolePrefix,
    isOwner,
    classroom,
    student,
    membership,
    assignments,
    repoAssignments: repoAssignmentRows,
    quizStatus,
    quizItems,
    handInStatus,
    quizWaivedIds,
    canWaiveQuizLate,
    unopenedQuizIds,
    formStatus,
    emojiMappings,
    settings,
    finalGradesReleased,
    letterGradeMappings,
    tokenBalance,
    teams,
  } = loaderData;
  const identity = student.login
    ? `@${student.login}`
    : student.launchOnly
      ? 'Joins from an LMS course'
      : student.missingGitAccount
        ? 'No git account'
        : null;
  const repoAssignments = repoAssignmentRows as RepoAssignment[];
  const navigate = useNavigate();
  const { pathname } = useLocation();
  const noteFetcher = useFetcher<{ ok?: boolean; error?: string }>();
  const letterFetcher = useFetcher<{ ok?: boolean; error?: string }>();
  const [note, setNote] = useState(membership.comment ?? '');

  const mappings = emojiMappings as Record<string, number>;
  const orgSettings = settings as OrganizationSettings;
  const letters = letterGradeMappings as LetterGradeMappingEntry[];
  const base = `/${rolePrefix}/${classroom.slug}`;

  // Repo submissions keyed by assignment; grouped by git repo for the totals.
  const byAssignment = useMemo(() => {
    const map: Record<string, RepoAssignment> = {};
    for (const ra of repoAssignments) map[ra.assignment_id] = ra;
    return map;
  }, [repoAssignments]);

  const totals = useMemo(() => {
    const repos: Record<string, { repository: { type?: string }; assignments: RepoAssignment[] }> =
      {};
    for (const ra of repoAssignments) {
      const key = ra.git_repo.id;
      repos[key] ??= { repository: { type: ra.git_repo.repository?.type }, assignments: [] };
      repos[key].assignments.push(ra);
    }
    return calculateGrades(
      Object.values(repos) as Parameters<typeof calculateGrades>[0],
      mappings,
      orgSettings,
      letters,
      quizItems
    );
  }, [repoAssignments, mappings, orgSettings, letters, quizItems]);

  const quizItemByAssignment = useMemo(
    () => new Map(quizItems.map(item => [item.assignment_id, item])),
    [quizItems]
  );
  // A quiz is graded once it has a value in the total: a score or a counted 0.
  const gradedQuizItems = quizItems.filter(item => gradedItemValue(item) !== null);
  const gradedWeight =
    repoAssignments
      .filter(ra => (ra.grades?.length ?? 0) > 0 && !ra.assignment.is_extra_credit)
      .reduce((sum, ra) => sum + ra.assignment.weight, 0) +
    gradedQuizItems
      .filter(item => !item.is_extra_credit)
      .reduce((sum, item) => sum + item.weight, 0);
  const gradedCount =
    repoAssignments.filter(ra => (ra.grades?.length ?? 0) > 0).length + gradedQuizItems.length;
  // A quiz that has not opened yet is nothing to grade so far.
  const unopened = new Set(unopenedQuizIds);
  const quizWaived = new Set(quizWaivedIds);
  const gradableCount = assignments.filter(
    a =>
      a.type === 'REPO' ||
      (a.type === 'QUIZ' && !unopened.has(a.id)) ||
      (a.type === 'SUBMISSION' && isReleased(a.release_at, new Date()))
  ).length;
  // The header's Late tile: late repo submissions and quizzes, their hours,
  // and the points the penalty took from the repo submissions only (E1).
  const {
    count: lateCount,
    hours: lateHours,
    pointsLost: latePointsLost,
  } = lateTileSummary(repoAssignments, quizItems, ra => repoPointsLost(ra, mappings, orgSettings));

  const computedLetter =
    totals.finalNumericGrade >= 0 ? calculateLetterGrade(totals.finalNumericGrade, letters) : null;
  // No letter cutoffs configured means no letter to show, not an F.
  const shownLetter = letters.length > 0 ? (membership.letter_grade ?? computedLetter) : null;

  // Grouped by module, in the course's module order, so the report reads the
  // way the course is organised rather than by what kind of thing each
  // assignment is. Inside a module, items come in the order they were created.
  const sections = useMemo(() => {
    const byCreated = (x: Assignment, y: Assignment) =>
      new Date(x.created_at).getTime() - new Date(y.created_at).getTime() ||
      x.title.localeCompare(y.title);
    const groups = new Map<
      string,
      { key: string; title: string; position: number; items: Assignment[] }
    >();
    for (const a of assignments) {
      const group = groups.get(a.module.id) ?? {
        key: a.module.id,
        title: a.module.title,
        position: a.module.position ?? 0,
        items: [],
      };
      group.items.push(a);
      groups.set(a.module.id, group);
    }
    return [...groups.values()]
      .sort((g, h) => g.position - h.position || g.title.localeCompare(h.title))
      .map(g => ({ ...g, items: [...g.items].sort(byCreated) }));
  }, [assignments]);

  const saveNote = () =>
    noteFetcher.submit(
      { intent: 'update-comment', comment: note },
      { method: 'POST', encType: 'application/json' }
    );
  const saveLetter = (value: string) =>
    letterFetcher.submit(
      { intent: 'update-letter-grade', letter_grade: value === '' ? null : value },
      { method: 'POST', encType: 'application/json' }
    );

  const renderLine = (a: Assignment) => {
    const meta = ASSIGNMENT_TYPE_META[a.type];
    const Icon = meta?.icon;
    const due = fmt(a.student_deadline);
    const parts: string[] = [];
    if (a.type === 'REPO') parts.push(a.submission_mode === 'REPO' ? 'push' : web.terms.issue);
    parts.push(`${a.weight}%${a.is_extra_credit ? ' extra credit' : ''}`);
    if (due) parts.push(`due ${due}`);

    let status: React.ReactNode = null;
    let actions: React.ReactNode = null;
    let grade: React.ReactNode = <span className="text-sm text-ink-3">–</span>;
    let view: React.ReactNode = null;
    let href = `${base}/assignments/${a.id}`;

    if (a.type === 'REPO') {
      const ra = byAssignment[a.id];
      if (!ra) {
        // A student with no git login on this classroom's provider can't get one.
        status = student.login ? (
          <Pill hue="neutral">No {web.terms.repo} yet</Pill>
        ) : (
          <Pill hue="neutral">Needs a Github or Gitlab account</Pill>
        );
      } else {
        const submitted = ra.status === 'CLOSED';
        const graded = (ra.grades?.length ?? 0) > 0;
        const late = ra.is_late && !ra.is_late_override;
        if (!submitted)
          status = ra.should_be_zero ? (
            <Pill hue="rose">Missing</Pill>
          ) : (
            // Honey everywhere "Not submitted" shows — see RepositoryAssignmentStatus.tsx,
            // SubmissionPanel.tsx and CourseworkTags.tsx's same convention.
            <Pill hue="honey">Not submitted</Pill>
          );
        else if (late)
          status = (
            <Pill hue="amber">
              {latePillText(ra.num_late_hours ?? 0, repoPointsLost(ra, mappings, orgSettings))}
            </Pill>
          );
        else if (ra.is_late_override)
          // Orchid — the same hue as the quiz system's LateWaivedChip.
          status = <Pill hue="orchid">Late waived</Pill>;
        else status = <Pill hue="mint">Submitted {fmt(ra.closed_at) ?? ''}</Pill>;
        if (submitted && !graded)
          status = (
            <span className="inline-flex gap-1.5">
              {status}
              <Pill hue="indigo">To grade</Pill>
            </span>
          );

        const numeric = calculateAssignmentGrade(ra, mappings, orgSettings);
        const raw = calculateAssignmentGrade(ra, mappings, orgSettings, false);
        grade = (
          <div className="flex items-center gap-3">
            <GradeBadges
              grades={ra.grades}
              emojiMappings={emojiMappings as Record<string, unknown>}
            />
            {numeric !== null && (
              <Tooltip
                title={
                  raw !== null && raw !== numeric ? `${raw} before the late penalty` : undefined
                }
              >
                <span className="inline-flex items-center justify-center min-w-9 h-8 px-2 rounded-lg bg-[#6c8fae] text-white text-sm font-bold tabular-nums">
                  {Math.round(numeric * 10) / 10}
                </span>
              </Tooltip>
            )}
          </div>
        );
        const repoWeb = gitWeb(classroom.git);
        const repoUrl = classroom.gitOrgLogin
          ? ra.provider_issue_number
            ? repoWeb.issue(ra.git_repo.name, ra.provider_issue_number)
            : repoWeb.repo(ra.git_repo.name)
          : null;
        actions = (
          <div className="flex items-center gap-2">
            {(ra.is_late || ra.is_late_override) && (
              <LateOverrideButton
                repositoryAssignment={
                  ra as unknown as Parameters<typeof LateOverrideButton>[0]['repositoryAssignment']
                }
              />
            )}
            {submitted && !graded && (
              <TextLink to={`${base}/assignments/${a.id}`} className="text-xs" important>
                Grade now
              </TextLink>
            )}
          </div>
        );
        view = repoUrl ? (
          <a
            href={repoUrl}
            target="_blank"
            rel="noreferrer"
            className="inline-flex items-center h-7 px-2.5 rounded-md ring-1 ring-line bg-panel text-xs font-medium text-ink-2 hover:text-ink-1 hover:bg-panel-hover"
          >
            View
          </a>
        ) : null;
      }
    } else if (a.type === 'QUIZ') {
      const q = quizStatus[a.id];
      const item = quizItemByAssignment.get(a.id);
      const value = item ? gradedItemValue(item) : null;
      href = a.quiz ? `${base}/quizzes/${a.quiz.id}` : href;
      const waived = quizWaived.has(a.id) || item?.late_waived === true;
      if (item?.counts_as_zero) {
        // Counts 0, whether or not an attempt is still running.
        status = <Pill hue="rose">Missing</Pill>;
      } else if (item && item.late_hours > 0) {
        // Hours only: the points a quiz lost are a number, and quiz grades
        // show as emoji (E1).
        status = <Pill hue="amber">{latePillText(item.late_hours, 0)}</Pill>;
      } else if (waived && q?.completed) {
        // As a waived repo submission reads in place of "Submitted" — same
        // Orchid as the quiz system's LateWaivedChip.
        status = <Pill hue="orchid">Late waived</Pill>;
      } else if (!item && unopened.has(a.id)) {
        // Indigo, matching CourseworkStatusPill's SCHEDULED.
        status = <Pill hue="indigo">Opens {fmt(a.release_at) ?? ''}</Pill>;
      } else {
        status = !q?.attempted ? (
          <Pill hue="neutral">Not attempted</Pill>
        ) : q.completed ? (
          <Pill hue="mint">Completed</Pill>
        ) : q.inProgress ? (
          <Pill hue="indigo">In progress</Pill>
        ) : (
          // Only unfinished attempts from the retired ai-agent runtime.
          <Pill hue="neutral">Not finished</Pill>
        );
      }
      // The late shield (#813): offered where the counting attempt is late,
      // and wherever it is already waived (to restore it). Never on a Missing
      // or not-attempted row: there is no late penalty to waive.
      const lateNow = (item?.late_hours ?? 0) > 0;
      if (canWaiveQuizLate && (waived || lateNow)) {
        actions = (
          <QuizLateWaiverButton
            assignmentId={a.id}
            studentId={student.id}
            waived={waived}
            visible={lateNow}
          />
        );
      }
      if (item && value !== null) {
        // What the total counts (the late-penalised score, or the counted 0)
        // as the classroom's emoji, with the adjusted chip (D8). The note
        // shows the counting attempt's own grade before the penalty.
        const shown = quizItemEmoji(item, value, mappings);
        const beforePenalty = quizScoreNote(item, value)
          ? quizPercentageEmoji(item.counting_raw_percentage, mappings)
          : null;
        grade = (
          <Tooltip
            title={
              beforePenalty && beforePenalty !== shown ? (
                <span className="inline-flex items-center gap-1">
                  <Emoji emoji={beforePenalty} /> before the late penalty
                </span>
              ) : undefined
            }
          >
            <span className="inline-flex">
              <QuizGradeEmoji
                emoji={shown}
                adjusted={item.counting_adjusted === true}
                orphaned={item.counting_orphaned === true}
                size="md"
              />
            </span>
          </Tooltip>
        );
      } else if (q?.emoji) {
        grade = (
          <QuizGradeEmoji emoji={q.emoji} adjusted={q.adjusted} orphaned={q.orphaned} size="md" />
        );
      }
    } else if (a.type === 'SUBMISSION') {
      // A hand-in: its grade item (what the total counts) and whether it was
      // handed in, linking to the hand-in grading screen.
      const h = handInStatus[a.id];
      const item = quizItemByAssignment.get(a.id);
      const value = item ? gradedItemValue(item) : null;
      href = `${base}/handins/${a.id}`;
      if (item?.counts_as_zero) status = <Pill hue="rose">Missing</Pill>;
      else if (h && h.lateHours > 0)
        status = <Pill hue="amber">{latePillText(h.lateHours, 0)}</Pill>;
      else if (h) status = <Pill hue="mint">Submitted</Pill>;
      else if (!isReleased(a.release_at, new Date()))
        status = <Pill hue="neutral">Opens {fmt(a.release_at) ?? ''}</Pill>;
      else status = <Pill hue="honey">Not submitted</Pill>;
      if (item && value !== null) {
        grade = (
          <QuizGradeEmoji
            emoji={quizItemEmoji({ ...item, counting_adjusted: true }, value, mappings)}
            size="md"
          />
        );
      } else if (h) {
        grade = <span className="text-sm text-ink-3">To grade</span>;
      }
    } else if (a.type === 'FORM') {
      const f = formStatus[a.id];
      href = `${base}/forms${a.form?.slug ? `/${encodeURIComponent(a.form.slug)}` : ''}`;
      status = f?.responded ? (
        <Pill hue="mint">Responded</Pill>
      ) : f?.draft ? (
        // Honey — matches Draft/started-not-submitted everywhere else.
        <Pill hue="honey">Draft</Pill>
      ) : (
        <Pill hue="neutral">No response</Pill>
      );
    }

    return (
      <li
        key={a.id}
        // Fixed grid tracks so the status, grade and view columns sit at the
        // same x on every row; in a flex row the title column shrank by however
        // much the right side needed, and the pills drifted.
        className="grid grid-cols-[18px_minmax(0,1fr)_16rem_auto_10rem_3.5rem] items-center gap-4 px-4 py-3 rounded-xl bg-panel ring-1 ring-line"
      >
        {Icon ? <Icon size={18} className="text-ink-3" /> : <span />}
        <div className="flex flex-col gap-0.5 min-w-0">
          <Link
            to={href}
            className="font-semibold text-ink-1 truncate hover:underline underline-offset-2"
          >
            {a.title}
          </Link>
          <span className="text-xs text-ink-3 truncate">{parts.join(' · ')}</span>
        </div>
        <div>{status}</div>
        <div className="flex justify-end">{actions}</div>
        <div className="flex justify-end">{grade}</div>
        <div className="flex justify-end">{view}</div>
      </li>
    );
  };

  return (
    <div className="min-h-full relative">
      <BreadcrumbTrail
        onBack={() => navigate(-1)}
        backLabel="Back"
        items={[
          { key: 'grades', label: 'Grades', to: `${base}/grades` },
          { key: 'current', label: student.name ?? student.login ?? 'Student' },
        ]}
      />

      <div className="flex items-center gap-4 mb-4 flex-wrap">
        <Avatar
          image={student.image}
          name={student.name}
          login={student.login}
          seed={avatarSeed(student)}
          size={48}
          ringClassName="ring-1 ring-line"
        />
        <div className="min-w-0">
          <h1 className="text-2xl font-bold text-ink-1 truncate">
            {student.name ?? student.login ?? 'Unnamed student'}
          </h1>
          <div className="flex items-center gap-2 text-sm text-ink-3 flex-wrap">
            {identity && (
              <>
                <span>{identity}</span>
                <span>·</span>
              </>
            )}
            <SchoolIdField
              value={student.school_id ?? null}
              editable={isOwner && !student.launchOnly}
            />
            <span>·</span>
            <span>
              {tokenBalance} Extension Tokens
              {tokenBalance < 10 && <span className="ml-1 text-red-500">(low)</span>}
            </span>
          </div>
        </div>
      </div>

      <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 mb-5">
        <Tile label="Total">
          {totals.finalNumericGrade >= 0 ? (
            <>
              {Math.round(totals.finalNumericGrade * 10) / 10}
              {shownLetter && (
                <Pill hue="mint" className="align-middle ml-2.5">
                  {shownLetter}
                </Pill>
              )}
            </>
          ) : (
            <span className="text-ink-3">No grades yet</span>
          )}
          {totals.rawNumericGrade >= 0 && totals.rawNumericGrade !== totals.finalNumericGrade && (
            <div className="text-xs font-medium text-ink-3">
              {Math.round(totals.rawNumericGrade * 10) / 10} before late penalties
            </div>
          )}
        </Tile>
        <Tile label="Graded so far">
          {gradedCount}{' '}
          <span className="text-sm font-medium text-ink-3">
            of {gradableCount} · {Math.round(gradedWeight)}% weight
          </span>
        </Tile>
        <Tile label="Late">
          <span className={lateCount ? 'text-amber-600 dark:text-amber-400' : undefined}>
            {lateCount}
          </span>{' '}
          {lateCount > 0 && (
            <span className="text-sm font-medium text-ink-3">
              · {lateHours}h{latePointsLost > 0 ? `, −${latePointsLost} pts` : ''}
            </span>
          )}
        </Tile>
        {!membership.isViewer && (
          <Panel className="px-4 py-3 flex flex-col gap-1">
            <label htmlFor="letter-override" className="text-xs font-medium text-ink-3">
              Final letter override
            </label>
            <Select
              id="letter-override"
              size="small"
              value={membership.letter_grade ?? ''}
              onChange={saveLetter}
              loading={letterFetcher.state !== 'idle'}
              options={[
                {
                  value: '',
                  label:
                    letters.length > 0 && computedLetter
                      ? `Computed (${computedLetter})`
                      : 'Computed',
                },
                ...letters.map(l => ({ value: l.letter_grade, label: l.letter_grade })),
              ]}
            />
            <span className="text-[11px] text-ink-3">
              {finalGradesReleased
                ? 'Students see this as their final grade'
                : 'Hidden from students until final grades are released'}
            </span>
          </Panel>
        )}
      </div>

      <div
        className={`grid grid-cols-1 gap-5 lg:items-start ${teams.length > 0 ? 'lg:grid-cols-[minmax(0,1fr)_18rem]' : ''}`}
      >
        {/* The teams this student is in, beside the assignments (above them on
            narrow screens). No card when they are in none. */}
        {teams.length > 0 && (
          <Panel
            as="aside"
            aria-labelledby="teams-heading"
            className="px-4 py-3 flex flex-col gap-3 lg:order-last lg:mt-8"
          >
            <Eyebrow as="h2" id="teams-heading">
              Teams
            </Eyebrow>
            {teams.map((team, i) => (
              <div
                key={team.id}
                className={`flex flex-col gap-1 min-w-0 ${i > 0 ? 'border-t border-line pt-3' : ''}`}
              >
                <div className="text-sm">
                  <span className="font-semibold text-ink-1">{team.name}</span>
                  {team.teamSets.map(set => (
                    <span key={set} className="text-xs text-indigo-ink">
                      {' '}
                      · {set}
                    </span>
                  ))}
                </div>
                {team.teammates.length > 0 && (
                  <div className="text-sm text-ink-2">
                    {team.teammates.map((mate, j) => (
                      <span key={mate.id}>
                        {j > 0 && ', '}
                        <Link
                          to={`${base}/students/${memberPathKey(mate)}`}
                          className="!text-ink-2 hover:!text-ink-1 hover:underline"
                        >
                          {mate.name ?? mate.login ?? 'Unnamed'}
                        </Link>
                      </span>
                    ))}
                  </div>
                )}
                {team.repositories.map(repo =>
                  classroom.gitOrgLogin ? (
                    <TextLink
                      key={repo.name}
                      href={gitWeb(classroom.git).repo(repo.name)}
                      target="_blank"
                      rel="noreferrer"
                      title={repo.title ?? undefined}
                      className="text-sm truncate"
                      important
                    >
                      {repo.name} ↗
                    </TextLink>
                  ) : (
                    <span key={repo.name} className="text-sm text-ink-2 truncate">
                      {repo.name}
                    </span>
                  )
                )}
              </div>
            ))}
          </Panel>
        )}

        <div className="min-w-0">
          <div className="flex flex-col gap-2 mb-5">
            {sections.length === 0 && (
              <div className="text-center py-12 text-ink-3">
                <div className="font-medium">No published assignments yet</div>
              </div>
            )}
            {sections.map(section => (
              <div key={section.key} className="flex flex-col gap-2">
                <Eyebrow as="h2" className="pt-3 pb-1">
                  {section.title}
                </Eyebrow>
                <ul className="flex flex-col gap-2">{section.items.map(renderLine)}</ul>
              </div>
            ))}
          </div>

          {!membership.isViewer && (
            <Panel className="px-4 py-3 flex flex-col gap-2">
              <label htmlFor="staff-note" className="text-xs font-semibold text-ink-3">
                Private note (staff only)
              </label>
              <Input.TextArea
                id="staff-note"
                rows={3}
                maxLength={STAFF_NOTE_MAX_CHARS}
                value={note}
                onChange={e => setNote(e.target.value)}
                placeholder="Extensions agreed, conversations had, anything the next grader should know."
              />
              <div className="flex items-center gap-3">
                <Button
                  type="primary"
                  size="small"
                  onClick={saveNote}
                  loading={noteFetcher.state !== 'idle'}
                  disabled={note === (membership.comment ?? '')}
                >
                  Save note
                </Button>
                {noteFetcher.data?.ok && noteFetcher.state === 'idle' && (
                  <span className="text-xs text-ink-3">Saved</span>
                )}
                {noteFetcher.data?.error && (
                  <span className="text-xs text-red-500">{noteFetcher.data.error}</span>
                )}
                <span className="flex-1" />
                <span className="text-xs text-ink-3">
                  {pathname.startsWith('/teacher')
                    ? 'Teachers and the owner see this.'
                    : 'Only owners and teachers see this.'}
                </span>
              </div>
            </Panel>
          )}
        </div>
      </div>
    </div>
  );
};

export default StudentReport;
