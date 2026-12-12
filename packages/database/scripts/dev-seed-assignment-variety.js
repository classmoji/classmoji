// Dev-only: rounds out the seeded Dev Classroom with a realistic spread of
// REPO assignments across several weeks/modules — some already graded and
// past their deadline, some open and due soon, some submitted but still
// ungraded, and one not yet released (its repository isn't published) — so
// the Assignments tab (and the gradebook, assignment detail page, etc.) has
// more than the two bare "Hello World" rows to work against.
//
// Idempotent, purely additive — safe to re-run. Requires `npm run db:seed`
// to have run first (reuses its classroom, TA and the three fake students).
import { createPgPrismaClient } from '../pgClient.ts';

const prisma = createPgPrismaClient(process.env.DATABASE_URL);
const SLUG = 'classmoji-dev-winter-2025';
const DAY = 24 * 60 * 60 * 1000;
const daysFromNow = n => new Date(Date.now() + n * DAY);

async function upsertModule(classroomId, title, position) {
  return prisma.module.upsert({
    where: { classroom_id_title: { classroom_id: classroomId, title } },
    update: { is_published: true, position },
    create: { classroom_id: classroomId, title, slug: title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)/g, ''), position, is_published: true },
  });
}

async function upsertRepo(classroomId, title) {
  return prisma.repository.upsert({
    where: { classroom_id_title: { classroom_id: classroomId, title } },
    update: {},
    create: {
      classroom_id: classroomId,
      title,
      template: `dev-org/${title}-template`,
      type: 'INDIVIDUAL',
      is_published: true,
    },
  });
}

async function upsertAssignment(moduleId, repositoryId, title, fields) {
  return prisma.assignment.upsert({
    where: { repository_id_title: { repository_id: repositoryId, title } },
    update: fields,
    create: { module_id: moduleId, type: 'REPO', repository_id: repositoryId, title, ...fields },
  });
}

/**
 * Links an already-published page to an assignment (the Assignments tab's
 * "materials" chips), and lists it in the assignment's own module (so it
 * also shows on the Modules page) — both idempotent. Looked up by title: a
 * fresh database has no pages yet (this script can't author real
 * git-backed page content), so this quietly does nothing until one exists
 * with that exact title.
 */
async function linkPageIfPresent(classroomId, moduleId, assignmentId, pageTitle) {
  const page = await prisma.page.findFirst({ where: { classroom_id: classroomId, title: pageTitle, is_draft: false } });
  if (!page) return null;
  const link = await prisma.pageLink.findFirst({ where: { page_id: page.id, assignment_id: assignmentId } });
  if (!link) await prisma.pageLink.create({ data: { page_id: page.id, assignment_id: assignmentId } });
  const item = await prisma.moduleItem.findFirst({ where: { module_id: moduleId, page_id: page.id } });
  if (!item) {
    const count = await prisma.moduleItem.count({ where: { module_id: moduleId } });
    await prisma.moduleItem.create({ data: { module_id: moduleId, item_type: 'PAGE', page_id: page.id, position: count } });
  }
  return page;
}

/** A student's GitRepo for `repository`, created if missing. */
async function upsertStudentRepo(classroomId, repositoryId, student, repoSlug) {
  return prisma.gitRepo.upsert({
    where: { provider_provider_id: { provider: 'GITHUB', provider_id: `fake-repo-${repoSlug}-${student.login}` } },
    update: {},
    create: {
      classroom_id: classroomId,
      repository_id: repositoryId,
      provider: 'GITHUB',
      provider_id: `fake-repo-${repoSlug}-${student.login}`,
      name: `${student.login}-${repoSlug}`,
      student_id: student.id,
      setup_finished_at: new Date(),
    },
  });
}

async function upsertSubmission(gitRepoId, assignmentId, idSlug, { status, closedAt, issueNumber }) {
  return prisma.gitRepoAssignment.upsert({
    where: { provider_provider_id: { provider: 'GITHUB', provider_id: `fake-issue-${idSlug}` } },
    update: { status, closed_at: closedAt ?? null },
    create: {
      git_repo_id: gitRepoId,
      assignment_id: assignmentId,
      provider: 'GITHUB',
      provider_id: `fake-issue-${idSlug}`,
      provider_issue_number: issueNumber,
      status,
      closed_at: closedAt ?? null,
    },
  });
}

async function gradeIfUngraded(gitRepoAssignmentId, graderId, emoji, amount, studentId, classroomId) {
  const existing = await prisma.assignmentGrade.findFirst({ where: { git_repo_assignment_id: gitRepoAssignmentId } });
  if (existing) return existing;
  const grade = await prisma.assignmentGrade.create({
    data: { git_repo_assignment_id: gitRepoAssignmentId, grader_id: graderId, emoji },
  });
  await prisma.tokenTransaction.create({
    data: {
      classroom_id: classroomId,
      student_id: studentId,
      git_repo_assignment_id: gitRepoAssignmentId,
      amount,
      type: 'GAIN',
      balance_after: amount,
    },
  });
  return grade;
}

/** Who is responsible for grading a submission — independent of whether it has a grade yet. */
async function assignGrader(gitRepoAssignmentId, graderId) {
  return prisma.gitRepoAssignmentGrader.upsert({
    where: { git_repo_assignment_id_grader_id: { git_repo_assignment_id: gitRepoAssignmentId, grader_id: graderId } },
    update: {},
    create: { git_repo_assignment_id: gitRepoAssignmentId, grader_id: graderId },
  });
}

/** The teaching team's one shared in-app feedback text on a submission. */
async function setFeedback(gitRepoAssignmentId, authorId, body) {
  return prisma.submissionFeedback.upsert({
    where: { git_repo_assignment_id: gitRepoAssignmentId },
    update: {},
    create: { git_repo_assignment_id: gitRepoAssignmentId, author_id: authorId, body },
  });
}

/**
 * A FORM assignment: a published (OPEN) one-question form with a real
 * revision, the way `form.service`'s own `publish` leaves one — not just a
 * bare DRAFT row, which would 404 or read oddly if it were actually opened.
 */
async function upsertOpenForm(classroomId, creatorId, title, slug, questionLabel) {
  const definition = {
    definition_version: 1,
    fields: [
      {
        id: globalThis.crypto.randomUUID(),
        type: 'short_text',
        label: questionLabel,
        required: false,
      },
    ],
  };
  const form = await prisma.form.upsert({
    where: { classroom_id_slug: { classroom_id: classroomId, slug } },
    update: {},
    create: {
      classroom: { connect: { id: classroomId } },
      creator: { connect: { id: creatorId } },
      title,
      slug,
      access: 'CLASSROOM',
      status: 'DRAFT',
      draft_fields: definition,
    },
  });
  if (form.current_revision_id) return form;
  const revision = await prisma.formRevision.create({
    data: { form_id: form.id, version: 1, fields: definition },
  });
  return prisma.form.update({
    where: { id: form.id },
    data: { current_revision_id: revision.id, status: 'OPEN' },
  });
}

/** A QUIZ assignment's own Quiz row, published and ready to show. */
async function upsertPublishedQuiz(classroomId, name, rubricPrompt, dueDate) {
  const existing = await prisma.quiz.findFirst({ where: { classroom_id: classroomId, name } });
  if (existing) return existing;
  return prisma.quiz.create({
    data: {
      classroom: { connect: { id: classroomId } },
      name,
      rubric_prompt: rubricPrompt,
      status: 'PUBLISHED',
      due_date: dueDate,
    },
  });
}

/** A QUIZ or FORM assignment: no repository, keyed on its quiz_id/form_id. */
async function upsertLinkedAssignment(moduleId, key, id, title, fields) {
  return prisma.assignment.upsert({
    where: { [key]: id },
    update: fields,
    create: { module_id: moduleId, type: key === 'quiz_id' ? 'QUIZ' : 'FORM', [key]: id, title, ...fields },
  });
}

async function main() {
  const classroom = await prisma.classroom.findFirst({ where: { slug: SLUG } });
  if (!classroom) throw new Error(`Classroom ${SLUG} not found — run npm run db:seed first`);

  const taUser = await prisma.user.findFirst({
    where: { accounts: { some: { provider_id: 'github', username: 'fake-ta' } } },
  });
  const teacherUser = await prisma.user.findFirst({
    where: { accounts: { some: { provider_id: 'github', username: 'fake-teacher' } } },
  });
  // `User` carries no git username of its own (that lives on `Account`), so
  // every seeded row here is keyed by the login string looked up alongside
  // it, never a bare `user.login` (undefined, and the same for everyone).
  const students = await Promise.all(
    ['fake-student-1', 'fake-student-2', 'fake-student-3'].map(async login => ({
      ...(await prisma.user.findFirstOrThrow({
        where: { accounts: { some: { provider_id: 'github', username: login } } },
      })),
      login,
    }))
  );
  // Whoever is running this script's own dev login, if they are a member here
  // too (seed.js's example: ksalesin as OWNER, with their own "hello-world"
  // student repo for previewing the student pages): give them one graded,
  // fully-populated row of their own, so the richer columns show up without
  // switching to a fake student's login.
  const devOwnerUser = await prisma.user.findFirst({
    where: { accounts: { some: { provider_id: 'github', username: 'ksalesin' } } },
  });
  const devOwner = devOwnerUser ? { ...devOwnerUser, login: 'ksalesin' } : null;
  const emojiMappings = await prisma.emojiMapping.findMany({ where: { classroom_id: classroom.id } });
  const gradeValue = emoji => emojiMappings.find(m => m.emoji === emoji)?.grade ?? 100;

  // The main seed's own "Hello World Part 1" rows are already graded but
  // never got an assigned grader (the Graders column has never been
  // populated anywhere until this script): fill it in for everyone who has
  // a grade there already, dev owner included.
  const helloPart1 = await prisma.assignment.findFirst({
    where: { module: { classroom_id: classroom.id }, title: 'Hello World Part 1' },
  });
  if (helloPart1) {
    const gradedSubs = await prisma.gitRepoAssignment.findMany({
      where: { assignment_id: helloPart1.id, grades: { some: {} } },
    });
    for (const sub of gradedSubs) await assignGrader(sub.id, taUser.id);
  }

  // ── Week 2: Loops & Conditionals ────────────────────────────────────────
  const week2 = await upsertModule(classroom.id, 'Week 2: Loops & Conditionals', 2);

  // Past, fully graded — one student submitted late.
  const loopsRepo = await upsertRepo(classroom.id, 'loops-lab');
  const loopsLab = await upsertAssignment(week2.id, loopsRepo.id, 'Loops Lab', {
    weight: 10,
    is_published: true,
    release_at: daysFromNow(-11),
    student_deadline: daysFromNow(-4),
    grades_released: true,
  });
  // Everyone's row, with ksalesin's (the dev owner's own login) appended last
  // if they are a member here, graded the same way as the three fake students.
  const loopsParticipants = devOwner ? [...students, devOwner] : students;
  const loopsEmojis = ['🟢', '🟡', '🔴', '⭐'];
  const loopsClosedAt = [daysFromNow(-6), daysFromNow(-5), daysFromNow(-3), daysFromNow(-6)]; // the third submitted after the deadline
  const loopsFeedback = [
    'Nice clean loops — watch your off-by-one on the last test case.',
    'Logic is right, but take another pass at naming your variables.',
    null,
    'Great work, especially the early return in `findFirst`.',
  ];
  for (let i = 0; i < loopsParticipants.length; i++) {
    const repo = await upsertStudentRepo(classroom.id, loopsRepo.id, loopsParticipants[i], 'loops-lab');
    const sub = await upsertSubmission(repo.id, loopsLab.id, `loops-${loopsParticipants[i].login}`, {
      status: 'CLOSED',
      closedAt: loopsClosedAt[i],
      issueNumber: 400 + i,
    });
    await gradeIfUngraded(sub.id, taUser.id, loopsEmojis[i], gradeValue(loopsEmojis[i]), loopsParticipants[i].id, classroom.id);
    // Assigned (not necessarily who graded it): realistic even once a grade
    // is already in, and what the Graders column actually reads.
    await assignGrader(sub.id, taUser.id);
    if (loopsFeedback[i]) await setFeedback(sub.id, taUser.id, loopsFeedback[i]);
  }

  // Current, due in 2 days — two submitted (ungraded queue), one hasn't started.
  const condRepo = await upsertRepo(classroom.id, 'conditionals-hw');
  const condHw = await upsertAssignment(week2.id, condRepo.id, 'Conditionals Homework', {
    weight: 10,
    is_published: true,
    release_at: daysFromNow(-6),
    student_deadline: daysFromNow(2),
    grades_released: false,
  });
  const condStatus = ['CLOSED', 'CLOSED', 'OPEN'];
  const condClosedAt = [daysFromNow(-2), daysFromNow(-1), null];
  for (let i = 0; i < students.length; i++) {
    const repo = await upsertStudentRepo(classroom.id, condRepo.id, students[i], 'conditionals-hw');
    const sub = await upsertSubmission(repo.id, condHw.id, `cond-${students[i].login}`, {
      status: condStatus[i],
      closedAt: condClosedAt[i],
      issueNumber: 410 + i,
    });
    // The two already submitted are claimed for grading but not graded yet —
    // the Graders column fills in before the Grade column does.
    if (condStatus[i] === 'CLOSED') await assignGrader(sub.id, teacherUser.id);
  }
  // Attach an instructions page, if one by this title already exists in the
  // classroom (e.g. made by hand in the app) — so this open, in-progress
  // assignment has a real "materials" chip on the Assignments tab.
  await linkPageIfPresent(classroom.id, week2.id, condHw.id, 'Style Test: Git Branching Basics');

  // Extra credit, current, due in 10 days — nobody has started yet.
  const bonusRepo = await upsertRepo(classroom.id, 'bonus-code-style');
  const bonusCodeStyle = await upsertAssignment(week2.id, bonusRepo.id, 'Bonus: Code Style', {
    weight: 5,
    is_extra_credit: true,
    is_published: true,
    release_at: daysFromNow(-1),
    student_deadline: daysFromNow(10),
    grades_released: false,
  });
  await linkPageIfPresent(classroom.id, week2.id, bonusCodeStyle.id, 'Sprint 4: UI Design');

  // Current, due in 6 days — a FORM assignment (not graded, no repository).
  const feedbackForm = await upsertOpenForm(
    classroom.id,
    teacherUser.id,
    'Week 2 Check-in',
    'week-2-check-in',
    "What's one thing you'd improve about this module?"
  );
  await upsertLinkedAssignment(week2.id, 'form_id', feedbackForm.id, 'Week 2 Check-in', {
    weight: 0,
    is_published: true,
    release_at: daysFromNow(-2),
    student_deadline: daysFromNow(6),
    grades_released: false,
  });

  // ── Week 3: Recursion ────────────────────────────────────────────────────
  // Current, due in 5 days — just opened, nobody has submitted yet.
  const week3 = await upsertModule(classroom.id, 'Week 3: Recursion', 3);
  const recursionRepo = await upsertRepo(classroom.id, 'recursion-lab');
  const recursionLab = await upsertAssignment(week3.id, recursionRepo.id, 'Recursion Lab', {
    weight: 10,
    is_published: true,
    release_at: daysFromNow(-1),
    student_deadline: daysFromNow(5),
    grades_released: false,
  });
  for (let i = 0; i < students.length; i++) {
    const repo = await upsertStudentRepo(classroom.id, recursionRepo.id, students[i], 'recursion-lab');
    await upsertSubmission(repo.id, recursionLab.id, `recursion-${students[i].login}`, {
      status: 'OPEN',
      closedAt: null,
      issueNumber: 420 + i,
    });
  }

  // Current, due in 4 days — a QUIZ assignment (no repository; runs on the
  // Trigger chat runtime, gated separately on Pro/quizzes_enabled).
  const recursionQuizDue = daysFromNow(4);
  const recursionQuiz = await upsertPublishedQuiz(
    classroom.id,
    'Recursion Concepts Check',
    'Assess understanding of base cases, recursive calls, and stack behavior.',
    recursionQuizDue
  );
  await upsertLinkedAssignment(
    week3.id,
    'quiz_id',
    recursionQuiz.id,
    'Recursion Concepts Check',
    {
      weight: 10,
      is_published: true,
      release_at: daysFromNow(-1),
      student_deadline: recursionQuizDue,
      grades_released: false,
    }
  );

  // ── Week 4: Data Structures ──────────────────────────────────────────────
  // Scheduled — the assignment is published but its repository isn't yet, so
  // it reads as "not open to students" (opensAt from release_at).
  const week4 = await upsertModule(classroom.id, 'Week 4: Data Structures', 4);
  const linkedListRepo = await prisma.repository.upsert({
    where: { classroom_id_title: { classroom_id: classroom.id, title: 'linked-list-project' } },
    update: {},
    create: {
      classroom_id: classroom.id,
      title: 'linked-list-project',
      template: 'dev-org/linked-list-project-template',
      type: 'INDIVIDUAL',
      is_published: false,
    },
  });
  await upsertAssignment(week4.id, linkedListRepo.id, 'Linked List Project', {
    weight: 15,
    is_published: true,
    release_at: daysFromNow(4),
    student_deadline: daysFromNow(14),
    grades_released: false,
  });

  console.log('✅ Assignment variety seeded for', classroom.name, `(${classroom.slug})`);
  console.log('   Hello World Part 1 — assigned grader (fake-ta) added to every existing grade');
  console.log('   Week 2: Loops & Conditionals — Loops Lab (past, graded + grader + feedback,');
  console.log(
    `           one late${devOwner ? ', ksalesin included as a 4th graded participant' : ''}),`
  );
  console.log('           Conditionals Homework (current, 2 submitted + claimed by fake-teacher,');
  console.log('           not graded yet; 1 not started)');
  console.log('           Bonus: Code Style (extra credit, current, untouched)');
  console.log('           Week 2 Check-in (FORM assignment, open, not graded)');
  console.log('   Week 3: Recursion — Recursion Lab (current, nobody started)');
  console.log('           Recursion Concepts Check (QUIZ assignment, open, not graded)');
  console.log('   Week 4: Data Structures — Linked List Project (scheduled, repo unpublished)');
}

main()
  .then(() => prisma.$disconnect())
  .catch(async e => {
    console.error(e);
    await prisma.$disconnect();
    process.exit(1); // eslint-disable-line no-process-exit
  });
