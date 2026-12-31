/**
 * Team hand-ins (a SUBMISSION assignment with `team_tag_id`) against a REAL
 * Postgres:
 *
 *   - only a file upload assignment takes a team tag, and only a tag of its
 *     own classroom; a tag in use is not deleted;
 *   - any member hands in for the team: one row per assignment and team, the
 *     member who handed in last on it, also when two members submit at once;
 *   - a member of team A never reads team B's hand-in, file or thread; a
 *     student no team has cannot hand in and has no thread;
 *   - staff see one row per team and the students without a team; one grade
 *     reaches each member's grade items and gradebook cell; a staff member on
 *     the team cannot grade it;
 *   - the hand-in follows the team's current members: someone moved to
 *     another team loses the old team's work and gets the new one's;
 *   - classroom X never reaches classroom Y's team hand-ins;
 *   - an individual assignment beside it is untouched.
 *
 * SAFETY: fixtures are namespaced with a fresh uuid and torn down in afterAll.
 * Skipped unless DATABASE_URL names a LOCAL, non-shared database.
 */

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';

vi.mock('@trigger.dev/sdk', () => ({ tasks: { trigger: vi.fn() } }));

const DATABASE_URL = process.env.DATABASE_URL ?? '';
const isLocal = /@(localhost|127\.0\.0\.1)[:/]/.test(DATABASE_URL);
const isSharedDevDb = /\/classmoji(\?|$)/.test(DATABASE_URL);
const RUN = Boolean(DATABASE_URL) && isLocal && !isSharedDevDb;

const SECRET = 'the alpha team notes nobody else may read';

describe.skipIf(!RUN)('team hand-ins, against the database', () => {
  const suite = randomUUID().slice(0, 8);
  const userIds: string[] = [];
  const orgIds: string[] = [];
  let prisma: ReturnType<(typeof import('@classmoji/database'))['default']>;
  let svc: typeof import('../assignmentSubmission.service.ts');
  let comments: typeof import('../assignmentSubmissionComment.service.ts');
  let assignments: typeof import('../assignment.service.ts');
  let tags: typeof import('../organizationTag.service.ts');

  // Classroom X: owner; a teacher who is also a student (on Beta); students
  // A and B (team Alpha), C (team Beta), E (no team), F (team Gamma, of another
  // tag). Classroom Y: its own owner, student and team.
  const ids = {} as Record<
    | 'owner'
    | 'teacher'
    | 'a'
    | 'b'
    | 'c'
    | 'e'
    | 'f'
    | 'ownerY'
    | 'sy'
    | 'x'
    | 'y'
    | 'moduleX'
    | 'tag'
    | 'otherTag'
    | 'tagY'
    | 'alpha'
    | 'beta'
    | 'gamma'
    | 'teamY'
    | 'teamWork'
    | 'solo'
    | 'teamWorkY',
    string
  >;

  const actor = (userId: string, role: 'OWNER' | 'TEACHER' | 'STUDENT') => ({
    userId,
    role,
    tool: 'test:team-handins',
  });

  const makeUser = async (label: string) => {
    const { id } = await prisma.user.create({
      data: { email: `th-${label}-${suite}@example.test`, name: `Team ${label}` },
      select: { id: true },
    });
    userIds.push(id);
    return id;
  };

  const makeClassroom = async (label: string, ownerId: string) => {
    const org = await prisma.gitOrganization.create({
      data: {
        provider: 'GITHUB',
        provider_id: `th:${label}-${suite}`,
        login: `th-${label}-${suite}`,
      },
      select: { id: true },
    });
    orgIds.push(org.id);
    const classroom = await prisma.classroom.create({
      data: {
        name: `Teams ${label} ${suite}`,
        slug: `th-${label}-${suite}`,
        git_org_id: org.id,
        students_use_git: false,
        created_by: ownerId,
        status: 'ACTIVE',
        content_namespace: `th-${label}-${suite}`,
        content_repo: `content-${label}-${suite}`,
      },
      select: { id: true },
    });
    await prisma.emojiMapping.createMany({
      data: [
        { classroom_id: classroom.id, emoji: 'star', grade: 100 },
        { classroom_id: classroom.id, emoji: 'thumbsup', grade: 80 },
      ],
    });
    return classroom.id;
  };

  const member = (classroomId: string, userId: string, role: string) =>
    prisma.classroomMembership.create({
      data: {
        classroom_id: classroomId,
        user_id: userId,
        role: role as 'STUDENT',
        has_accepted_invite: true,
      },
    });

  const makeTag = async (classroomId: string, name: string) =>
    (await prisma.tag.create({ data: { classroom_id: classroomId, name }, select: { id: true } }))
      .id;

  const makeTeam = async (
    classroomId: string,
    name: string,
    tagId: string,
    memberIds: string[]
  ) => {
    const team = await prisma.team.create({
      data: { classroom_id: classroomId, name, slug: `${name.toLowerCase()}-${suite}` },
      select: { id: true },
    });
    await prisma.teamTag.create({ data: { team_id: team.id, tag_id: tagId } });
    for (const user_id of memberIds) {
      await prisma.teamMembership.create({ data: { team_id: team.id, user_id } });
    }
    return team.id;
  };

  const submit = (studentId: string, assignmentId: string, body: string, classroomId = ids.x) =>
    svc.submitOwn({
      classroomId,
      assignmentId,
      studentId,
      body,
      actor: actor(studentId, 'STUDENT'),
    });

  const own = (studentId: string, assignmentId = ids.teamWork) =>
    svc.findOwn({ classroomId: ids.x, assignmentId, studentId });

  const rowsOf = (assignmentId: string) =>
    prisma.assignmentSubmission.findMany({
      where: { assignment_id: assignmentId },
      select: { id: true, team_id: true, student_id: true, submit_count: true, body: true },
    });

  beforeAll(async () => {
    prisma = (await import('@classmoji/database')).default();
    svc = await import('../assignmentSubmission.service.ts');
    comments = await import('../assignmentSubmissionComment.service.ts');
    assignments = await import('../assignment.service.ts');
    tags = await import('../organizationTag.service.ts');

    for (const who of ['owner', 'teacher', 'a', 'b', 'c', 'e', 'f', 'ownerY', 'sy'] as const) {
      ids[who] = await makeUser(who);
    }
    ids.x = await makeClassroom('x', ids.owner);
    ids.y = await makeClassroom('y', ids.ownerY);
    await member(ids.x, ids.owner, 'OWNER');
    await member(ids.x, ids.teacher, 'TEACHER');
    await member(ids.x, ids.teacher, 'STUDENT');
    for (const who of ['a', 'b', 'c', 'e', 'f'] as const) await member(ids.x, ids[who], 'STUDENT');
    await member(ids.y, ids.ownerY, 'OWNER');
    await member(ids.y, ids.sy, 'STUDENT');

    ids.tag = await makeTag(ids.x, 'Project teams');
    ids.otherTag = await makeTag(ids.x, 'Lab pairs');
    ids.tagY = await makeTag(ids.y, 'Project teams');
    ids.alpha = await makeTeam(ids.x, 'Alpha', ids.tag, [ids.a, ids.b]);
    ids.beta = await makeTeam(ids.x, 'Beta', ids.tag, [ids.c, ids.teacher]);
    ids.gamma = await makeTeam(ids.x, 'Gamma', ids.otherTag, [ids.f]);
    ids.teamY = await makeTeam(ids.y, 'Alpha', ids.tagY, [ids.sy]);

    ids.moduleX = (
      await prisma.module.create({
        data: { classroom_id: ids.x, title: 'M', is_published: true },
        select: { id: true },
      })
    ).id;
    const moduleY = await prisma.module.create({
      data: { classroom_id: ids.y, title: 'M', is_published: true },
      select: { id: true },
    });
    ids.teamWork = (
      await assignments.createInClassroom(ids.x, {
        module_id: ids.moduleX,
        type: 'SUBMISSION',
        title: 'Team project',
        weight: 10,
        is_published: true,
        team_tag_id: ids.tag,
      })
    ).id;
    ids.solo = (
      await assignments.createInClassroom(ids.x, {
        module_id: ids.moduleX,
        type: 'SUBMISSION',
        title: 'Solo essay',
        weight: 10,
        is_published: true,
      })
    ).id;
    ids.teamWorkY = (
      await assignments.createInClassroom(ids.y, {
        module_id: moduleY.id,
        type: 'SUBMISSION',
        title: 'Team project Y',
        weight: 10,
        is_published: true,
        team_tag_id: ids.tagY,
      })
    ).id;
  });

  afterAll(async () => {
    if (!userIds.length) return;
    await prisma.auditLog.deleteMany({
      where: { OR: [{ user_id: { in: userIds } }, { classroom_id: { in: [ids.x, ids.y] } }] },
    });
    await prisma.classroom.deleteMany({ where: { id: { in: [ids.x, ids.y].filter(Boolean) } } });
    await prisma.gitOrganization.deleteMany({ where: { id: { in: orgIds } } });
    await prisma.user.deleteMany({ where: { id: { in: userIds } } });
  });

  it('takes a team tag only on a file upload assignment, and only a tag of its classroom', async () => {
    const base = { module_id: ids.moduleX, title: 'Nope', weight: 1 };
    await expect(
      assignments.createInClassroom(ids.x, { ...base, type: 'SUBMISSION', team_tag_id: ids.tagY })
    ).rejects.toMatchObject({ name: 'TeamAssignmentError', reason: 'not_classroom_tag' });
    await expect(
      assignments.createInClassroom(ids.x, { ...base, type: 'SUBMISSION', team_tag_id: 'nope' })
    ).rejects.toMatchObject({ reason: 'not_classroom_tag' });
    const form = await prisma.form.findFirst({ select: { id: true } });
    await expect(
      assignments.createInClassroom(ids.x, {
        ...base,
        type: 'FORM',
        form_id: form?.id ?? randomUUID(),
        team_tag_id: ids.tag,
      })
    ).rejects.toThrow();
    expect(await prisma.assignment.count({ where: { title: 'Nope' } })).toBe(0);
    expect(
      (await prisma.assignment.findUniqueOrThrow({ where: { id: ids.teamWork } })).team_tag_id
    ).toBe(ids.tag);
    expect(
      (await prisma.assignment.findUniqueOrThrow({ where: { id: ids.solo } })).team_tag_id
    ).toBeNull();
  });

  it('does not delete a tag a team assignment uses', async () => {
    const result = await tags.deleteInClassroom(ids.x, ids.tag, actor(ids.owner, 'OWNER'));
    expect(result).toMatchObject({ tag: null, inUse: true });
    expect(await prisma.tag.count({ where: { id: ids.tag } })).toBe(1);
  });

  it('shows a member their team, and a student without one that they have none', async () => {
    const a = await own(ids.a);
    expect(a).toMatchObject({ noTeam: false, submission: null, team: { id: ids.alpha } });
    expect(a!.team!.members.map(m => m.id).sort()).toEqual([ids.a, ids.b].sort());
    // E is on no team; F is on a team of another tag.
    for (const who of [ids.e, ids.f]) {
      expect(await own(who)).toMatchObject({ noTeam: true, team: null, submission: null });
    }
    // The individual assignment knows no teams.
    expect(await own(ids.a, ids.solo)).toMatchObject({ noTeam: false, team: null });
  });

  it('refuses a hand-in and an upload from a student without a team', async () => {
    for (const who of [ids.e, ids.f]) {
      expect(await submit(who, ids.teamWork, 'mine')).toMatchObject({
        ok: false,
        reason: 'no_team',
      });
      expect(
        await svc.startUpload({
          classroomId: ids.x,
          assignmentId: ids.teamWork,
          studentId: who,
          filename: 'a.txt',
          contentType: 'text/plain',
          sizeBytes: 10,
        })
      ).toMatchObject({ ok: false, reason: 'no_team' });
    }
    expect(await rowsOf(ids.teamWork)).toHaveLength(0);
  });

  it('keeps one hand-in per team, whoever on it submits', async () => {
    expect(await submit(ids.a, ids.teamWork, SECRET)).toMatchObject({ ok: true });
    let rows = await rowsOf(ids.teamWork);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ team_id: ids.alpha, student_id: ids.a, submit_count: 1 });

    // B sees A's hand-in as the team's, and replaces it.
    const seen = await own(ids.b);
    expect(seen!.submission).toMatchObject({ body: SECRET, submittedBy: { id: ids.a } });
    expect(await submit(ids.b, ids.teamWork, `${SECRET} v2`)).toMatchObject({ ok: true });
    rows = await rowsOf(ids.teamWork);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ team_id: ids.alpha, student_id: ids.b, submit_count: 2 });
    expect((await own(ids.a))!.submission).toMatchObject({
      body: `${SECRET} v2`,
      submittedBy: { id: ids.b },
    });

    // The audit rows name the team, never the text.
    const audit = await prisma.auditLog.findMany({
      where: { classroom_id: ids.x, resource_type: 'ASSIGNMENT_SUBMISSION' },
      select: { data: true },
    });
    expect(audit.length).toBeGreaterThanOrEqual(2);
    expect(JSON.stringify(audit)).toContain(ids.alpha);
    expect(JSON.stringify(audit)).not.toContain('alpha team notes');
  });

  it('makes one row when two members of a team submit at the same moment', async () => {
    const results = await Promise.all([
      submit(ids.c, ids.teamWork, 'beta from c'),
      submit(ids.teacher, ids.teamWork, 'beta from the teacher'),
    ]);
    expect(results.every(r => r.ok)).toBe(true);
    const beta = (await rowsOf(ids.teamWork)).filter(r => r.team_id === ids.beta);
    expect(beta).toHaveLength(1);
    expect(beta[0]!.submit_count).toBe(2);
  });

  it('allows at most one row per team and per student, in the database', async () => {
    const row = {
      assignment_id: ids.teamWork,
      classroom_id: ids.x,
      body: 'dup',
      submitted_at: new Date(),
      first_submitted_at: new Date(),
    };
    await expect(
      prisma.assignmentSubmission.create({
        data: { ...row, student_id: ids.e, team_id: ids.alpha },
      })
    ).rejects.toThrow();
    await prisma.assignmentSubmission.create({
      data: { ...row, assignment_id: ids.solo, student_id: ids.e },
    });
    await expect(
      prisma.assignmentSubmission.create({
        data: { ...row, assignment_id: ids.solo, student_id: ids.e },
      })
    ).rejects.toThrow();
    await prisma.assignmentSubmission.deleteMany({
      where: { assignment_id: ids.solo, student_id: ids.e },
    });
  });

  it("never shows team B's member team A's hand-in or its files", async () => {
    const alphaRow = (await rowsOf(ids.teamWork)).find(r => r.team_id === ids.alpha)!;
    const file = await prisma.assignmentSubmissionFile.create({
      data: {
        submission_id: alphaRow.id,
        filename: 'report.pdf',
        content_type: 'application/pdf',
        size_bytes: 12,
        storage_key: `h/${ids.x}/${alphaRow.id}/${randomUUID()}`,
      },
      select: { id: true },
    });
    const get = (viewerId: string, viewerIsTeachingTeam = false, classroomId = ids.x) =>
      svc.findFileForDownload({ classroomId, fileId: file.id, viewerId, viewerIsTeachingTeam });

    // Both members of Alpha, as their own.
    expect(await get(ids.a)).toMatchObject({ isOwn: true });
    expect(await get(ids.b)).toMatchObject({ isOwn: true });
    // Beta's member, a student without a team, and another tag's team: nothing.
    for (const who of [ids.c, ids.e, ids.f]) expect(await get(who)).toBeNull();
    // The teaching team, as a staff read; never through another classroom.
    expect(await get(ids.owner, true)).toMatchObject({ isOwn: false });
    expect(await get(ids.ownerY, true, ids.y)).toBeNull();
    expect(await get(ids.sy, false, ids.y)).toBeNull();

    // C also joins Alpha later: their team on this assignment stays Beta (the
    // one joined first), so Alpha's file is still not theirs.
    const extra = await prisma.teamMembership.create({
      data: { team_id: ids.alpha, user_id: ids.c },
      select: { id: true },
    });
    expect(await get(ids.c)).toBeNull();
    await prisma.teamMembership.delete({ where: { id: extra.id } });

    // C's own view is Beta's hand-in, without a word of Alpha's.
    const c = await own(ids.c);
    expect(c!.team).toMatchObject({ id: ids.beta });
    expect(JSON.stringify(c)).not.toContain('alpha team notes');
    const states = await svc.ownStatesForStudent({
      classroomId: ids.x,
      studentId: ids.e,
      assignments: [{ id: ids.teamWork, student_deadline: null }],
    });
    expect(states.size).toBe(0);
  });

  it('lists one row per team for staff, then the students without a team', async () => {
    const listed = await svc.listForStaff({
      classroomId: ids.x,
      assignmentId: ids.teamWork,
      viewerId: ids.owner,
    });
    const rows = listed!.rows;
    const teams = rows.filter(r => r.team);
    expect(teams.map(r => r.team!.name)).toEqual(['Alpha', 'Beta']);
    expect(teams.every(r => r.submission !== null && !r.noTeam)).toBe(true);
    expect(teams[0]!.team!.members.map(m => m.id).sort()).toEqual([ids.a, ids.b].sort());
    const without = rows.filter(r => r.noTeam);
    expect(without.map(r => r.student.id).sort()).toEqual([ids.e, ids.f].sort());
    expect(without.every(r => r.submission === null && r.team === null)).toBe(true);
    // Nobody is listed twice.
    expect(rows).toHaveLength(4);

    // Another classroom's staff get nothing of it.
    expect(
      await svc.listForStaff({
        classroomId: ids.y,
        assignmentId: ids.teamWork,
        viewerId: ids.ownerY,
      })
    ).toBeNull();
  });

  it('counts a team once among what waits, not its member’s, nor a team out of the set', async () => {
    const waitingFor = async (viewerId: string) =>
      (await svc.waitingForStaff(ids.x, viewerId)).find(r => r.id === ids.teamWork)?.waiting ?? 0;
    expect(await waitingFor(ids.owner)).toBe(2);
    // The teacher is on Beta.
    expect(await waitingFor(ids.teacher)).toBe(1);

    // Nor does the dashboard's share tell a member that their team is graded.
    const shareFor = async (viewerId: string) =>
      (await svc.gradingProgressForStaff(ids.x, viewerId)).find(r => r.id === ids.teamWork)
        ?.progress;
    const beta = { assignment_id: ids.teamWork, team_id: ids.beta };
    await prisma.assignmentSubmission.updateMany({ where: beta, data: { grade_emoji: 'star' } });
    expect(await shareFor(ids.owner)).toBe(50);
    expect(await shareFor(ids.teacher)).toBe(0);
    await prisma.assignmentSubmission.updateMany({ where: beta, data: { grade_emoji: null } });

    // Alpha leaves the set: its page lists it no more, so it waits for nobody.
    await prisma.teamTag.deleteMany({ where: { team_id: ids.alpha, tag_id: ids.tag } });
    expect(await waitingFor(ids.owner)).toBe(1);
    await prisma.teamTag.create({ data: { team_id: ids.alpha, tag_id: ids.tag } });

    // A team is a test one only when every member is a test student.
    const asTest = (userIds: string[], is_test_student: boolean) =>
      prisma.classroomMembership.updateMany({
        where: { classroom_id: ids.x, user_id: { in: userIds }, role: 'STUDENT' },
        data: { is_test_student },
      });
    const alphaIsTest = async () =>
      (await svc.listForStaff({
        classroomId: ids.x,
        assignmentId: ids.teamWork,
        viewerId: ids.owner,
      }))!.rows.find(r => r.team?.id === ids.alpha)!.isTestStudent;
    await asTest([ids.a], true);
    expect([await alphaIsTest(), await waitingFor(ids.owner)]).toEqual([false, 2]);
    await asTest([ids.b], true);
    expect([await alphaIsTest(), await waitingFor(ids.owner)]).toEqual([true, 1]);
    await asTest([ids.a, ids.b], false);
  });

  it('gives one grade to every member, and refuses a staff member on the team', async () => {
    const rows = await rowsOf(ids.teamWork);
    const alphaRow = rows.find(r => r.team_id === ids.alpha)!;
    const betaRow = rows.find(r => r.team_id === ids.beta)!;

    // The teacher is on Beta: its hand-in is their own.
    expect(
      await svc.setGrade({
        classroomId: ids.x,
        submissionId: betaRow.id,
        graderId: ids.teacher,
        emoji: 'star',
        actor: actor(ids.teacher, 'TEACHER'),
      })
    ).toMatchObject({ ok: false, reason: 'self' });
    expect(
      await svc.setFeedback({
        classroomId: ids.x,
        submissionId: betaRow.id,
        authorId: ids.teacher,
        text: 'well done us',
        actor: actor(ids.teacher, 'TEACHER'),
      })
    ).toMatchObject({ ok: false, reason: 'self' });
    expect(
      await svc.findForStaff({
        classroomId: ids.x,
        submissionId: betaRow.id,
        viewerId: ids.teacher,
      })
    ).toMatchObject({ isOwn: true, withheld: true, gradeEmoji: null });

    // Another classroom's owner cannot grade it.
    expect(
      await svc.setGrade({
        classroomId: ids.y,
        submissionId: alphaRow.id,
        graderId: ids.ownerY,
        emoji: 'star',
        actor: actor(ids.ownerY, 'OWNER'),
      })
    ).toMatchObject({ ok: false, reason: 'not_found' });

    expect(
      await svc.setGrade({
        classroomId: ids.x,
        submissionId: alphaRow.id,
        graderId: ids.owner,
        emoji: 'thumbsup',
        actor: actor(ids.owner, 'OWNER'),
      })
    ).toMatchObject({ ok: true, changed: true });

    const detail = await svc.findForStaff({
      classroomId: ids.x,
      submissionId: alphaRow.id,
      viewerId: ids.owner,
    });
    expect(detail).toMatchObject({
      isOwn: false,
      gradeEmoji: 'thumbsup',
      student: { id: ids.alpha, name: 'Alpha' },
      team: { id: ids.alpha, submittedBy: { id: ids.b } },
    });

    const items = await svc.loadHandInGradeItems({ classroomId: ids.x });
    const teamItem = (userId: string) =>
      (items.get(userId) ?? []).filter(i => JSON.stringify(i).includes(ids.teamWork));
    expect(teamItem(ids.a)).toHaveLength(1);
    expect(teamItem(ids.b)).toEqual(teamItem(ids.a));
    // Beta is not graded, and the students without a team handed nothing in.
    for (const who of [ids.c, ids.e, ids.f]) expect(teamItem(who)).toHaveLength(0);

    const cells = (await svc.submittedForGradebook(ids.x))[ids.teamWork]!;
    expect(cells[ids.a]).toEqual({ submitted: true, graded: true });
    expect(cells[ids.b]).toEqual({ submitted: true, graded: true });
    expect(cells[ids.c]).toEqual({ submitted: true, graded: false });
    expect(cells[ids.e]).toBeUndefined();
    expect(cells[ids.f]).toBeUndefined();

    // The teacher is on Beta: Beta's unreleased grade is withheld from them on
    // every member's row, not only their own. The owner reads it.
    await prisma.assignmentSubmission.updateMany({
      where: { assignment_id: ids.teamWork, team_id: ids.beta },
      data: { grade_emoji: 'star' },
    });
    const asTeacher = (await svc.submittedForGradebook(ids.x, { viewerId: ids.teacher }))[
      ids.teamWork
    ]!;
    expect(asTeacher[ids.c]).toEqual({ submitted: true, graded: false });
    expect(asTeacher[ids.teacher]).toEqual({ submitted: true, graded: false });
    expect(asTeacher[ids.a]).toEqual({ submitted: true, graded: true });
    const teacherItems = await svc.loadHandInGradeItems({
      classroomId: ids.x,
      userIds: [ids.c],
      viewerId: ids.teacher,
    });
    expect(JSON.stringify([...teacherItems])).not.toContain(ids.teamWork);
    const ownerItems = await svc.loadHandInGradeItems({
      classroomId: ids.x,
      userIds: [ids.c],
      viewerId: ids.owner,
    });
    expect(JSON.stringify([...ownerItems])).toContain(ids.teamWork);
    const asOwner = (await svc.submittedForGradebook(ids.x, { viewerId: ids.owner }))[
      ids.teamWork
    ]!;
    expect(asOwner[ids.c]).toEqual({ submitted: true, graded: true });
    await prisma.assignmentSubmission.updateMany({
      where: { assignment_id: ids.teamWork, team_id: ids.beta },
      data: { grade_emoji: null },
    });

    // Graded: no member changes it any more.
    expect(await submit(ids.a, ids.teamWork, 'late change')).toMatchObject({
      ok: false,
      reason: 'graded',
    });
    expect((await own(ids.b))!.submission).toMatchObject({ frozen: true });
  });

  it('keeps one comment thread per team', async () => {
    const add = (authorId: string, ownerId: string, body: string, classroomId = ids.x) =>
      comments.addComment({
        classroomId,
        assignmentId: ids.teamWork,
        ownerId,
        authorId,
        body,
        actor: actor(authorId, 'STUDENT'),
      });
    const read = (viewerId: string, ownerId: string, classroomId = ids.x) =>
      comments.listThread({ classroomId, assignmentId: ids.teamWork, ownerId, viewerId });

    const asked = await add(ids.a, ids.a, 'alpha asks about the rubric');
    expect(asked).toMatchObject({ ok: true, comment: { fromStaff: false } });
    // The owner answers, naming the team (or one of its members).
    expect(await add(ids.owner, ids.alpha, 'see section 2')).toMatchObject({
      ok: true,
      comment: { fromStaff: true },
    });

    const b = await read(ids.b, ids.b);
    expect(b).toMatchObject({ teamId: ids.alpha, studentId: null, isOwn: true });
    expect(b!.comments.map(c => c.body)).toEqual(['alpha asks about the rubric', 'see section 2']);
    expect((await read(ids.owner, ids.a))!.comments).toHaveLength(2);
    expect(await read(ids.owner, ids.alpha)).toMatchObject({ isOwn: false, teamId: ids.alpha });

    // Beta's member gets Beta's thread, even when they name Alpha or A.
    for (const named of [ids.c, ids.alpha, ids.a]) {
      const c = await read(ids.c, named);
      expect(c).toMatchObject({ teamId: ids.beta });
      expect(c!.comments).toHaveLength(0);
    }
    expect(await add(ids.c, ids.alpha, 'beta speaking')).toMatchObject({ ok: true });
    expect((await read(ids.a, ids.a))!.comments).toHaveLength(2);
    // C cannot delete a comment of Alpha's thread.
    expect(
      await comments.deleteComment({
        classroomId: ids.x,
        assignmentId: ids.teamWork,
        commentId: asked.ok ? asked.comment.id : '',
        callerId: ids.c,
        actor: actor(ids.c, 'STUDENT'),
      })
    ).toMatchObject({ ok: false, reason: 'not_found' });

    // No team, no thread; another classroom, nothing.
    for (const who of [ids.e, ids.f]) {
      expect(await read(who, who)).toBeNull();
      expect(await add(who, ids.alpha, 'let me in')).toMatchObject({
        ok: false,
        reason: 'not_found',
      });
    }
    expect(await read(ids.ownerY, ids.alpha, ids.y)).toBeNull();
    expect(await read(ids.owner, ids.teamY)).toBeNull();

    const stored = await prisma.assignmentSubmissionComment.findMany({
      where: { assignment_id: ids.teamWork },
      select: { team_id: true, student_id: true },
    });
    expect(stored.every(c => c.team_id !== null && c.student_id === null)).toBe(true);
  });

  it('follows the team: a member moved to another team loses the old one and gets the new', async () => {
    const asked = await prisma.assignmentSubmissionComment.findFirstOrThrow({
      where: { assignment_id: ids.teamWork, team_id: ids.alpha, author_id: ids.a },
      select: { id: true },
    });
    const alphaFile = await prisma.assignmentSubmissionFile.findFirstOrThrow({
      where: { submission: { team_id: ids.alpha, assignment_id: ids.teamWork } },
      select: { id: true },
    });
    // A leaves Alpha for Beta.
    await prisma.teamMembership.deleteMany({ where: { team_id: ids.alpha, user_id: ids.a } });
    await prisma.teamMembership.create({ data: { team_id: ids.beta, user_id: ids.a } });

    const a = await own(ids.a);
    expect(a!.team).toMatchObject({ id: ids.beta });
    expect(JSON.stringify(a)).not.toContain('alpha team notes');
    expect(
      await svc.findFileForDownload({
        classroomId: ids.x,
        fileId: alphaFile.id,
        viewerId: ids.a,
        viewerIsTeachingTeam: false,
      })
    ).toBeNull();
    expect(
      await comments.listThread({
        classroomId: ids.x,
        assignmentId: ids.teamWork,
        ownerId: ids.a,
        viewerId: ids.a,
      })
    ).toMatchObject({ teamId: ids.beta });
    // Their old comment stays in Alpha's thread, out of their reach.
    expect(
      await comments.deleteComment({
        classroomId: ids.x,
        assignmentId: ids.teamWork,
        commentId: asked.id,
        callerId: ids.a,
        actor: actor(ids.a, 'STUDENT'),
      })
    ).toMatchObject({ ok: false, reason: 'not_found' });

    // Alpha's grade stays with B alone; A now has Beta's ungraded hand-in.
    const cells = (await svc.submittedForGradebook(ids.x))[ids.teamWork]!;
    expect(cells[ids.b]).toEqual({ submitted: true, graded: true });
    expect(cells[ids.a]).toEqual({ submitted: true, graded: false });
    const items = await svc.loadHandInGradeItems({ classroomId: ids.x, userIds: [ids.a, ids.b] });
    const has = (userId: string) =>
      (items.get(userId) ?? []).some(i => JSON.stringify(i).includes(ids.teamWork));
    expect(has(ids.b)).toBe(true);
    expect(has(ids.a)).toBe(false);
  });

  it('leaves an individual assignment to each student', async () => {
    expect(await submit(ids.a, ids.solo, 'my own essay')).toMatchObject({ ok: true });
    expect(await submit(ids.e, ids.solo, 'another essay')).toMatchObject({ ok: true });
    const rows = await rowsOf(ids.solo);
    expect(rows).toHaveLength(2);
    expect(rows.every(r => r.team_id === null)).toBe(true);
    // A's teammates see nothing of A's own essay.
    expect((await own(ids.c, ids.solo))!.submission).toBeNull();
    const listed = await svc.listForStaff({
      classroomId: ids.x,
      assignmentId: ids.solo,
      viewerId: ids.owner,
    });
    expect(listed!.rows.every(r => r.team === null && !r.noTeam)).toBe(true);
    expect(
      listed!.rows
        .filter(r => r.submission)
        .map(r => r.student.id)
        .sort()
    ).toEqual([ids.a, ids.e].sort());
  });

  it('keeps a team’s work from a member whose invite is pending, and from a removed student', async () => {
    const pending = await makeUser('pending');
    const row = await prisma.classroomMembership.create({
      data: { classroom_id: ids.x, user_id: pending, role: 'STUDENT', has_accepted_invite: false },
      select: { id: true },
    });
    const team = await makeTeam(ids.x, 'Delta', ids.tag, [pending, ids.e]);
    expect(await submit(ids.e, ids.teamWork, 'delta notes')).toMatchObject({ ok: true });
    const thread = (viewerId: string) =>
      comments.listThread({
        classroomId: ids.x,
        assignmentId: ids.teamWork,
        ownerId: viewerId,
        viewerId,
      });

    // On the team, not yet in the class: the team is named, its work is not shown.
    const before = await own(pending);
    expect(before).toMatchObject({ team: { id: team }, submission: null });
    expect(JSON.stringify(before)).not.toContain('delta notes');
    expect(await thread(pending)).toBeNull();

    await prisma.classroomMembership.update({
      where: { id: row.id },
      data: { has_accepted_invite: true },
    });
    expect((await own(pending))!.submission).toMatchObject({ body: 'delta notes' });
    expect(await thread(pending)).not.toBeNull();

    // Removed from the class: off its teams too, so the team no longer lists them.
    const memberships = await import('../classroomMembership.service.ts');
    await memberships.remove(ids.x, pending, 'STUDENT');
    expect(await prisma.teamMembership.count({ where: { team_id: team, user_id: pending } })).toBe(
      0
    );
    expect((await own(ids.e))!.team!.members.map(m => m.id)).toEqual([ids.e]);
  });

  it('leaves a team taken out of the set unlisted and unopened until its tag is back', async () => {
    const delta = (await rowsOf(ids.teamWork)).find(r => r.body === 'delta notes')!;
    const open = () =>
      svc.findForStaff({ classroomId: ids.x, submissionId: delta.id, viewerId: ids.owner });
    const grade = () =>
      svc.setGrade({
        classroomId: ids.x,
        submissionId: delta.id,
        emoji: 'star',
        graderId: ids.owner,
        actor: actor(ids.owner, 'OWNER'),
      });
    expect(await open()).not.toBeNull();
    await prisma.teamTag.deleteMany({ where: { team_id: delta.team_id!, tag_id: ids.tag } });
    expect(await open()).toBeNull();
    expect(await grade()).toMatchObject({ ok: false, reason: 'not_found' });
    // The work is kept: with the tag back it opens again.
    await prisma.teamTag.create({ data: { team_id: delta.team_id!, tag_id: ids.tag } });
    expect(await open()).toMatchObject({ body: 'delta notes' });
  });

  it('shows classmates to each other as the class shows learner names, and staff in full', async () => {
    const settings = (learner_name_display: 'full' | 'first_initial') =>
      prisma.classroomSettings.upsert({
        where: { classroom_id: ids.x },
        create: { classroom_id: ids.x, learner_name_display },
        update: { learner_name_display },
      });
    // A team of its own, so the order of the tests above does not matter.
    const [ann, ben] = [await makeUser('Ann Lovelace'), await makeUser('Ben Hopper')];
    for (const id of [ann, ben]) await member(ids.x, id, 'STUDENT');
    const team = await makeTeam(ids.x, 'Lambda', ids.tag, [ann, ben]);
    expect(await submit(ann, ids.teamWork, 'our work')).toMatchObject({ ok: true });
    const say = (authorId: string, body: string) =>
      comments.addComment({
        classroomId: ids.x,
        assignmentId: ids.teamWork,
        ownerId: authorId === ids.owner ? team : authorId,
        authorId,
        body,
        actor: null,
      });
    const thread = async (viewerId: string) =>
      (await comments.listThread({
        classroomId: ids.x,
        assignmentId: ids.teamWork,
        ownerId: viewerId === ids.owner ? team : viewerId,
        viewerId,
      }))!.comments.map(c => c.author.name);
    expect(await say(ann, 'Is this right?')).toMatchObject({
      ok: true,
      comment: { author: { name: 'Team Ann Lovelace' } },
    });
    await say(ids.owner, 'Yes.');

    await settings('first_initial');
    try {
      const seen = await own(ben);
      expect(seen!.team!.members.map(m => m.name).sort()).toEqual(['Team Ben Hopper', 'Team L.']);
      expect(seen!.submission!.submittedBy).toEqual({ id: ann, name: 'Team L.' });
      expect(await thread(ben)).toEqual(['Team L.', 'Team owner']);
      // Themselves in full, and staff everyone.
      expect(await thread(ann)).toEqual(['Team Ann Lovelace', 'Team owner']);
      expect(await thread(ids.owner)).toEqual(['Team Ann Lovelace', 'Team owner']);
    } finally {
      await settings('full');
    }
    expect((await own(ben))!.submission!.submittedBy).toEqual({
      id: ann,
      name: 'Team Ann Lovelace',
    });
  });

  it("keeps classroom Y's team hand-ins to classroom Y", async () => {
    expect(await submit(ids.sy, ids.teamWorkY, 'y work', ids.y)).toMatchObject({ ok: true });
    const row = (await rowsOf(ids.teamWorkY))[0]!;
    expect(row.team_id).toBe(ids.teamY);
    expect(
      await svc.findForStaff({ classroomId: ids.x, submissionId: row.id, viewerId: ids.owner })
    ).toBeNull();
    // A student of X cannot hand in on Y's assignment, through either classroom.
    expect(await submit(ids.a, ids.teamWorkY, 'x intrudes', ids.y)).toMatchObject({ ok: false });
    expect(await submit(ids.a, ids.teamWorkY, 'x intrudes')).toMatchObject({
      ok: false,
      reason: 'not_found',
    });
    expect((await svc.submittedForGradebook(ids.x))[ids.teamWorkY]).toBeUndefined();
  });
});
