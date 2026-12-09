/**
 * Dashboard Service
 *
 * Aggregate queries powering the owner dashboard (Task 18 of the TA & Owner
 * Analytics plan). All functions are classroom-scoped and perform no auth —
 * the route layer gates access.
 *
 * Implementation notes:
 * - Grades are stored as emoji strings on AssignmentGrade. To convert to a
 *   numeric 0-100 score we join against the per-classroom EmojiMapping table
 *   (falling back to DEFAULT_EMOJI_GRADE_MAPPINGS in memory when no mapping
 *   exists).
 * - "Submission" proxy: GitRepoAssignment.closed_at being non-null (plus
 *   status = CLOSED) represents a submission. There is no separate submission
 *   timestamp in the schema.
 * - "Active" student: has a QuizAttempt in the last 14 days OR a gitRepo
 *   whose GitRepoAnalyticsSnapshot.last_commit_at is in the last 14 days.
 */

import getPrisma, { GIT_IDENTITY } from '@classmoji/database';
import { realStudentMembership } from './classroomStudents.ts';
import { realRosterRepoWhere } from './gitRepo.service.ts';
import {
  DEFAULT_EMOJI_GRADE_MAPPINGS,
  calculateLetterGrade,
  calculateStudentFinalGrade,
  displayUsername,
  extendedDeadlineMs,
} from '@classmoji/utils';
import type { GitRepo, OrganizationSettings } from '@classmoji/utils';
import { findRepositoriesPerStudent } from './user.service.ts';
import { findByClassroomId as findEmojiMappingsByClassroomId } from './emojiMapping.service.ts';
import { findByClassroomId as findLetterGradeMappingsByClassroomId } from './letterGradeMapping.service.ts';
import { findByClassroomId as findMembershipsByClassroomId } from './classroomMembership.service.ts';
import { getClassroomSettingsForServer } from './classroom.service.ts';
import { quizzesVisibleOrThrow } from './entitlement.service.ts';
import { loadGradeItems } from './assignmentSubmission.service.ts';

// Pure helpers (unit-tested)

/**
 * Median of a numeric array. Returns null for empty input. Ignores NaN/null.
 */
export function computeGradeMedian(values: Array<number | null | undefined>): number | null {
  const nums = values.filter((v): v is number => typeof v === 'number' && Number.isFinite(v));
  if (nums.length === 0) return null;
  const sorted = [...nums].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
}

/**
 * Resolve a numeric grade (0-100) for a given emoji, using the classroom's
 * EmojiMapping when present, then DEFAULT_EMOJI_GRADE_MAPPINGS, else null.
 */
export function emojiToGrade(emoji: string, classroomMap: Map<string, number>): number | null {
  const fromClassroom = classroomMap.get(emoji);
  if (typeof fromClassroom === 'number') return fromClassroom;
  const fromDefault = DEFAULT_EMOJI_GRADE_MAPPINGS[emoji];
  return typeof fromDefault === 'number' ? fromDefault : null;
}

// Internal helpers

async function loadClassroomEmojiMap(classroomId: string): Promise<Map<string, number>> {
  const rows = await getPrisma().emojiMapping.findMany({
    where: { classroom_id: classroomId },
    select: { emoji: true, grade: true },
  });
  return new Map(rows.map(r => [r.emoji, r.grade]));
}

// 1. Cohort overview

export interface AtRiskStudent {
  userId: string;
  name: string | null;
  login: string;
  image: string | null;
  missedDeadlines: number;
}

export interface CohortOverview {
  activeStudents: number;
  inactiveStudents: number;
  medianGrade: number | null;
  atRiskCount: number;
  atRiskStudents: AtRiskStudent[];
  activeStudentsSeries: number[];
  submissionRateSeries: number[];
  slaSeriesHours: number[];
  atRiskSeries: number[];
}

/**
 * Build N weekly bin cutoffs [start, end) ending at `now`, oldest→newest.
 */
function buildWeeklyBins(now: Date, weeks: number): Array<{ start: Date; end: Date }> {
  const weekMs = 7 * 24 * 60 * 60 * 1000;
  const bins: Array<{ start: Date; end: Date }> = [];
  const endAnchor = now.getTime();
  for (let i = weeks - 1; i >= 0; i--) {
    const end = new Date(endAnchor - i * weekMs);
    const start = new Date(end.getTime() - weekMs);
    bins.push({ start, end });
  }
  return bins;
}

function bucketIndex(ts: Date, bins: Array<{ start: Date; end: Date }>): number {
  const t = ts.getTime();
  for (let i = 0; i < bins.length; i++) {
    if (t >= bins[i].start.getTime() && t < bins[i].end.getTime()) return i;
  }
  return -1;
}

export async function cohortOverview(classroomId: string): Promise<CohortOverview> {
  const prisma = getPrisma();
  const cutoff = new Date(Date.now() - 14 * 24 * 60 * 60 * 1000);
  const now = new Date();

  const memberships = await prisma.classroomMembership.findMany({
    where: realStudentMembership(classroomId),
    select: { user_id: true },
  });
  const studentIds = memberships.map(m => m.user_id);
  const totalStudents = studentIds.length;

  if (totalStudents === 0) {
    const empty = new Array<number>(12).fill(0);
    return {
      activeStudents: 0,
      inactiveStudents: 0,
      medianGrade: null,
      atRiskCount: 0,
      atRiskStudents: [],
      activeStudentsSeries: empty,
      submissionRateSeries: empty,
      slaSeriesHours: empty,
      atRiskSeries: empty,
    };
  }

  // Active = has quiz attempt in 14d OR repo with last_commit_at in 14d
  const [recentQuizUsers, recentCommitRepos] = await Promise.all([
    prisma.quizAttempt.findMany({
      where: {
        user_id: { in: studentIds },
        quiz: { classroom_id: classroomId },
        started_at: { gte: cutoff },
      },
      select: { user_id: true },
      distinct: ['user_id'],
    }),
    prisma.gitRepo.findMany({
      where: {
        classroom_id: classroomId,
        student_id: { in: studentIds },
        assignments: {
          some: {
            analytics_snapshot: { last_commit_at: { gte: cutoff } },
          },
        },
      },
      select: { student_id: true },
    }),
  ]);

  const activeSet = new Set<string>();
  recentQuizUsers.forEach(r => activeSet.add(r.user_id));
  recentCommitRepos.forEach(r => {
    if (r.student_id) activeSet.add(r.student_id);
  });
  const activeStudents = activeSet.size;
  const inactiveStudents = totalStudents - activeStudents;

  // Median grade across all student grades
  const emojiMap = await loadClassroomEmojiMap(classroomId);
  const grades = await prisma.assignmentGrade.findMany({
    where: {
      git_repo_assignment: {
        git_repo: { classroom_id: classroomId, student_id: { in: studentIds } },
      },
    },
    select: { emoji: true },
  });
  const numeric = grades
    .map(g => emojiToGrade(g.emoji, emojiMap))
    .filter((v): v is number => v !== null);
  const medianGrade = computeGradeMedian(numeric);

  // At-risk: students with >= 2 past-due GitRepoAssignments with no grades.
  // Past due means past the deadline plus the extension hours the student
  // bought; the query's plain-deadline filter only narrows the rows to read.
  const missedCandidates = await prisma.gitRepoAssignment.findMany({
    where: {
      git_repo: { classroom_id: classroomId, student_id: { in: studentIds } },
      assignment: { student_deadline: { lt: now } },
      status: 'OPEN',
      grades: { none: {} },
    },
    select: {
      git_repo: { select: { student_id: true } },
      assignment: { select: { student_deadline: true } },
      token_transactions: { select: { hours_purchased: true } },
    },
  });
  const missed = missedCandidates.filter(m => {
    const cutoff = extendedDeadlineMs(m.assignment.student_deadline, m.token_transactions);
    return cutoff !== null && cutoff < now.getTime();
  });
  const missedCountByStudent = new Map<string, number>();
  for (const m of missed) {
    const sid = m.git_repo.student_id;
    if (!sid) continue;
    missedCountByStudent.set(sid, (missedCountByStudent.get(sid) ?? 0) + 1);
  }
  let atRiskCount = 0;
  const atRiskIds: string[] = [];
  for (const [sid, count] of missedCountByStudent.entries()) {
    if (count >= 2) {
      atRiskCount += 1;
      atRiskIds.push(sid);
    }
  }

  // Load top-10 at-risk student profiles, ordered by missed-deadline count desc.
  const topAtRiskIds = atRiskIds
    .map(id => ({ id, count: missedCountByStudent.get(id) ?? 0 }))
    .sort((a, b) => b.count - a.count)
    .slice(0, 10);
  const atRiskProfiles =
    topAtRiskIds.length > 0
      ? await prisma.user.findMany({
          where: { id: { in: topAtRiskIds.map(x => x.id) } },
          select: { id: true, name: true, image: true, ...GIT_IDENTITY },
        })
      : [];
  const profileById = new Map(atRiskProfiles.map(p => [p.id, p]));
  const atRiskStudents: AtRiskStudent[] = topAtRiskIds
    .map(({ id, count }) => {
      const p = profileById.get(id);
      if (!p) return null;
      return {
        userId: p.id,
        name: p.name,
        login: displayUsername(p) ?? '',
        image: p.image,
        missedDeadlines: count,
      };
    })
    .filter((v): v is AtRiskStudent => v !== null);

  // -------- Weekly series (last 12 weeks, oldest→newest) ----------------
  const WEEKS = 12;
  const bins = buildWeeklyBins(now, WEEKS);
  const earliest = bins[0].start;

  const [weeklyQuizAttempts, weeklySnapshots, weeklyClosed, weeklyGrades, pastDueOpen] =
    await Promise.all([
      prisma.quizAttempt.findMany({
        where: {
          user_id: { in: studentIds },
          quiz: { classroom_id: classroomId },
          started_at: { gte: earliest, lte: now },
        },
        select: { user_id: true, started_at: true },
      }),
      prisma.gitRepoAnalyticsSnapshot.findMany({
        where: {
          git_repo_assignment: {
            git_repo: { classroom_id: classroomId, student_id: { in: studentIds } },
          },
          last_commit_at: { gte: earliest, lte: now },
        },
        select: {
          last_commit_at: true,
          git_repo_assignment: { select: { git_repo: { select: { student_id: true } } } },
        },
      }),
      prisma.gitRepoAssignment.findMany({
        where: {
          git_repo: { classroom_id: classroomId, student_id: { in: studentIds } },
          closed_at: { gte: earliest, lte: now },
        },
        select: { closed_at: true },
      }),
      prisma.assignmentGrade.findMany({
        where: {
          git_repo_assignment: {
            git_repo: { classroom_id: classroomId, student_id: { in: studentIds } },
          },
          created_at: { gte: earliest, lte: now },
        },
        select: {
          created_at: true,
          git_repo_assignment: { select: { closed_at: true } },
        },
      }),
      prisma.gitRepoAssignment.findMany({
        where: {
          git_repo: { classroom_id: classroomId, student_id: { in: studentIds } },
          assignment: { student_deadline: { lt: now, gte: earliest } },
          status: 'OPEN',
          grades: { none: {} },
        },
        select: {
          git_repo: { select: { student_id: true } },
          assignment: { select: { student_deadline: true } },
          token_transactions: { select: { hours_purchased: true } },
        },
      }),
    ]);

  const activeSetsPerBin: Array<Set<string>> = Array.from({ length: WEEKS }, () => new Set());
  for (const qa of weeklyQuizAttempts) {
    if (!qa.started_at) continue;
    const idx = bucketIndex(qa.started_at, bins);
    if (idx >= 0) activeSetsPerBin[idx].add(qa.user_id);
  }
  for (const s of weeklySnapshots) {
    if (!s.last_commit_at) continue;
    const sid = s.git_repo_assignment.git_repo.student_id;
    if (!sid) continue;
    const idx = bucketIndex(s.last_commit_at, bins);
    if (idx >= 0) activeSetsPerBin[idx].add(sid);
  }
  const activeStudentsSeries = activeSetsPerBin.map(s => s.size);

  const closedCountPerBin = new Array<number>(WEEKS).fill(0);
  for (const c of weeklyClosed) {
    if (!c.closed_at) continue;
    const idx = bucketIndex(c.closed_at, bins);
    if (idx >= 0) closedCountPerBin[idx] += 1;
  }
  const submissionRateSeries = closedCountPerBin.map(n =>
    totalStudents > 0 ? Math.min(1, n / totalStudents) : 0
  );

  const ttgPerBin: Array<number[]> = Array.from({ length: WEEKS }, () => []);
  for (const g of weeklyGrades) {
    const closed = g.git_repo_assignment.closed_at;
    if (!closed) continue;
    const idx = bucketIndex(g.created_at, bins);
    if (idx < 0) continue;
    const hours = (g.created_at.getTime() - closed.getTime()) / 3_600_000;
    if (hours >= 0) ttgPerBin[idx].push(hours);
  }
  const slaSeriesHours = ttgPerBin.map(arr => {
    const m = computeGradeMedian(arr);
    return m ?? 0;
  });

  // At-risk series approximation: for each week-end, count students with >=2
  // past-due assignments (deadline plus purchased hours <= weekEnd, and
  // already passed) that remain OPEN/ungraded today.
  const atRiskSeries = bins.map(bin => {
    const byStudent = new Map<string, number>();
    for (const r of pastDueOpen) {
      const sid = r.git_repo.student_id;
      const cutoff = extendedDeadlineMs(r.assignment.student_deadline, r.token_transactions);
      if (!sid || cutoff === null || cutoff >= now.getTime()) continue;
      if (cutoff <= bin.end.getTime()) {
        byStudent.set(sid, (byStudent.get(sid) ?? 0) + 1);
      }
    }
    let count = 0;
    for (const c of byStudent.values()) if (c >= 2) count += 1;
    return count;
  });

  return {
    activeStudents,
    inactiveStudents,
    medianGrade,
    atRiskCount,
    atRiskStudents,
    activeStudentsSeries,
    submissionRateSeries,
    slaSeriesHours,
    atRiskSeries,
  };
}

// 2. Assignment health

export interface EmojiGradeCount {
  emoji: string;
  count: number;
}

export interface AssignmentHealthRow {
  assignmentId: string;
  title: string;
  submissionRate: number;
  medianGrade: number | null;
  regradeRate: number;
  studentDeadline: Date | null;
  emojiDistribution: EmojiGradeCount[];
}

export async function assignmentHealth(classroomId: string): Promise<AssignmentHealthRow[]> {
  const prisma = getPrisma();

  const [assignments, studentCountRow, emojiMap] = await Promise.all([
    prisma.assignment.findMany({
      // Only REPO assignments have submissions to measure.
      where: { module: { classroom_id: classroomId }, type: 'REPO' },
      select: {
        id: true,
        title: true,
        student_deadline: true,
        git_repo_assignments: {
          // Students on the roster (and teams), as the enrolled count below (#927).
          where: { git_repo: realRosterRepoWhere(classroomId) },
          select: {
            id: true,
            closed_at: true,
            status: true,
            git_repo: { select: { student_id: true } },
            grades: {
              select: { emoji: true, created_at: true },
              orderBy: { created_at: 'asc' },
            },
            regrade_requests: { select: { id: true } },
          },
        },
      },
    }),
    prisma.classroomMembership.count({
      where: realStudentMembership(classroomId),
    }),
    loadClassroomEmojiMap(classroomId),
  ]);

  const enrolled = studentCountRow || 0;

  const rows = assignments.map(a => {
    const ras = a.git_repo_assignments;
    const submitted = ras.filter(r => r.closed_at !== null).length;
    const submissionRate = enrolled > 0 ? submitted / enrolled : 0;

    const gradeValues: number[] = [];
    const emojiCounts = new Map<string, number>();
    let regradeHavers = 0;
    for (const r of ras) {
      if (r.grades.length > 0) {
        const first = r.grades[0];
        const g = emojiToGrade(first.emoji, emojiMap);
        if (g !== null) gradeValues.push(g);
        emojiCounts.set(first.emoji, (emojiCounts.get(first.emoji) ?? 0) + 1);
      }
      if (r.regrade_requests.length > 0) regradeHavers += 1;
    }

    const medianGrade = computeGradeMedian(gradeValues);
    const regradeRate = ras.length > 0 ? regradeHavers / ras.length : 0;

    // Low to high grade, left to right; unmapped emojis (no scale entry) trail.
    const emojiDistribution = [...emojiCounts.entries()]
      .map(([emoji, count]) => ({ emoji, count, grade: emojiToGrade(emoji, emojiMap) }))
      .sort((x, y) => (x.grade ?? Infinity) - (y.grade ?? Infinity))
      .map(({ emoji, count }) => ({ emoji, count }));

    return {
      assignmentId: a.id,
      title: a.title,
      submissionRate,
      medianGrade,
      regradeRate,
      studentDeadline: a.student_deadline,
      emojiDistribution,
    };
  });

  // Earliest deadline first, no deadline last — matches the Grading progress widget.
  return rows.sort((a, b) => {
    if (!a.studentDeadline && !b.studentDeadline) return 0;
    if (!a.studentDeadline) return 1;
    if (!b.studentDeadline) return -1;
    return a.studentDeadline.getTime() - b.studentDeadline.getTime();
  });
}

// 3. TA operations

export interface TaOpsRow {
  taId: string;
  login: string;
  name: string | null;
  image: string | null;
  throughput7d: number;
  overturnRate: number | null;
  gradeDistributionMean: number | null;
}

export async function taOps(classroomId: string): Promise<TaOpsRow[]> {
  const prisma = getPrisma();
  const sevenDaysAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);

  const staffMemberships = await prisma.classroomMembership.findMany({
    where: {
      classroom_id: classroomId,
      role: { in: ['ASSISTANT', 'TEACHER', 'OWNER'] },
    },
    select: {
      user: { select: { id: true, name: true, image: true, ...GIT_IDENTITY } },
    },
  });

  // One row PER ROLE, and a user may hold several of these in one classroom, so
  // de-duplicate by user id — this report has one row per person.
  const seen = new Set<string>();
  const taMemberships = staffMemberships.filter(({ user }) => {
    if (seen.has(user.id)) return false;
    seen.add(user.id);
    return true;
  });

  if (taMemberships.length === 0) return [];
  const taIds = taMemberships.map(m => m.user.id);

  const [allGrades, emojiMap] = await Promise.all([
    prisma.assignmentGrade.findMany({
      where: {
        grader_id: { in: taIds },
        git_repo_assignment: {
          git_repo: { classroom_id: classroomId },
        },
      },
      select: {
        grader_id: true,
        emoji: true,
        created_at: true,
        git_repo_assignment: {
          select: {
            regrade_requests: { select: { status: true } },
          },
        },
      },
    }),
    loadClassroomEmojiMap(classroomId),
  ]);

  const byTa = new Map<string, typeof allGrades>();
  for (const g of allGrades) {
    if (!g.grader_id) continue;
    const bucket = byTa.get(g.grader_id) ?? [];
    bucket.push(g);
    byTa.set(g.grader_id, bucket);
  }

  return taMemberships.map(m => {
    const u = m.user;
    const grades = byTa.get(u.id) ?? [];
    const throughput7d = grades.filter(g => g.created_at >= sevenDaysAgo).length;

    let overturned = 0;
    let withRegrade = 0;
    for (const g of grades) {
      const reqs = g.git_repo_assignment.regrade_requests;
      if (reqs.length > 0) {
        withRegrade += 1;
        if (reqs.some(r => r.status === 'APPROVED')) overturned += 1;
      }
    }
    const overturnRate = withRegrade > 0 ? overturned / withRegrade : null;

    const numericGrades = grades
      .map(g => emojiToGrade(g.emoji, emojiMap))
      .filter((v): v is number => v !== null);
    const gradeDistributionMean =
      numericGrades.length > 0
        ? numericGrades.reduce((a, b) => a + b, 0) / numericGrades.length
        : null;

    return {
      taId: u.id,
      login: displayUsername(u) ?? '',
      name: u.name,
      image: u.image,
      throughput7d,
      overturnRate,
      gradeDistributionMean,
    };
  });
}

// 4. Classroom-wide course-grade summary

export interface ClassGradeSummary {
  mean: number;
  median: number;
  meanLetter: string | null;
  medianLetter: string | null;
  studentCount: number;
}

/**
 * Mean/median of every current student's course grade, using the same
 * `calculateStudentFinalGrade` engine as the gradebook, not the lighter
 * aggregate `assignmentHealth` above computes. Null when no current student
 * has a computable grade. `viewerId` (the staff member reading it): their own
 * hand-ins count only once released, as the gradebook counts them.
 */
export async function classGradeSummary(
  classroom: {
    id: string;
    slug: string;
  },
  { viewerId }: { viewerId?: string } = {}
): Promise<ClassGradeSummary | null> {
  const quizzesVisible = await quizzesVisibleOrThrow(classroom.id);
  const [students, emojiMappings, letterGradeMappings, memberships, settingsRow, quizItems] =
    await Promise.all([
      findRepositoriesPerStudent(classroom, { realOnly: true }),
      findEmojiMappingsByClassroomId(classroom.id) as Promise<Record<string, number>>,
      findLetterGradeMappingsByClassroomId(classroom.id),
      findMembershipsByClassroomId(classroom.id, 'STUDENT'),
      getClassroomSettingsForServer(classroom.id),
      // Quiz and hand-in grade items, as the gradebook counts them.
      loadGradeItems({ classroomId: classroom.id, quizzesVisible, viewerId }),
    ]);

  const settings: OrganizationSettings = {
    late_penalty_points_per_hour: Number(settingsRow?.late_penalty_points_per_hour ?? 0),
  } as OrganizationSettings;

  // Current STUDENT members only: a team member who left the class isn't counted.
  const rosterIds = new Set(memberships.map(m => m.user_id));
  const finals = students
    .filter(s => rosterIds.has(s.id))
    .map(student => {
      const repos = (student.git_repos ?? []) as unknown as GitRepo[];
      const items = quizItems.get(student.id) ?? [];
      return calculateStudentFinalGrade(repos, emojiMappings, settings, true, true, items);
    })
    .filter(course => course >= 0);

  if (finals.length === 0) return null;

  const mean = Math.round((finals.reduce((sum, v) => sum + v, 0) / finals.length) * 10) / 10;
  const median = computeGradeMedian(finals) ?? mean;
  // calculateLetterGrade walks bands highest-first, returning the first one the grade clears.
  const bands = [...letterGradeMappings].sort((a, b) => b.min_grade - a.min_grade);
  const letterFor = (value: number) =>
    bands.length > 0 ? calculateLetterGrade(value, bands) : null;

  return {
    mean,
    median,
    meanLetter: letterFor(mean),
    medianLetter: letterFor(median),
    studentCount: finals.length,
  };
}
