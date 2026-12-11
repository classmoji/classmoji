/**
 * A removed student's submissions leave staff lists and counts, against a real
 * Postgres (#927). Removing a student deletes their STUDENT membership and keeps
 * their repo and submission rows, so every staff surface filters by the roster
 * (onRosterRepoWhere / onRosterOf):
 *
 *   - classroom X's lists leave out a repo whose student is not a STUDENT of X,
 *     even when that student is a STUDENT of classroom Y;
 *   - team repos always count;
 *   - findByRepository and findByAssignmentId filter only when asked (sync and
 *     creation must still see every repo);
 *   - grading_report, the grader-load counts and the dashboard stats (grading
 *     progress, grader progress, late count, assignment health) leave the
 *     removed student out;
 *   - re-adding the student brings their rows back.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import getPrisma from '@classmoji/database';
import * as gitRepo from '../gitRepo.service.ts';
import * as gitRepoAssignment from '../gitRepoAssignment.service.ts';
import * as graders from '../gitRepoAssignmentGrader.service.ts';
import * as helper from '../helper.service.ts';
import * as dashboard from '../dashboard.service.ts';
import { RUN_DB_SUITES, createTwoClassrooms, type TwoClassrooms } from './helpers/twoClassrooms.ts';

describe.skipIf(!RUN_DB_SUITES)("removed students' submissions (integration)", () => {
  let fx: TwoClassrooms;
  const prisma = getPrisma();
  /** X's submission of the outsider: a student of Y, never (or no longer) of X. */
  let removedSubmissionId: string;
  /** X's team submission: no student, always counted. */
  let teamSubmissionId: string;

  beforeAll(async () => {
    fx = await createTwoClassrooms('removedsubs');
    const { X } = fx;

    // The outsider is a STUDENT of Y only.
    await prisma.classroomMembership.create({
      data: {
        classroom_id: fx.Y.id,
        user_id: fx.outsiderId,
        role: 'STUDENT',
        has_accepted_invite: true,
      },
    });

    const removedRepo = await prisma.gitRepo.create({
      data: {
        provider: 'GITHUB',
        provider_id: `repo-${fx.suite}-removed`,
        name: `repo-x-${fx.outsiderLogin}`,
        classroom_id: X.id,
        repository_id: X.repositoryId,
        student_id: fx.outsiderId,
      },
    });
    const removed = await prisma.gitRepoAssignment.create({
      data: {
        provider: 'GITHUB',
        git_repo_id: removedRepo.id,
        assignment_id: X.assignmentId,
        status: 'CLOSED',
        closed_at: new Date('2026-09-30T00:00:00.000Z'),
      },
    });
    removedSubmissionId = removed.id;
    await prisma.gitRepoAssignmentGrader.create({
      data: { git_repo_assignment_id: removed.id, grader_id: X.assistantId },
    });
    await prisma.assignmentGrade.create({
      data: { git_repo_assignment_id: removed.id, grader_id: X.assistantId, emoji: 'score-90' },
    });

    const teamRepo = await prisma.gitRepo.create({
      data: {
        provider: 'GITHUB',
        provider_id: `repo-${fx.suite}-team`,
        name: `repo-x-team-${fx.suite}`,
        classroom_id: X.id,
        repository_id: X.repositoryId,
        team_id: X.teamId,
      },
    });
    const team = await prisma.gitRepoAssignment.create({
      data: {
        provider: 'GITHUB',
        git_repo_id: teamRepo.id,
        assignment_id: X.assignmentId,
        status: 'OPEN',
      },
    });
    teamSubmissionId = team.id;
    // Ungraded: it counts toward the assistant's load.
    await prisma.gitRepoAssignmentGrader.create({
      data: { git_repo_assignment_id: team.id, grader_id: X.assistantId },
    });
  });

  afterAll(async () => {
    await fx?.teardown();
  });

  const ids = (rows: Array<{ id: string }>) => rows.map(r => r.id).sort();

  it("lists X's student and team submissions, not the removed student's", async () => {
    const rows = await gitRepoAssignment.findByClassroomId(fx.X.id);
    expect(ids(rows)).toEqual([fx.X.submissionId, teamSubmissionId].sort());
  });

  it("never lists another classroom's submissions", async () => {
    const rows = await gitRepoAssignment.findByClassroomId(fx.Y.id);
    expect(ids(rows)).toEqual([fx.Y.submissionId]);
  });

  it('findByAssignmentId filters only when asked', async () => {
    const all = await gitRepoAssignment.findByAssignmentId(fx.X.assignmentId, null, fx.X.id);
    expect(ids(all)).toContain(removedSubmissionId);

    const onRoster = await gitRepoAssignment.findByAssignmentId(
      fx.X.assignmentId,
      null,
      fx.X.id,
      { onRosterOnly: true }
    );
    expect(ids(onRoster)).toEqual([fx.X.submissionId, teamSubmissionId].sort());
  });

  it('findByRepository filters only when asked', async () => {
    const all = await gitRepo.findByRepository(fx.X.slug, fx.X.repositoryId);
    expect(all.map(r => r.student_id)).toContain(fx.outsiderId);

    const onRoster = await gitRepo.findByRepository(fx.X.slug, fx.X.repositoryId, {
      onRosterOnly: true,
    });
    expect(onRoster.map(r => r.student_id)).not.toContain(fx.outsiderId);
    expect(onRoster.map(r => r.team_id)).toContain(fx.X.teamId);
    expect(onRoster.map(r => r.student_id)).toContain(fx.X.studentId);
  });

  it("grading_report leaves the removed student's submission out", async () => {
    const rows = await graders.gradingReport({ classroomId: fx.X.id });
    const ta = rows.find(r => r.grader.id === fx.X.assistantId);
    // X's own student (graded) and the team (ungraded): 2 assigned, 1 graded.
    expect(ta).toMatchObject({ assigned_count: 2, graded_count: 1 });
  });

  it('grader load counts only ungraded work of students on the roster', async () => {
    expect(await graders.countUngradedSlotsByGrader(fx.X.id)).toEqual({ [fx.X.assistantId]: 1 });
  });

  describe('dashboard stats', () => {
    it('grading progress: 1 of the 2 counted submissions graded', async () => {
      const rows = await helper.findClassroomGradingProgressPerAssignment(fx.X.id);
      expect(rows.find(r => r.id === fx.X.assignmentId)?.progress).toBe(50);
    });

    it('grader progress: 2 assigned, 1 completed', async () => {
      const rows = await graders.findGradersProgress(fx.X.id);
      expect(rows.find(r => r.id === fx.X.assistantId)).toMatchObject({ total: 2, completed: 1 });
    });

    it('late count: only the counted submissions', async () => {
      expect((await gitRepoAssignment.getLateCount(fx.X.slug)).total).toBe(2);
    });

    it('assignment health: the submission rate never counts a removed student', async () => {
      const rows = await dashboard.assignmentHealth(fx.X.id);
      // X's one enrolled student submitted; the removed student's submission
      // would make it 2 of 1.
      expect(rows.find(r => r.assignmentId === fx.X.assignmentId)?.submissionRate).toBe(1);
    });
  });

  it('re-adding the student brings their submission back', async () => {
    const membership = await prisma.classroomMembership.create({
      data: { classroom_id: fx.X.id, user_id: fx.outsiderId, role: 'STUDENT' },
    });
    try {
      const rows = await gitRepoAssignment.findByClassroomId(fx.X.id);
      expect(ids(rows)).toContain(removedSubmissionId);
    } finally {
      await prisma.classroomMembership.delete({ where: { id: membership.id } });
    }
  });
});
