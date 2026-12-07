/**
 * ClassmojiService.submissionFeedback against a REAL Postgres: the teaching
 * team's one feedback text per submission.
 *
 *   - The write is scoped to the classroom: a submission of classroom Y named
 *     with classroom X (or the other way round) is `not_found`, changes
 *     nothing and records nothing.
 *   - Refused on the caller's own submission (`self`: the repo's student, or
 *     a member of its team), when the assignment's feedback does not go In
 *     Classmoji (`wrong_place`), and over the cap (`too_long`).
 *   - The text is normalized (line endings, NUL, blanks) before the cap and
 *     the write. The author and time move only when the text changes.
 *   - One audit row per change, after it, with lengths and never the text;
 *     none for a repeat. A blank text clears it.
 *   - Staff reads: a text shows only while the place is In Classmoji; a staff
 *     member's own submission is withheld while the grades are unreleased.
 *     Student reads: only their own (a member who left the team loses it),
 *     only released, only In Classmoji.
 *   - `assignment.updateInClassroom` applies the place rule and the
 *     mode-change reset in the database.
 *   - The text goes with its submission (cascade).
 *
 * SAFETY: fixtures are namespaced with a fresh uuid and torn down in afterAll
 * (deleting the git organization cascades classrooms, submissions, feedback
 * and audit rows). Skipped unless DATABASE_URL names a LOCAL, non-shared
 * database, like the other integration tests here.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { randomUUID } from 'node:crypto';

import getPrisma from '@classmoji/database';
import { SUBMISSION_FEEDBACK_MAX_CHARS } from '@classmoji/utils';
import type { AuditActor } from '../audit.service.ts';

const feedback = await import('../submissionFeedback.service.ts');
const assignmentService = await import('../assignment.service.ts');

const DATABASE_URL = process.env.DATABASE_URL ?? '';
const isLocal = /@(localhost|127\.0\.0\.1)[:/]/.test(DATABASE_URL);
const isSharedDevDb = /\/classmoji(\?|$)/.test(DATABASE_URL);
const RUN = Boolean(DATABASE_URL) && isLocal && !isSharedDevDb;

describe.skipIf(!RUN)('submission feedback (integration)', () => {
  const suite = randomUUID().slice(0, 8);
  const prisma = getPrisma();
  const userIds: string[] = [];
  let orgId: string;
  let serial = 0;

  interface Fixture {
    classroomId: string;
    moduleId: string;
    teacherId: string;
    studentId: string;
    otherStudentId: string;
  }
  let X: Fixture;
  let Y: Fixture;

  const makeUser = async (label: string) => {
    const user = await prisma.user.create({
      data: { email: `subfb-${label}-${suite}@example.test`, name: `Name ${label}` },
      select: { id: true },
    });
    userIds.push(user.id);
    return user.id;
  };

  const makeClassroom = async (label: string): Promise<Fixture> => {
    const classroom = await prisma.classroom.create({
      data: {
        slug: `subfb-${label}-${suite}`,
        git_org_id: orgId,
        name: `Submission feedback ${label} ${suite}`,
        content_namespace: `subfb-${label}-${suite}`,
        content_repo: `content-subfb-${label}-${suite}`,
      },
      select: { id: true },
    });
    const module = await prisma.module.create({
      data: { classroom_id: classroom.id, title: `Module ${label}` },
      select: { id: true },
    });
    const teacherId = await makeUser(`teacher-${label}`);
    const studentId = await makeUser(`student-${label}`);
    const otherStudentId = await makeUser(`other-${label}`);
    await prisma.classroomMembership.createMany({
      data: [
        { classroom_id: classroom.id, user_id: teacherId, role: 'TEACHER' },
        { classroom_id: classroom.id, user_id: studentId, role: 'STUDENT' },
        { classroom_id: classroom.id, user_id: otherStudentId, role: 'STUDENT' },
      ],
    });
    return { classroomId: classroom.id, moduleId: module.id, teacherId, studentId, otherStudentId };
  };

  /**
   * An assignment (REPO, push, feedback In Classmoji unless told) and one
   * submission on a repo of `owner` (a student id, or a team's member ids).
   */
  const makeSubmission = async (
    f: Fixture,
    {
      studentId = f.studentId,
      teamMemberIds,
      feedbackPlace,
      submissionMode = 'REPO',
      gradesReleased = false,
    }: {
      studentId?: string;
      teamMemberIds?: string[];
      feedbackPlace?: 'IN_APP' | 'ISSUE';
      submissionMode?: 'REPO' | 'ISSUE';
      gradesReleased?: boolean;
    } = {}
  ) => {
    const n = ++serial;
    const repository = await prisma.repository.create({
      data: {
        classroom_id: f.classroomId,
        title: `lab-${n}-${suite}`,
        template: 'org/template',
        type: teamMemberIds ? 'GROUP' : 'INDIVIDUAL',
      },
      select: { id: true },
    });
    const assignment = await prisma.assignment.create({
      data: {
        module_id: f.moduleId,
        type: 'REPO',
        submission_mode: submissionMode,
        ...(feedbackPlace ? { feedback_place: feedbackPlace } : {}),
        repository_id: repository.id,
        title: `Lab ${n}`,
        grades_released: gradesReleased,
      },
      select: { id: true, feedback_place: true },
    });
    let teamId: string | null = null;
    if (teamMemberIds) {
      const team = await prisma.team.create({
        data: { classroom_id: f.classroomId, name: `Team ${n}`, slug: `team-${n}-${suite}` },
        select: { id: true },
      });
      teamId = team.id;
      await prisma.teamMembership.createMany({
        data: teamMemberIds.map(user_id => ({ team_id: team.id, user_id })),
      });
    }
    const gitRepo = await prisma.gitRepo.create({
      data: {
        provider: 'GITHUB',
        provider_id: `subfb-${n}-${suite}`,
        name: `lab-${n}-${suite}`,
        classroom_id: f.classroomId,
        repository_id: repository.id,
        ...(teamId ? { team_id: teamId } : { student_id: studentId }),
      },
      select: { id: true },
    });
    const submission = await prisma.gitRepoAssignment.create({
      data: { provider: 'GITHUB', git_repo_id: gitRepo.id, assignment_id: assignment.id },
      select: { id: true },
    });
    return { submissionId: submission.id, assignment };
  };

  const actorOf = (userId: string, tool = 'web:grades.feedback'): AuditActor => ({
    userId,
    role: 'TEACHER',
    tool,
    impersonatedBy: null,
  });

  const rowsFor = (resourceId: string) =>
    prisma.auditLog.findMany({
      where: { resource_id: resourceId },
      orderBy: { timestamp: 'asc' },
      select: {
        user_id: true,
        classroom_id: true,
        role: true,
        resource_type: true,
        action: true,
        data: true,
      },
    });
  const storedFor = (submissionId: string) =>
    prisma.submissionFeedback.findUnique({ where: { git_repo_assignment_id: submissionId } });

  beforeAll(async () => {
    const org = await prisma.gitOrganization.create({
      data: { provider: 'GITHUB', provider_id: `subfb-${suite}`, login: `sf-${suite}` },
    });
    orgId = org.id;
    X = await makeClassroom('x');
    Y = await makeClassroom('y');
  });

  afterAll(async () => {
    if (orgId) await prisma.gitOrganization.delete({ where: { id: orgId } }).catch(() => {});
    await prisma.user.deleteMany({ where: { id: { in: userIds } } }).catch(() => {});
  });

  it('a new assignment takes the In Classmoji default', async () => {
    const { assignment } = await makeSubmission(X, { submissionMode: 'ISSUE' });
    expect(assignment.feedback_place).toBe('IN_APP');
  });

  it('writes, stamps the author, and records one row with lengths and no text', async () => {
    const { submissionId } = await makeSubmission(X);
    const outcome = await feedback.setForSubmission({
      classroomId: X.classroomId,
      gitRepoAssignmentId: submissionId,
      body: '  Nice work on the tests.  ',
      actor: actorOf(X.teacherId),
    });

    expect(outcome).toMatchObject({
      ok: true,
      changed: true,
      cleared: false,
      audit: { written: 1, missed: 0 },
      feedback: {
        gitRepoAssignmentId: submissionId,
        body: 'Nice work on the tests.',
        author: { id: X.teacherId, name: 'Name teacher-x' },
      },
    });
    const stored = await storedFor(submissionId);
    expect(stored).toMatchObject({ body: 'Nice work on the tests.', author_id: X.teacherId });

    const rows = await rowsFor(submissionId);
    expect(rows).toEqual([
      {
        user_id: X.teacherId,
        classroom_id: X.classroomId,
        role: 'TEACHER',
        resource_type: 'GIT_REPO_ASSIGNMENT',
        action: 'UPDATE',
        data: {
          tool: 'web:grades.feedback',
          field: 'feedback',
          cleared: false,
          length: 'Nice work on the tests.'.length,
          previous_length: 0,
        },
      },
    ]);
    expect(JSON.stringify(rows)).not.toContain('Nice work');
  });

  it('the same text again writes nothing, moves nothing and records nothing', async () => {
    const { submissionId } = await makeSubmission(X);
    const actor = actorOf(X.teacherId);
    await feedback.setForSubmission({
      classroomId: X.classroomId,
      gitRepoAssignmentId: submissionId,
      body: 'Same.',
      actor,
    });
    const before = await storedFor(submissionId);

    const again = await feedback.setForSubmission({
      classroomId: X.classroomId,
      gitRepoAssignmentId: submissionId,
      body: ' Same. ',
      actor: actorOf(X.otherStudentId),
    });

    expect(again).toMatchObject({ ok: true, changed: false, audit: { written: 0, missed: 0 } });
    const after = await storedFor(submissionId);
    expect(after?.updated_at).toEqual(before?.updated_at);
    expect(after?.author_id).toBe(X.teacherId);
    expect(await rowsFor(submissionId)).toHaveLength(1);
  });

  it('a replacement records both lengths; a blank text clears it and says so', async () => {
    const { submissionId } = await makeSubmission(X);
    const actor = actorOf(X.teacherId);
    await feedback.setForSubmission({
      classroomId: X.classroomId,
      gitRepoAssignmentId: submissionId,
      body: 'abc',
      actor,
    });
    await feedback.setForSubmission({
      classroomId: X.classroomId,
      gitRepoAssignmentId: submissionId,
      body: 'abcdef',
      actor,
    });
    const cleared = await feedback.setForSubmission({
      classroomId: X.classroomId,
      gitRepoAssignmentId: submissionId,
      body: '   ',
      actor,
    });

    expect(cleared).toMatchObject({ ok: true, changed: true, cleared: true, feedback: null });
    expect(await storedFor(submissionId)).toBeNull();
    const data = (await rowsFor(submissionId)).map(r => r.data as Record<string, unknown>);
    expect(data.map(d => [d.cleared, d.length, d.previous_length])).toEqual([
      [false, 3, 0],
      [false, 6, 3],
      [true, 0, 6],
    ]);

    // Clearing what is not there changes nothing.
    const none = await feedback.setForSubmission({
      classroomId: X.classroomId,
      gitRepoAssignmentId: submissionId,
      body: '',
      actor,
    });
    expect(none).toMatchObject({ ok: true, changed: false, audit: { written: 0, missed: 0 } });
    expect(await rowsFor(submissionId)).toHaveLength(3);
  });

  it('normalizes line endings and NUL before the cap and the write', async () => {
    const { submissionId } = await makeSubmission(X);
    const outcome = await feedback.setForSubmission({
      classroomId: X.classroomId,
      gitRepoAssignmentId: submissionId,
      body: '\r\n Line one\r\nLine\u0000 two\rLine three \u0000',
      actor: actorOf(X.teacherId),
    });
    expect(outcome).toMatchObject({ ok: true, changed: true });
    expect((await storedFor(submissionId))?.body).toBe('Line one\nLine two\nLine three');

    // A text at the cap once CRLF counts as one character is accepted.
    const atCap = Array.from({ length: SUBMISSION_FEEDBACK_MAX_CHARS / 2 }, () => 'x').join('\r\n');
    expect(atCap.length).toBeGreaterThan(SUBMISSION_FEEDBACK_MAX_CHARS);
    expect(
      await feedback.setForSubmission({
        classroomId: X.classroomId,
        gitRepoAssignmentId: submissionId,
        body: `${atCap}\u0000\u0000`,
        actor: actorOf(X.teacherId),
      })
    ).toMatchObject({ ok: true, changed: true });
    expect((await storedFor(submissionId))?.body.length).toBe(SUBMISSION_FEEDBACK_MAX_CHARS - 1);

    // Only NUL and line breaks: nothing left, so it clears.
    expect(
      await feedback.setForSubmission({
        classroomId: X.classroomId,
        gitRepoAssignmentId: submissionId,
        body: '\u0000\r\n\u0000',
        actor: actorOf(X.teacherId),
      })
    ).toMatchObject({ ok: true, changed: true, cleared: true });
    expect(await storedFor(submissionId)).toBeNull();
  });

  it('a changed text moves the author and the time; the same text moves neither', async () => {
    const { submissionId } = await makeSubmission(X);
    await feedback.setForSubmission({
      classroomId: X.classroomId,
      gitRepoAssignmentId: submissionId,
      body: 'First.',
      actor: actorOf(X.teacherId),
    });
    const first = await storedFor(submissionId);
    await new Promise(resolve => setTimeout(resolve, 20));

    await feedback.setForSubmission({
      classroomId: X.classroomId,
      gitRepoAssignmentId: submissionId,
      body: 'First.',
      actor: actorOf(X.otherStudentId),
    });
    const same = await storedFor(submissionId);
    expect(same?.updated_at).toEqual(first?.updated_at);
    expect(same?.author_id).toBe(X.teacherId);

    await feedback.setForSubmission({
      classroomId: X.classroomId,
      gitRepoAssignmentId: submissionId,
      body: 'Second.',
      actor: actorOf(X.otherStudentId),
    });
    const second = await storedFor(submissionId);
    expect(second?.author_id).toBe(X.otherStudentId);
    expect(second!.updated_at.getTime()).toBeGreaterThan(first!.updated_at.getTime());
    expect(second?.created_at).toEqual(first?.created_at);
  });

  it("classroom X vs Y: another classroom's submission is not found and nothing changes", async () => {
    const mine = await makeSubmission(X);
    const theirs = await makeSubmission(Y);
    await feedback.setForSubmission({
      classroomId: Y.classroomId,
      gitRepoAssignmentId: theirs.submissionId,
      body: "Y's own text.",
      actor: actorOf(Y.teacherId),
    });

    // X's teacher, through X's classroom, naming Y's submission.
    expect(
      await feedback.setForSubmission({
        classroomId: X.classroomId,
        gitRepoAssignmentId: theirs.submissionId,
        body: 'Overwritten?',
        actor: actorOf(X.teacherId),
      })
    ).toEqual({ ok: false, reason: 'not_found', audit: { written: 0, missed: 0 } });
    // Y's classroom naming X's submission.
    expect(
      await feedback.setForSubmission({
        classroomId: Y.classroomId,
        gitRepoAssignmentId: mine.submissionId,
        body: 'Planted?',
        actor: actorOf(Y.teacherId),
      })
    ).toMatchObject({ ok: false, reason: 'not_found' });
    // An id that does not exist answers the same.
    expect(
      await feedback.setForSubmission({
        classroomId: X.classroomId,
        gitRepoAssignmentId: randomUUID(),
        body: 'x',
        actor: actorOf(X.teacherId),
      })
    ).toMatchObject({ ok: false, reason: 'not_found' });

    expect((await storedFor(theirs.submissionId))?.body).toBe("Y's own text.");
    expect(await storedFor(mine.submissionId)).toBeNull();
    expect(await rowsFor(theirs.submissionId)).toHaveLength(1);
    expect(await rowsFor(mine.submissionId)).toEqual([]);

    // Reads are scoped the same way.
    expect(
      await feedback.findForStaff({
        classroomId: X.classroomId,
        gitRepoAssignmentId: theirs.submissionId,
        viewerId: X.teacherId,
      })
    ).toBeNull();
    const many = await feedback.findManyForStaff({
      classroomId: X.classroomId,
      gitRepoAssignmentIds: [mine.submissionId, theirs.submissionId],
      viewerId: X.teacherId,
    });
    expect([...many.keys()]).toEqual([mine.submissionId]);
    expect(
      await feedback.idsWithFeedbackForStaff({
        classroomId: X.classroomId,
        gitRepoAssignmentIds: [theirs.submissionId],
        viewerId: X.teacherId,
      })
    ).toEqual(new Set());
  });

  it('refuses the caller’s own submission: as its student, and as a member of its team', async () => {
    // A staff member who is also the repo's student.
    const own = await makeSubmission(X, { studentId: X.teacherId });
    expect(
      await feedback.setForSubmission({
        classroomId: X.classroomId,
        gitRepoAssignmentId: own.submissionId,
        body: 'Self-praise.',
        actor: actorOf(X.teacherId),
      })
    ).toEqual({ ok: false, reason: 'self', audit: { written: 0, missed: 0 } });

    const team = await makeSubmission(X, { teamMemberIds: [X.teacherId, X.studentId] });
    expect(
      await feedback.setForSubmission({
        classroomId: X.classroomId,
        gitRepoAssignmentId: team.submissionId,
        body: 'Team self-praise.',
        actor: actorOf(X.teacherId),
      })
    ).toMatchObject({ ok: false, reason: 'self' });

    expect(await storedFor(own.submissionId)).toBeNull();
    expect(await storedFor(team.submissionId)).toBeNull();
    expect(await rowsFor(team.submissionId)).toEqual([]);

    // Someone not on the team writes it.
    expect(
      await feedback.setForSubmission({
        classroomId: X.classroomId,
        gitRepoAssignmentId: team.submissionId,
        body: 'From the TA.',
        actor: actorOf(X.otherStudentId),
      })
    ).toMatchObject({ ok: true, changed: true });
  });

  it('refuses a submission whose feedback goes on the issue, and an over-long text', async () => {
    const issue = await makeSubmission(X, { submissionMode: 'ISSUE', feedbackPlace: 'ISSUE' });
    expect(
      await feedback.setForSubmission({
        classroomId: X.classroomId,
        gitRepoAssignmentId: issue.submissionId,
        body: 'Here?',
        actor: actorOf(X.teacherId),
      })
    ).toEqual({
      ok: false,
      reason: 'wrong_place',
      place: 'ISSUE',
      audit: { written: 0, missed: 0 },
    });

    const { submissionId } = await makeSubmission(X);
    expect(
      await feedback.setForSubmission({
        classroomId: X.classroomId,
        gitRepoAssignmentId: submissionId,
        body: 'x'.repeat(SUBMISSION_FEEDBACK_MAX_CHARS + 1),
        actor: actorOf(X.teacherId),
      })
    ).toMatchObject({ ok: false, reason: 'too_long' });
    // At the cap exactly, and with surrounding blanks, it is stored.
    expect(
      await feedback.setForSubmission({
        classroomId: X.classroomId,
        gitRepoAssignmentId: submissionId,
        body: ` ${'x'.repeat(SUBMISSION_FEEDBACK_MAX_CHARS)} `,
        actor: actorOf(X.teacherId),
      })
    ).toMatchObject({ ok: true, changed: true });
    expect(await storedFor(issue.submissionId)).toBeNull();
  });

  it('changing the place keeps the stored text, but staff reads show it only In Classmoji', async () => {
    const { submissionId, assignment } = await makeSubmission(X, { submissionMode: 'ISSUE' });
    await feedback.setForSubmission({
      classroomId: X.classroomId,
      gitRepoAssignmentId: submissionId,
      body: 'Kept.',
      actor: actorOf(X.teacherId),
    });
    await prisma.assignment.update({
      where: { id: assignment.id },
      data: { feedback_place: 'ISSUE' },
    });

    expect(await storedFor(submissionId)).toMatchObject({ body: 'Kept.' });
    const read = await feedback.findForStaff({
      classroomId: X.classroomId,
      gitRepoAssignmentId: submissionId,
      viewerId: X.teacherId,
    });
    expect(read).toEqual({
      gitRepoAssignmentId: submissionId,
      isOwnSubmission: false,
      withheld: false,
      feedback: null,
    });
    const many = await feedback.findManyForStaff({
      classroomId: X.classroomId,
      gitRepoAssignmentIds: [submissionId],
      viewerId: X.teacherId,
    });
    expect(many.get(submissionId)?.feedback).toBeNull();
    expect(
      await feedback.idsWithFeedbackForStaff({
        classroomId: X.classroomId,
        gitRepoAssignmentIds: [submissionId],
        viewerId: X.teacherId,
      })
    ).toEqual(new Set());

    // Back to In Classmoji: the kept text shows again.
    await prisma.assignment.update({
      where: { id: assignment.id },
      data: { feedback_place: 'IN_APP' },
    });
    const back = await feedback.findForStaff({
      classroomId: X.classroomId,
      gitRepoAssignmentId: submissionId,
      viewerId: X.teacherId,
    });
    expect(back?.feedback?.body).toBe('Kept.');
  });

  it("withholds a staff member's own feedback until the grades are released", async () => {
    const own = await makeSubmission(X, { studentId: X.teacherId });
    const teamOwn = await makeSubmission(X, { teamMemberIds: [X.teacherId, X.studentId] });
    const other = await makeSubmission(X);
    for (const id of [own.submissionId, teamOwn.submissionId, other.submissionId]) {
      await prisma.submissionFeedback.create({
        data: { git_repo_assignment_id: id, body: `About ${id}`, author_id: X.otherStudentId },
      });
    }

    const ids = [own.submissionId, teamOwn.submissionId, other.submissionId];
    const reads = await feedback.findManyForStaff({
      classroomId: X.classroomId,
      gitRepoAssignmentIds: ids,
      viewerId: X.teacherId,
    });
    expect(reads.get(own.submissionId)).toEqual({
      gitRepoAssignmentId: own.submissionId,
      isOwnSubmission: true,
      withheld: true,
      feedback: null,
    });
    expect(reads.get(teamOwn.submissionId)).toMatchObject({ withheld: true, feedback: null });
    expect(reads.get(other.submissionId)).toMatchObject({
      isOwnSubmission: false,
      withheld: false,
      feedback: { body: `About ${other.submissionId}`, author: { id: X.otherStudentId } },
    });
    expect(
      await feedback.idsWithFeedbackForStaff({
        classroomId: X.classroomId,
        gitRepoAssignmentIds: ids,
        viewerId: X.teacherId,
      })
    ).toEqual(new Set([other.submissionId]));

    // Another teacher (user B) is not withheld anything.
    const forB = await feedback.findManyForStaff({
      classroomId: X.classroomId,
      gitRepoAssignmentIds: ids,
      viewerId: X.otherStudentId,
    });
    expect([...forB.values()].every(r => !r.withheld && r.feedback)).toBe(true);

    // Released: the viewer reads their own.
    await prisma.assignment.updateMany({
      where: { git_repo_assignments: { some: { id: own.submissionId } } },
      data: { grades_released: true },
    });
    const released = await feedback.findForStaff({
      classroomId: X.classroomId,
      gitRepoAssignmentId: own.submissionId,
      viewerId: X.teacherId,
    });
    expect(released).toMatchObject({ isOwnSubmission: true, withheld: false });
    expect(released?.feedback?.body).toBe(`About ${own.submissionId}`);
  });

  it('students read only their own released texts (user A vs user B, teams included)', async () => {
    const released = await makeSubmission(X, { gradesReleased: true });
    const unreleased = await makeSubmission(X, { gradesReleased: false });
    const teamReleased = await makeSubmission(X, {
      gradesReleased: true,
      teamMemberIds: [X.studentId],
    });
    for (const { submissionId } of [released, unreleased, teamReleased]) {
      await prisma.submissionFeedback.create({
        data: {
          git_repo_assignment_id: submissionId,
          body: `Text ${submissionId}`,
          author_id: X.teacherId,
        },
      });
    }
    // The caller claims every row is released and In Classmoji: the query checks again.
    const claimed = [released, unreleased, teamReleased].map(s => ({
      id: s.submissionId,
      assignment: { grades_released: true, feedback_place: 'IN_APP' },
    }));

    const forA = await feedback.releasedTextsForStudent({
      userId: X.studentId,
      submissions: claimed,
    });
    expect([...forA.keys()].sort()).toEqual(
      [released.submissionId, teamReleased.submissionId].sort()
    );
    expect(forA.get(released.submissionId)).toMatchObject({
      body: `Text ${released.submissionId}`,
      authorName: 'Name teacher-x',
    });

    const forB = await feedback.releasedTextsForStudent({
      userId: X.otherStudentId,
      submissions: claimed,
    });
    expect(forB.size).toBe(0);
  });

  it('students lose a team text when they leave the team, and never get one kept from an In Classmoji place', async () => {
    const team = await makeSubmission(X, {
      gradesReleased: true,
      teamMemberIds: [X.studentId, X.otherStudentId],
    });
    const issuePlace = await makeSubmission(X, {
      gradesReleased: true,
      submissionMode: 'ISSUE',
    });
    for (const { submissionId } of [team, issuePlace]) {
      await prisma.submissionFeedback.create({
        data: { git_repo_assignment_id: submissionId, body: 'Text.', author_id: X.teacherId },
      });
    }
    // The text above was stored while In Classmoji; the place then moved to the issue.
    await prisma.assignment.update({
      where: { id: issuePlace.assignment.id },
      data: { feedback_place: 'ISSUE' },
    });
    const claimed = [team, issuePlace].map(s => ({
      id: s.submissionId,
      assignment: { grades_released: true, feedback_place: 'IN_APP' },
    }));

    const before = await feedback.releasedTextsForStudent({
      userId: X.otherStudentId,
      submissions: claimed,
    });
    expect([...before.keys()]).toEqual([team.submissionId]);

    const { git_repo } = await prisma.gitRepoAssignment.findUniqueOrThrow({
      where: { id: team.submissionId },
      select: { git_repo: { select: { team_id: true } } },
    });
    await prisma.teamMembership.deleteMany({
      where: { user_id: X.otherStudentId, team_id: git_repo.team_id! },
    });
    const after = await feedback.releasedTextsForStudent({
      userId: X.otherStudentId,
      submissions: claimed,
    });
    expect(after.size).toBe(0);
    // The member who stayed still reads it.
    const stayed = await feedback.releasedTextsForStudent({
      userId: X.studentId,
      submissions: claimed,
    });
    expect([...stayed.keys()]).toEqual([team.submissionId]);
  });

  it('updateInClassroom: Issue is refused on a push row; a move to push resets an Issue place', async () => {
    const push = await makeSubmission(X, { submissionMode: 'REPO' });
    await expect(
      assignmentService.updateInClassroom(push.assignment.id, X.classroomId, {
        feedback_place: 'ISSUE',
      })
    ).rejects.toMatchObject({ name: 'FeedbackPlaceError', reason: 'issue_needs_issue_mode' });
    expect(
      (await prisma.assignment.findUniqueOrThrow({ where: { id: push.assignment.id } }))
        .feedback_place
    ).toBe('IN_APP');

    // A fresh ISSUE-mode assignment with no submission rows yet, its place on the issue.
    const n = ++serial;
    const repository = await prisma.repository.create({
      data: {
        classroom_id: X.classroomId,
        title: `flip-${n}-${suite}`,
        template: 'org/template',
        type: 'INDIVIDUAL',
      },
      select: { id: true },
    });
    const issueRow = await prisma.assignment.create({
      data: {
        module_id: X.moduleId,
        type: 'REPO',
        submission_mode: 'ISSUE',
        feedback_place: 'ISSUE',
        repository_id: repository.id,
        title: `Flip ${n}`,
      },
      select: { id: true },
    });

    // Another classroom cannot reach it.
    await expect(
      assignmentService.updateInClassroom(issueRow.id, Y.classroomId, { submission_mode: 'REPO' })
    ).rejects.toThrow(/not found/);

    const updated = await assignmentService.updateInClassroom(issueRow.id, X.classroomId, {
      submission_mode: 'REPO',
    });
    expect(updated.feedbackPlaceReset).toBe(true);
    expect(updated).toMatchObject({ submission_mode: 'REPO', feedback_place: 'IN_APP' });
    expect(
      await prisma.assignment.findUniqueOrThrow({
        where: { id: issueRow.id },
        select: { submission_mode: true, feedback_place: true },
      })
    ).toEqual({ submission_mode: 'REPO', feedback_place: 'IN_APP' });

    // Back to issue submission: In Classmoji stays, nothing is reset.
    const back = await assignmentService.updateInClassroom(issueRow.id, X.classroomId, {
      submission_mode: 'ISSUE',
    });
    expect(back.feedbackPlaceReset).toBe(false);
    expect(back.feedback_place).toBe('IN_APP');
  });

  it('the text goes with its submission', async () => {
    const { submissionId } = await makeSubmission(X);
    await feedback.setForSubmission({
      classroomId: X.classroomId,
      gitRepoAssignmentId: submissionId,
      body: 'Gone soon.',
      actor: actorOf(X.teacherId),
    });
    await prisma.gitRepoAssignment.delete({ where: { id: submissionId } });
    expect(await storedFor(submissionId)).toBeNull();
  });
});
