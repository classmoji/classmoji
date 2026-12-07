import { findTeamsByUserId } from './teamMembership.service.ts';
import { findMany as findRepositories, realRosterRepoWhere } from './gitRepo.service.ts';
import { findByClassroomId as findEmojiMappingsByClassroomId } from './emojiMapping.service.ts';
import { findRepositoriesPerStudent } from './user.service.ts';
import * as classroomService from './classroom.service.ts';
import * as assignmentService from './assignment.service.ts';
import * as gitRepoAssignmentService from './gitRepoAssignment.service.ts';
import * as gitRepoAssignmentGraderService from './gitRepoAssignmentGrader.service.ts';
import { quizzesVisibleOrThrow } from './entitlement.service.ts';
import { loadQuizGradeItems } from './quizGradeItems.service.ts';
import { loadHandInGradeItems } from './assignmentSubmission.service.ts';
import { findByClassroomId as findLetterGradeMappingsByClassroomId } from './letterGradeMapping.service.ts';

import getPrisma from '@classmoji/database';
import {
  calculateStudentFinalGrade,
  estimateStudentGrade,
  finalStudentGrade,
} from '@classmoji/utils';
import type {
  OrganizationSettings,
  GitRepo,
  ReleasableGitRepoAssignment,
  StudentGradeSummary,
} from '@classmoji/utils';

// Re-export grader progress function for convenience
export const findAssignmentGradersProgress = gitRepoAssignmentGraderService.findGradersProgress;

export const findTeamRepositoriesForStudent = async (userId: string, classroomSlug: string) => {
  const teams = await findTeamsByUserId(userId);
  const gitRepos = [];

  for (const team of teams) {
    const teamRepos = await findRepositories({
      team_id: team.team_id,
      classroom: { slug: classroomSlug },
    });

    gitRepos.push(...teamRepos);
  }

  return gitRepos;
};

export const findTeamAssignmentsForStudent = async (userId: string, classroomSlug: string) => {
  const teams = await findTeamsByUserId(userId);
  const repoAssignments = [];

  for (const team of teams) {
    const teamAssignments = await gitRepoAssignmentService.findForUser({
      git_repo: {
        team_id: team.team_id,
        classroom: { slug: classroomSlug },
      },
    });
    repoAssignments.push(...teamAssignments);
  }

  return repoAssignments;
};

export const findAllAssignmentsForStudent = async (userId: string, classroomSlug: string) => {
  const studentAssignments = await gitRepoAssignmentService.findForUser({
    git_repo: {
      student_id: userId,
      classroom: { slug: classroomSlug },
    },
  });

  const teamAssignments = await findTeamAssignmentsForStudent(userId, classroomSlug);
  const allAssignments = [...studentAssignments, ...teamAssignments];

  return allAssignments;
};

/**
 * The student's submissions in a classroom, individual and team, as the
 * "new regrade request" form lists them: id and assignment title only. Same
 * rows and order as `findAllAssignmentsForStudent`.
 */
export const findRegradeOptionsForStudent = async (userId: string, classroomSlug: string) => {
  const own = await gitRepoAssignmentService.findRegradeOptions({
    git_repo: { student_id: userId, classroom: { slug: classroomSlug } },
  });

  const teams = await findTeamsByUserId(userId);
  const fromTeams = [];
  for (const team of teams) {
    fromTeams.push(
      ...(await gitRepoAssignmentService.findRegradeOptions({
        git_repo: { team_id: team.team_id, classroom: { slug: classroomSlug } },
      }))
    );
  }

  return [...own, ...fromTeams];
};

/** Per-assignment grading progress, removed and test students left out (realRosterRepoWhere, #927). */
export const findClassroomGradingProgressPerAssignment = async (classroomId: string) => {
  let numberOfAssignments = await getPrisma().gitRepoAssignment.groupBy({
    where: {
      git_repo: realRosterRepoWhere(classroomId),
      assignment: {
        module: { classroom_id: classroomId },
        is_extra_credit: false,
      },
    },
    by: ['assignment_id'],
    _count: true,
  });

  const numExtraCreditAssignments = await getPrisma().gitRepoAssignment.groupBy({
    where: {
      git_repo: realRosterRepoWhere(classroomId),
      status: 'CLOSED',
      assignment: {
        module: { classroom_id: classroomId },
        is_extra_credit: true,
      },
    },
    by: ['assignment_id'],
    _count: true,
  });

  numberOfAssignments = [...numberOfAssignments, ...numExtraCreditAssignments];

  let gradedAssignments = await getPrisma().gitRepoAssignment.groupBy({
    where: {
      git_repo: realRosterRepoWhere(classroomId),
      assignment: {
        module: { classroom_id: classroomId },
        is_extra_credit: false,
      },
      grades: {
        some: {},
      },
    },
    by: ['assignment_id'],
    _count: true,
  });

  const extraCreditGradedAssignments = await getPrisma().gitRepoAssignment.groupBy({
    where: {
      git_repo: realRosterRepoWhere(classroomId),
      status: 'CLOSED',
      assignment: {
        module: { classroom_id: classroomId },
        is_extra_credit: true,
      },
      grades: {
        some: {},
      },
    },
    by: ['assignment_id'],
    _count: true,
  });

  gradedAssignments = [...gradedAssignments, ...extraCreditGradedAssignments];

  // find percentage of graded assignments for each assignment
  const progressPerAssignment = numberOfAssignments.reduce(
    (acc: Record<string, number>, assignment) => {
      const numGraded = gradedAssignments.find(
        i => i.assignment_id === assignment.assignment_id
      )?._count;
      acc[assignment.assignment_id] = ((numGraded ?? 0) / assignment._count) * 100 || 0;
      return acc;
    },
    {}
  );

  const classroomAssignments = await assignmentService.findByClassroomId(classroomId);

  const progress = [];

  for (const assignment of classroomAssignments) {
    if (progressPerAssignment[assignment.id] !== undefined) {
      progress.push({
        ...assignment,
        progress: progressPerAssignment[assignment.id],
      });
    }
  }

  progress.sort((a, b) => new Date(a.created_at).getTime() - new Date(b.created_at).getTime());

  return progress;
};

/**
 * Every student's course grade, lowest first. Quiz assignments count through
 * their grade items, under the same quiz visibility the classroom's pages use
 * (`quizzesVisibleOrThrow`), resolved here so every caller (owner dashboard,
 * MCP leaderboard resource and tool) agrees with the gradebook. A failed
 * visibility lookup throws rather than dropping quizzes from the totals.
 * `viewerId` (the staff member reading it): their own hand-ins count only
 * once released, as the gradebook counts them (`withholdsOwnFeedback`).
 */
export const calculateClassLeaderboard = async (
  classroomSlug: string,
  { viewerId }: { viewerId?: string } = {}
) => {
  const classroom = await classroomService.findBySlug(classroomSlug);

  if (!classroom) {
    throw new Response('Classroom not found', { status: 404 });
  }

  const emojiMappings = await findEmojiMappingsByClassroomId(classroom.id);
  // Real students only: the test student is not ranked.
  const students = await findRepositoriesPerStudent(classroom, {
    realOnly: true,
  });

  const settings = await classroomService.getClassroomSettingsForServer(classroom.id);

  // One batched read for the whole roster.
  const quizzesVisible = await quizzesVisibleOrThrow(classroom.id);
  const [quizItems, handInItems] = await Promise.all([
    loadQuizGradeItems({ classroomId: classroom.id, quizzesVisible }),
    loadHandInGradeItems({ classroomId: classroom.id, viewerId }),
  ]);

  const grades: Array<{
    id: string;
    name: string | null;
    grade: number;
    avatar_url: string | null;
    login: string | null;
  }> = [];

  students.forEach(student => {
    const grade = calculateStudentFinalGrade(
      student.git_repos as GitRepo[],
      emojiMappings as Record<string, number>,
      settings as OrganizationSettings,
      true,
      true,
      [...(quizItems.get(student.id) ?? []), ...(handInItems.get(student.id) ?? [])]
    );

    grades.push({
      id: student.id,
      name: student.name ?? null,
      grade,
      // `image` is the User column; `avatar_url` is the name the view layer
      // uses. Reading `avatar_url` off the row left every leaderboard entry
      // without an avatar.
      avatar_url: student.image ?? null,
      login: student.login ?? null,
    });
  });

  grades.sort((a, b) => a.grade - b.grade);

  return grades;
};

/** The classroom settings that decide which grade line a student is shown. */
export interface GradeSummarySettings {
  show_grades_to_students?: boolean | null;
  final_grades_released?: boolean | null;
  late_penalty_points_per_hour?: number | null;
}

/**
 * Whether a viewer is shown a grade line at all: a STUDENT, in a classroom
 * whose owner released final grades or turned on the estimate. The student
 * dashboard and MCP `my_grades` both ask this before reading anything.
 */
export const showsGradeSummary = (
  role: string | null | undefined,
  settings: GradeSummarySettings | null | undefined
): boolean =>
  role === 'STUDENT' &&
  (settings?.final_grades_released === true || settings?.show_grades_to_students === true);

/**
 * The one grade line a student is shown, for the dashboard and MCP alike:
 *
 *   - final grades released and the student has one: their final grade,
 *     the gradebook's Override, else its Letter (`finalStudentGrade`: the
 *     letter override, else the letter over all graded work);
 *   - else, where the estimate is on: the estimate over released work only,
 *     which never reads the override (`estimateStudentGrade`);
 *   - else null.
 *
 * Nothing is read unless `showsGradeSummary` holds. The inputs are the
 * gradebook's: the classroom's scales and this student's quiz grade items
 * under the same quiz visibility, and their hand-in items (every grade for the
 * final grade, as the gradebook counts them; released assignments only for the
 * estimate, as repo submissions are). `submissions` is the caller's
 * `findAllAssignmentsForStudent` read (individual and team repos in this
 * classroom), released or not.
 *
 * A failed read throws: a grade that silently dropped its quizzes would be a
 * wrong grade, not a missing one.
 */
export const gradeSummaryForStudent = async ({
  role,
  classroomId,
  userId,
  submissions,
  letterOverride,
  settings,
}: {
  role: string | null | undefined;
  classroomId: string;
  userId: string;
  submissions: readonly ReleasableGitRepoAssignment[];
  letterOverride: string | null | undefined;
  settings: GradeSummarySettings | null | undefined;
}): Promise<StudentGradeSummary | null> => {
  if (!showsGradeSummary(role, settings)) return null;

  const final = settings?.final_grades_released === true;
  const [emojiMappings, letterGradeMappings, quizItems, handInItems] = await Promise.all([
    findEmojiMappingsByClassroomId(classroomId) as Promise<Record<string, number>>,
    findLetterGradeMappingsByClassroomId(classroomId),
    quizzesVisibleOrThrow(classroomId).then(quizzesVisible =>
      loadQuizGradeItems({ classroomId, quizzesVisible, userIds: [userId] })
    ),
    // Every hand-in grade for the final grade (the gradebook's Letter); only
    // released ones for the estimate.
    loadHandInGradeItems({ classroomId, userIds: [userId], releasedOnly: !final }),
  ]);
  const inputs = {
    submissions,
    items: [...(quizItems.get(userId) ?? []), ...(handInItems.get(userId) ?? [])],
    emojiMappings,
    settings: { late_penalty_points_per_hour: Number(settings?.late_penalty_points_per_hour ?? 0) },
    letterGradeMappings,
  };

  if (final) {
    const finalGrade = finalStudentGrade({ ...inputs, letterOverride });
    if (finalGrade) return finalGrade;
  }
  if (settings?.show_grades_to_students === true) {
    // A final release with no final grade falls back to the estimate, over
    // released hand-ins only.
    if (final) {
      const released = await loadHandInGradeItems({
        classroomId,
        userIds: [userId],
        releasedOnly: true,
      });
      return estimateStudentGrade({
        ...inputs,
        items: [...(quizItems.get(userId) ?? []), ...(released.get(userId) ?? [])],
      });
    }
    return estimateStudentGrade(inputs);
  }
  return null;
};
