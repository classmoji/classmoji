// Dev-only: seeds the named stress-test scenarios the dashboard-redesign
// scenario stress test (docs/plans — see the plan this script implements)
// needs for every dashboard role (student, assistant, teacher, owner).
//
// Requires `npm run db:seed`, `dev-seed-assignment-variety.js` and
// `dev-seed-quiz-variety.js` to have run first (reuses their classroom and
// fake users).
//
// Design: most scenarios share ONE dedicated classroom
// (`classmoji-dev-dash-scenario`) and are mutually exclusive with each other
// there — each scenario function RESETS that classroom's own
// scenario-created content (calendar events, modules/assignments/repos,
// regrade requests, teams) before building exactly what it needs, rather
// than trying to make 15+ different states coexist additively. Only a
// genuinely permanent structural trait that the shared classroom could never
// safely hold (zero published assignments ever; zero repos ever) gets its
// own separate, permanent classroom instead:
//   - classmoji-dev-dash-empty       — scenario 1 (truly empty week)
//   - classmoji-dev-dash-repo-only   — scenario 2 (repo-only classroom)
//   - classmoji-dev-dash-forms-only  — scenario 18 (forms/quizzes, no repos)
//   - classmoji-dev-dash-banners     — scenario 17 (owner install-app banner)
//
// So: run ONE scenario immediately before capturing it (the Playwright spec
// does this). Running `all` seeds every scenario in sequence, but only the
// LAST scenario-classroom scenario run is "live" there — fine for this
// script's own smoke test, not meant for capturing every screenshot from a
// single `all` run.
//
// Four single-role fake identities span every classroom here (same `?as=`
// test-login convention the rest of the app's dev-seed scripts use):
// fake-owner (NEW — the base seed has no single-role OWNER identity;
// prof-classmoji holds OWNER+ASSISTANT+STUDENT and must never stand in for a
// role-gated test), fake-teacher, fake-ta, fake-student-1 (fake-student-2/3
// also used where a scenario needs more than one student). A second
// assistant, fake-ta-2, is added for the "multiple assistants" scenario.
import { createPgPrismaClient } from '../pgClient.ts';
import { upsertGithubUser } from './seed-fixtures.js';

const prisma = createPgPrismaClient(process.env.DATABASE_URL);

const BASE_SLUG = 'classmoji-dev-winter-2025';
const SCENARIO_SLUG = 'classmoji-dev-dash-scenario';
const REPO_ONLY_SLUG = 'classmoji-dev-dash-repo-only';
const FORMS_ONLY_SLUG = 'classmoji-dev-dash-forms-only';
const BANNERS_SLUG = 'classmoji-dev-dash-banners';

const DAY = 24 * 60 * 60 * 1000;
const daysFromNow = n => new Date(Date.now() + n * DAY);

const todayMidnight = () => {
  const d = new Date();
  d.setHours(0, 0, 0, 0);
  return d;
};
// Sunday-start week, matching week.ts's own startOfWeek convention.
const startOfWeek = () => {
  const d = todayMidnight();
  d.setDate(d.getDate() - d.getDay());
  return d;
};
const atHour = (date, hour, minutes = 60) => {
  const start = new Date(date);
  start.setHours(hour, 0, 0, 0);
  return { start, end: new Date(start.getTime() + minutes * 60 * 1000) };
};

// ── Shared users ───────────────────────────────────────────────────────────

async function findByLogin(login) {
  return prisma.user.findFirstOrThrow({
    where: { accounts: { some: { provider_id: 'github', username: login } } },
  }).then(u => ({ ...u, login }));
}

/**
 * fake-owner/fake-ta-2 don't exist yet anywhere else — create them here, once,
 * dev-wide (not scoped to one classroom). githubId 10000008/10000009: NOT
 * 10000006/10000007, which `seed-fixtures.js`'s `seedForeignClassroom` already
 * uses for its own fake-other-owner/fake-other-student cross-classroom
 * fixture — `upsertGithubUser` matches an existing account by githubId first
 * and only repoints its `username`, never its `name`, so reusing those IDs
 * silently hijacked that unrelated fixture's login instead of creating a new
 * user. Confirmed free: grepped every dev-seed-*.js for other `githubId:
 * '1000000`' literals before picking these.
 */
async function ensureSharedFakeUsers() {
  const owner = await upsertGithubUser(prisma, {
    login: 'fake-owner',
    name: 'Dev Owner',
    email: 'owner@dev.local',
    githubId: '10000008',
    image: null,
  });
  const ta2 = await upsertGithubUser(prisma, {
    login: 'fake-ta-2',
    name: 'Dev TA 2',
    email: 'ta2@dev.local',
    githubId: '10000009',
    image: null,
  });
  return {
    owner: { ...owner, login: 'fake-owner' },
    teacher: await findByLogin('fake-teacher'),
    ta: await findByLogin('fake-ta'),
    ta2: { ...ta2, login: 'fake-ta-2' },
    student1: await findByLogin('fake-student-1'),
    student2: await findByLogin('fake-student-2'),
    student3: await findByLogin('fake-student-3'),
  };
}

async function ensureMembership(classroomId, userId, role) {
  return prisma.classroomMembership.upsert({
    where: { classroom_id_user_id_role: { classroom_id: classroomId, user_id: userId, role } },
    update: { has_accepted_invite: true },
    create: { classroom_id: classroomId, user_id: userId, role, has_accepted_invite: true },
  });
}

async function ensureStandardMemberships(classroomId, users, { extraTa = false } = {}) {
  await ensureMembership(classroomId, users.owner.id, 'OWNER');
  await ensureMembership(classroomId, users.teacher.id, 'TEACHER');
  await ensureMembership(classroomId, users.ta.id, 'ASSISTANT');
  await ensureMembership(classroomId, users.student1.id, 'STUDENT');
  await ensureMembership(classroomId, users.student2.id, 'STUDENT');
  await ensureMembership(classroomId, users.student3.id, 'STUDENT');
  if (extraTa) await ensureMembership(classroomId, users.ta2.id, 'ASSISTANT');
}

async function ensureEmojiScale(classroomId) {
  const mappings = [
    { emoji: '🔴', grade: 50, description: 'Needs Work' },
    { emoji: '🟡', grade: 75, description: 'Getting There' },
    { emoji: '🟢', grade: 100, description: 'Great Work' },
    { emoji: '⭐', grade: 110, description: 'Outstanding' },
  ];
  for (const m of mappings) {
    await prisma.emojiMapping.upsert({
      where: { classroom_id_emoji: { classroom_id: classroomId, emoji: m.emoji } },
      update: {},
      create: { classroom_id: classroomId, ...m, extra_tokens: 0 },
    });
  }
}

/**
 * A dedicated classroom, its own GitOrganization (so banner/install-state
 * tests don't collide with the shared dev-org), and standard settings.
 * `installed: false` leaves `github_installation_id` null — the one
 * seedable owner banner (see scenario 17's own doc below for what isn't).
 */
async function ensureDedicatedClassroom(slug, name, { installed = true } = {}) {
  const org = await prisma.gitOrganization.upsert({
    where: { provider_provider_id: { provider: 'GITHUB', provider_id: `dash-dev-org-${slug}` } },
    update: {},
    create: {
      provider: 'GITHUB',
      provider_id: `dash-dev-org-${slug}`,
      login: `dash-dev-org-${slug}`,
      github_installation_id: installed ? `dash-dev-install-${slug}` : null,
    },
  });
  let classroom = await prisma.classroom.findFirst({ where: { slug } });
  if (!classroom) {
    classroom = await prisma.classroom.create({
      data: {
        git_org_id: org.id,
        slug,
        name,
        content_namespace: slug,
        content_repo: `content-${slug}`,
      },
    });
  }
  await prisma.classroomSettings.upsert({
    where: { classroom_id: classroom.id },
    // `recent_viewers_enabled: false` always applied, even on an existing
    // row: the stress test's own repeated test-login-as-every-role capture
    // would otherwise populate "recently viewed" with the test identities
    // themselves, which isn't realistic classroom content to screenshot.
    update: { recent_viewers_enabled: false },
    create: {
      classroom_id: classroom.id,
      show_grades_to_students: true,
      quizzes_enabled: true,
      recent_viewers_enabled: false,
    },
  });
  await ensureEmojiScale(classroom.id);
  return classroom;
}

// ── Scenario-classroom reset (see file header: scenarios there are swap-in-place) ──

/**
 * Wipes everything the scenario functions themselves create in the shared
 * scenario classroom — modules (cascades to assignments/module items),
 * repositories (cascades to git repos/submissions/grades), calendar events,
 * regrade requests, teams/tags — but NOT the classroom, its settings, emoji
 * scale, or memberships. Safe to call before every scenario: idempotent by
 * construction (there is nothing "existing" to collide with afterward).
 */
async function resetScenarioClassroom(classroomId) {
  await prisma.regradeRequest.deleteMany({ where: { classroom_id: classroomId } });
  await prisma.calendarEvent.deleteMany({ where: { classroom_id: classroomId } });
  await prisma.module.deleteMany({ where: { classroom_id: classroomId } });
  await prisma.repository.deleteMany({ where: { classroom_id: classroomId } });
  await prisma.team.deleteMany({ where: { classroom_id: classroomId } });
  await prisma.tag.deleteMany({ where: { classroom_id: classroomId } });
  await prisma.page.deleteMany({ where: { classroom_id: classroomId } });
  await prisma.slide.deleteMany({ where: { classroom_id: classroomId } });
  await prisma.quizAttempt.deleteMany({ where: { quiz: { classroom_id: classroomId } } });
  await prisma.quiz.deleteMany({ where: { classroom_id: classroomId } });
}

// ── Small building blocks (same idioms as the other dev-seed-*.js scripts) ──

async function createModule(classroomId, title, position = 1) {
  return prisma.module.create({
    data: {
      classroom_id: classroomId,
      title,
      slug: title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)/g, ''),
      position,
      is_published: true,
    },
  });
}

async function createRepo(classroomId, title, fields = {}) {
  return prisma.repository.create({
    data: {
      classroom_id: classroomId,
      title,
      template: `dev-org/${title}-template`,
      type: 'INDIVIDUAL',
      is_published: true,
      ...fields,
    },
  });
}

async function createRepoAssignment(moduleId, repositoryId, title, fields) {
  return prisma.assignment.create({
    data: { module_id: moduleId, type: 'REPO', repository_id: repositoryId, title, ...fields },
  });
}

async function createStudentRepo(classroomId, repositoryId, student, repoSlug) {
  return prisma.gitRepo.create({
    data: {
      classroom_id: classroomId,
      repository_id: repositoryId,
      provider: 'GITHUB',
      provider_id: `dash-scenario-repo-${repoSlug}-${student.login}-${Date.now()}`,
      name: `${student.login}-${repoSlug}`,
      student_id: student.id,
    },
  });
}

async function createSubmission(gitRepoId, assignmentId, idSlug, { status, closedAt }) {
  return prisma.gitRepoAssignment.create({
    data: {
      git_repo_id: gitRepoId,
      assignment_id: assignmentId,
      provider: 'GITHUB',
      provider_id: `dash-scenario-issue-${idSlug}-${Date.now()}`,
      status,
      closed_at: closedAt ?? null,
    },
  });
}

async function grade(gitRepoAssignmentId, graderId, emoji) {
  return prisma.assignmentGrade.create({
    data: { git_repo_assignment_id: gitRepoAssignmentId, grader_id: graderId, emoji },
  });
}

async function assignGrader(gitRepoAssignmentId, graderId) {
  return prisma.gitRepoAssignmentGrader.upsert({
    where: {
      git_repo_assignment_id_grader_id: { git_repo_assignment_id: gitRepoAssignmentId, grader_id: graderId },
    },
    update: {},
    create: { git_repo_assignment_id: gitRepoAssignmentId, grader_id: graderId },
  });
}

async function createEvent(classroomId, creatorId, { title, event_type, start, end, location }) {
  return prisma.calendarEvent.create({
    data: { classroom_id: classroomId, title, event_type, start_time: start, end_time: end, created_by: creatorId, location },
  });
}

async function linkPageToEvent(eventId, pageId) {
  await prisma.calendarEventPageLink.create({ data: { event_id: eventId, page_id: pageId } });
}

async function createDraftPage(classroomId, creatorId, title, slug) {
  return prisma.page.create({
    data: { classroom_id: classroomId, title, slug, content_path: `pages/${slug}`, created_by: creatorId, is_draft: true, is_public: false },
  });
}

async function createDraftSlide(classroomId, creatorId, title, slug) {
  return prisma.slide.create({
    data: { classroom_id: classroomId, title, slug, content_path: `slides/${slug}`, kind: 'DECK', created_by: creatorId, is_draft: true, is_public: false },
  });
}

async function createPublishedQuiz(classroomId, name, dueDate) {
  return prisma.quiz.create({
    data: { classroom: { connect: { id: classroomId } }, name, rubric_prompt: 'Dashboard scenario seed quiz.', status: 'PUBLISHED', due_date: dueDate },
  });
}

async function createQuizAssignment(moduleId, quizId, title, fields) {
  return prisma.assignment.create({
    data: { module_id: moduleId, type: 'QUIZ', quiz_id: quizId, title, ...fields },
  });
}

async function createQuizAttempt(quizId, userId, completedAt) {
  return prisma.quizAttempt.create({
    data: {
      quiz_id: quizId,
      user_id: userId,
      agent_runtime: 'trigger_chat',
      started_at: new Date(completedAt.getTime() - 20 * 60 * 1000),
      completed_at: completedAt,
      partial_credit_percentage: 88,
      first_attempt_percentage: 88,
      session_status: 'completed',
      questions_asked: 4,
    },
  });
}

// ── Scenarios ────────────────────────────────────────────────────────────

/** 1. Empty week: no events, no coursework, no drafts, no queue anywhere — permanent dedicated classroom (never gets any of this script's own content). */
async function scenarioEmptyWeek(users) {
  const classroom = await ensureDedicatedClassroom(
    'classmoji-dev-dash-empty',
    'Dash Scenario: Empty Week'
  );
  await ensureStandardMemberships(classroom.id, users);
  return classroom;
}

/** 2. Repo-only classroom: a published individual repo, zero assignments ever, permanent dedicated classroom. */
async function scenarioRepoOnly(users) {
  const classroom = await ensureDedicatedClassroom(
    'classmoji-dev-dash-repo-only',
    'Dash Scenario: Repo-Only Class'
  );
  await ensureStandardMemberships(classroom.id, users);
  const repo = await prisma.repository.upsert({
    where: { classroom_id_title: { classroom_id: classroom.id, title: 'Independent Project' } },
    update: {},
    create: {
      classroom_id: classroom.id,
      title: 'Independent Project',
      template: 'dev-org/independent-project-template',
      type: 'INDIVIDUAL',
      is_published: true,
    },
  });
  await prisma.gitRepo.upsert({
    where: { provider_provider_id: { provider: 'GITHUB', provider_id: 'dash-repo-only-fake-student-1' } },
    update: {},
    create: {
      classroom_id: classroom.id,
      repository_id: repo.id,
      provider: 'GITHUB',
      provider_id: 'dash-repo-only-fake-student-1',
      name: 'fake-student-1-independent-project',
      student_id: users.student1.id,
      last_push_at: daysFromNow(-1),
    },
  });
  return classroom;
}

/** 18. Forms/quizzes only — permanent dedicated classroom, zero repos ever. */
async function scenarioFormsOnly(users) {
  const classroom = await ensureDedicatedClassroom(
    'classmoji-dev-dash-forms-only',
    'Dash Scenario: Forms & Quizzes Only'
  );
  await ensureStandardMemberships(classroom.id, users);
  const mod = await prisma.module.upsert({
    where: { classroom_id_title: { classroom_id: classroom.id, title: 'Reflections' } },
    update: {},
    create: {
      classroom_id: classroom.id,
      title: 'Reflections',
      slug: 'reflections',
      position: 1,
      is_published: true,
    },
  });
  const quiz = await createPublishedQuiz(classroom.id, 'Variables and Control Flow', daysFromNow(3));
  await prisma.assignment.upsert({
    where: { quiz_id: quiz.id },
    update: {},
    create: {
      module_id: mod.id,
      type: 'QUIZ',
      quiz_id: quiz.id,
      title: 'Variables and Control Flow',
      weight: 10,
      is_published: true,
      release_at: daysFromNow(-2),
      student_deadline: daysFromNow(3),
    },
  });
  return classroom;
}

/** 17. OWNER install-app banner. Only the seedable sub-case — see this function's own comment for the two dropped. */
async function scenarioOwnerBanners(users) {
  // Dropped, not simplified: the active-class-limit banner needs real
  // plan/billing (ClassmojiService.classroomLifecycle) records, and the
  // "students can see each other's repos" banner needs a REAL GitHub API
  // org-permissions read (getOrganization) — neither is a database row this
  // script can fake convincingly. Only the install-app banner is pure DB
  // state (github_installation_id null), so that's the only one seeded here.
  const classroom = await ensureDedicatedClassroom(
    'classmoji-dev-dash-banners',
    'Dash Scenario: Owner Banners',
    { installed: false }
  );
  await ensureMembership(classroom.id, users.owner.id, 'OWNER');
  return classroom;
}

/** 3. Dense week: lecture + lab + assessment on different days, several assignments due/opening across the week. */
async function scenarioDenseWeek(classroom, users) {
  await resetScenarioClassroom(classroom.id);
  const week = startOfWeek();
  const tue = atHour(new Date(week.getTime() + 2 * DAY), 10, 90);
  const wed = atHour(new Date(week.getTime() + 3 * DAY), 14, 60);
  const thu = atHour(new Date(week.getTime() + 4 * DAY), 10, 60);
  await createEvent(classroom.id, users.ta.id, { title: 'Linked Lists', event_type: 'LECTURE', ...tue, location: 'Room 101' });
  await createEvent(classroom.id, users.ta.id, { title: 'Linked List Traversal', event_type: 'LAB', ...wed, location: 'Lab 2' });
  await createEvent(classroom.id, users.ta.id, { title: 'Linked List Operations', event_type: 'ASSESSMENT', ...thu, location: 'Room 101' });

  const mod = await createModule(classroom.id, 'Dense Week Module');
  const students = [users.student1, users.student2, users.student3];
  const deadlines = [1, 1, 2, 3, 4, -1];
  const topics = [
    'Binary Search Trees',
    'Sorting Algorithms',
    'Hash Maps',
    'Graph Traversal',
    'Dynamic Programming',
    'Stacks and Queues',
  ];
  for (let i = 0; i < deadlines.length; i++) {
    const repo = await createRepo(classroom.id, `${topics[i]} Repo`);
    const asn = await createRepoAssignment(mod.id, repo.id, `${topics[i]} Assignment`, {
      weight: 5,
      is_published: true,
      release_at: daysFromNow(-5),
      student_deadline: daysFromNow(deadlines[i]),
    });
    const student = students[i % students.length];
    const gitRepo = await createStudentRepo(classroom.id, repo.id, student, `dense-${i}`);
    await createSubmission(gitRepo.id, asn.id, `dense-${i}`, { status: deadlines[i] < 0 ? 'CLOSED' : 'OPEN', closedAt: deadlines[i] < 0 ? daysFromNow(deadlines[i] - 0.5) : null });
  }
  // A couple more opening later this week.
  const laterTopics = ['Final Project Proposal', 'Final Project Milestone'];
  for (let i = 0; i < 2; i++) {
    const repo = await createRepo(classroom.id, `${laterTopics[i]} Repo`);
    await createRepoAssignment(mod.id, repo.id, laterTopics[i], {
      weight: 5,
      is_published: true,
      release_at: daysFromNow(2 + i),
      student_deadline: daysFromNow(9 + i),
    });
  }
}

/** 4. Lecture and assessment same day. */
async function scenarioLectureAssessmentSameDay(classroom, users) {
  await resetScenarioClassroom(classroom.id);
  const day = atHour(todayMidnight(), 10, 90);
  const dayAssess = atHour(todayMidnight(), 14, 60);
  await createEvent(classroom.id, users.ta.id, { title: 'Recursion', event_type: 'LECTURE', ...day, location: 'Room 101' });
  await createEvent(classroom.id, users.ta.id, { title: 'Recursion and Backtracking', event_type: 'ASSESSMENT', ...dayAssess, location: 'Room 101' });
}

/**
 * 4b. Generic, non-descriptive titles with no real "topic" in them at all
 * ("Class", "Final Exam") — the lead sentence and the assessment callout
 * must still read naturally with nothing to bold: "We're covering Class
 * today in class." and "Later this week, there's a final exam." (not
 * "...there's a quiz on Final Exam", which would name the label twice).
 */
async function scenarioGenericTitles(classroom, users) {
  await resetScenarioClassroom(classroom.id);
  await createEvent(classroom.id, users.ta.id, { title: 'Class', event_type: 'LECTURE', ...atHour(todayMidnight(), 10, 90), location: 'Room 101' });
  const week = startOfWeek();
  const endOfWeek = new Date(week.getTime() + 6 * DAY);
  const target = new Date(Math.min(daysFromNow(3).getTime(), endOfWeek.getTime()));
  await createEvent(classroom.id, users.ta.id, { title: 'Final Exam', event_type: 'ASSESSMENT', ...atHour(target, 14, 60), location: 'Room 101' });
}

/** 5a/5b/5c. Lecture today / only tomorrow / only later this week. */
async function scenarioLectureToday(classroom, users) {
  await resetScenarioClassroom(classroom.id);
  await createEvent(classroom.id, users.ta.id, { title: 'Binary Trees', event_type: 'LECTURE', ...atHour(todayMidnight(), 10, 90), location: 'Room 101' });
}
async function scenarioLectureTomorrow(classroom, users) {
  await resetScenarioClassroom(classroom.id);
  await createEvent(classroom.id, users.ta.id, { title: 'Hash Tables', event_type: 'LECTURE', ...atHour(daysFromNow(1), 10, 90), location: 'Room 101' });
}
async function scenarioLectureLaterThisWeek(classroom, users) {
  await resetScenarioClassroom(classroom.id);
  const week = startOfWeek();
  const endOfWeek = new Date(week.getTime() + 6 * DAY);
  const target = new Date(Math.min(daysFromNow(3).getTime(), endOfWeek.getTime()));
  await createEvent(classroom.id, users.ta.id, { title: 'Graph Algorithms', event_type: 'LECTURE', ...atHour(target, 10, 90), location: 'Room 101' });
}

/** 6. Office-hours-only event (must be excluded from week-strip and spine). */
async function scenarioOfficeHoursOnly(classroom, users) {
  await resetScenarioClassroom(classroom.id);
  await createEvent(classroom.id, users.ta.id, { title: 'TA Office Hours', event_type: 'OFFICE_HOURS', ...atHour(todayMidnight(), 15, 60), location: 'Online' });
}

/** 7. More than MAX_ROWS (6) daybook rows worth of dated content. */
async function scenarioManyDaybookRows(classroom, users) {
  await resetScenarioClassroom(classroom.id);
  const mod = await createModule(classroom.id, 'Many Rows Module');
  const topics = [
    'Arrays',
    'Linked Lists',
    'Stacks',
    'Queues',
    'Binary Trees',
    'Graphs',
    'Hash Tables',
    'Heaps',
    'Tries',
  ];
  for (let i = 0; i < 9; i++) {
    const repo = await createRepo(classroom.id, `${topics[i]} Repo`);
    const asn = await createRepoAssignment(mod.id, repo.id, `${topics[i]} Assignment`, {
      weight: 5,
      is_published: true,
      release_at: daysFromNow(-3),
      student_deadline: daysFromNow(i), // one per day, today through +8
    });
    // Without a GitRepo/submission row, the student's coursework status for
    // this assignment isn't the literal 'NOT_SUBMITTED' weekSummary.ts's
    // "due soon" clause filters on (it reads as "repo not yet provisioned"
    // instead) — even though DaybookSpine's generic "Not submitted" pill
    // happens to render the same either way, masking the difference. Give
    // the student a real open (not yet closed) repo so the weekly-summary
    // narrative actually reflects what the spine shows below it.
    const gitRepo = await createStudentRepo(classroom.id, repo.id, users.student1, `many-rows-${i}`);
    await createSubmission(gitRepo.id, asn.id, `many-rows-${i}`, { status: 'OPEN', closedAt: null });
  }
}

/** 8. More than MAX_CLAUSES (4) / over CHAR_BUDGET qualifying week-summary clauses. */
async function scenarioManyClauses(classroom, users) {
  await resetScenarioClassroom(classroom.id);
  await createEvent(classroom.id, users.ta.id, { title: 'Dynamic Programming', event_type: 'LECTURE', ...atHour(todayMidnight(), 10, 90), location: 'Room 101' });
  await createEvent(classroom.id, users.ta.id, { title: 'Trees and Graphs', event_type: 'ASSESSMENT', ...atHour(daysFromNow(2), 14, 60), location: 'Room 101' });
  const mod = await createModule(classroom.id, 'Many Clauses Module');
  const titles = [
    'Graph Traversal Problem Set',
    'Hash Map Implementation',
    'Pop Quiz Review',
  ];
  for (let i = 0; i < titles.length; i++) {
    const repo = await createRepo(classroom.id, `${titles[i]} Repo`);
    const asn = await createRepoAssignment(mod.id, repo.id, titles[i], {
      weight: 5,
      is_published: true,
      release_at: daysFromNow(-5),
      student_deadline: daysFromNow(1 + i),
    });
    const gitRepo = await createStudentRepo(classroom.id, repo.id, users.student1, `many-clauses-${i}`);
    await createSubmission(gitRepo.id, asn.id, `many-clauses-${i}`, { status: 'OPEN', closedAt: null });
  }
  // A recently-graded one, for the "grades just released" clause too.
  const gradedRepo = await createRepo(classroom.id, 'Recursion Repo');
  const gradedAsn = await createRepoAssignment(mod.id, gradedRepo.id, 'Recursion Problem Set', {
    weight: 5,
    is_published: true,
    grades_released: true,
    release_at: daysFromNow(-10),
    student_deadline: daysFromNow(-2),
  });
  const gradedGitRepo = await createStudentRepo(classroom.id, gradedRepo.id, users.student1, 'many-clauses-graded');
  const gradedSub = await createSubmission(gradedGitRepo.id, gradedAsn.id, 'many-clauses-graded', { status: 'CLOSED', closedAt: daysFromNow(-2) });
  await grade(gradedSub.id, users.ta.id, '🟢');
}

/**
 * 9. Assignment due today, with linked drafts also present today (staff
 * roles: two today-row cards), and the draft page also linked to today's
 * lecture (staff weekly summary: the "is linked to today's class but is
 * still a draft" clause).
 */
async function scenarioTodayDraftsAndDue(classroom, users) {
  await resetScenarioClassroom(classroom.id);
  await createDraftPage(classroom.id, users.teacher.id, 'Binary Search Trees Notes', 'scenario-9-draft-page');
  await createDraftSlide(classroom.id, users.teacher.id, 'Binary Search Trees Slides', 'scenario-9-draft-slides');
  // Not wired into any module item deliberately — buildDraftResources reads
  // module items; add one so it is actually discoverable there too.
  const mod = await createModule(classroom.id, 'Scenario 9 Module');
  const draftPage = await prisma.page.findFirstOrThrow({ where: { classroom_id: classroom.id, title: 'Binary Search Trees Notes' } });
  await prisma.moduleItem.create({ data: { module_id: mod.id, item_type: 'PAGE', page_id: draftPage.id, position: 0 } });

  const lecture = await createEvent(classroom.id, users.ta.id, {
    title: 'Binary Search Trees', event_type: 'LECTURE', ...atHour(todayMidnight(), 10, 90), location: 'Room 101',
  });
  await linkPageToEvent(lecture.id, draftPage.id);

  const repo = await createRepo(classroom.id, 'Binary Search Repo');
  await createRepoAssignment(mod.id, repo.id, 'Binary Search Assignment', {
    weight: 5,
    is_published: true,
    release_at: daysFromNow(-5),
    student_deadline: todayMidnight(),
  });
}

/** 10. Student: recent repo grade, recent quiz grade, both — one function covers all three (both present; the Playwright capture reads whichever it wants). */
async function scenarioStudentRecentGrades(classroom, users) {
  await resetScenarioClassroom(classroom.id);
  const mod = await createModule(classroom.id, 'Scenario 10 Module');

  const repo = await createRepo(classroom.id, 'Linked List Repo');
  const repoAsn = await createRepoAssignment(mod.id, repo.id, 'Linked List Assignment', {
    weight: 5,
    is_published: true,
    grades_released: true,
    release_at: daysFromNow(-10),
    student_deadline: daysFromNow(-3),
  });
  const gitRepo = await createStudentRepo(classroom.id, repo.id, users.student1, 'scenario-10');
  const sub = await createSubmission(gitRepo.id, repoAsn.id, 'scenario-10', { status: 'CLOSED', closedAt: daysFromNow(-2) });
  await grade(sub.id, users.ta.id, '🟢');

  const quiz = await createPublishedQuiz(classroom.id, 'Quiz 1: Arrays', daysFromNow(-2));
  const quizAsn = await createQuizAssignment(mod.id, quiz.id, 'Quiz 1: Arrays', {
    weight: 10,
    is_published: true,
    grades_released: true,
    release_at: daysFromNow(-9),
    student_deadline: daysFromNow(-2),
  });
  await createQuizAttempt(quiz.id, users.student1.id, daysFromNow(-1));
  void quizAsn;
}

/** 11. Student: self-formed team already formed, needs-team, no self-formed module. */
async function scenarioStudentTeamFormation(classroom, users) {
  await resetScenarioClassroom(classroom.id);
  const formedRepo = await prisma.repository.create({
    data: {
      classroom_id: classroom.id,
      title: 'Final Project',
      slug: 'scenario-11-formed-project',
      template: 'dev-org/scenario-11-formed-project-template',
      type: 'GROUP',
      team_formation_mode: 'SELF_FORMED',
      is_published: true,
    },
  });
  const tag = await prisma.tag.create({ data: { classroom_id: classroom.id, name: formedRepo.slug } });
  const team = await prisma.team.create({
    data: { classroom_id: classroom.id, name: 'Team Formed', slug: 'team-formed-scenario-11' },
  });
  await prisma.teamTag.create({ data: { tag_id: tag.id, team_id: team.id } });
  await prisma.teamMembership.create({ data: { team_id: team.id, user_id: users.student1.id } });
  await prisma.teamMembership.create({ data: { team_id: team.id, user_id: users.student2.id } });

  // A second self-formed repository the student hasn't joined a team for yet.
  await prisma.repository.create({
    data: {
      classroom_id: classroom.id,
      title: 'Group Project',
      slug: 'scenario-11-needs-team-project',
      template: 'dev-org/scenario-11-needs-team-project-template',
      type: 'GROUP',
      team_formation_mode: 'SELF_FORMED',
      is_published: true,
    },
  });
}

/** 12. Student: open regrade request, quiz kind and repo kind. */
async function scenarioStudentRegradeRequests(classroom, users) {
  await resetScenarioClassroom(classroom.id);
  const mod = await createModule(classroom.id, 'Scenario 12 Module');

  const repo = await createRepo(classroom.id, 'Sorting Repo');
  const repoAsn = await createRepoAssignment(mod.id, repo.id, 'Sorting Assignment', {
    weight: 5,
    is_published: true,
    grades_released: true,
    release_at: daysFromNow(-10),
    student_deadline: daysFromNow(-3),
  });
  const gitRepo = await createStudentRepo(classroom.id, repo.id, users.student1, 'scenario-12');
  const sub = await createSubmission(gitRepo.id, repoAsn.id, 'scenario-12', { status: 'CLOSED', closedAt: daysFromNow(-2) });
  await grade(sub.id, users.ta.id, '🟡');
  await prisma.regradeRequest.create({
    data: {
      git_repo_assignment_id: sub.id,
      classroom_id: classroom.id,
      student_id: users.student1.id,
      student_comment: 'Could you take another look at test 3?',
      previous_grade: ['🟡'],
    },
  });

  const quiz = await createPublishedQuiz(classroom.id, 'Quiz 2: Recursion', daysFromNow(-2));
  await createQuizAssignment(mod.id, quiz.id, 'Quiz 2: Recursion', {
    weight: 10,
    is_published: true,
    grades_released: true,
    release_at: daysFromNow(-9),
    student_deadline: daysFromNow(-2),
  });
  const attempt = await createQuizAttempt(quiz.id, users.student1.id, daysFromNow(-1));
  await prisma.regradeRequest.create({
    data: {
      quiz_attempt_id: attempt.id,
      classroom_id: classroom.id,
      student_id: users.student1.id,
      student_comment: 'Question 2 looks mis-scored.',
      previous_grade: [],
    },
  });
}

/** 13. OWNER: assignment due this week, unpublished — must be invisible to teacher/assistant. */
async function scenarioOwnerUnpublishedDueSoon(classroom, users) {
  await resetScenarioClassroom(classroom.id);
  const mod = await createModule(classroom.id, 'Scenario 13 Module');
  const repo = await createRepo(classroom.id, 'Recursion Project Repo');
  await createRepoAssignment(mod.id, repo.id, 'Recursion Assignment', {
    weight: 5,
    is_published: false,
    release_at: daysFromNow(-1),
    student_deadline: daysFromNow(2),
  });
  // A second unpublished assignment with no due date this week, but
  // scheduled to open this week — the "opening" (not "due") reason.
  const repo2 = await createRepo(classroom.id, 'Backtracking Project Repo');
  await createRepoAssignment(mod.id, repo2.id, 'Backtracking Assignment', {
    weight: 5,
    is_published: false,
    release_at: daysFromNow(1),
    student_deadline: null,
  });
}

/**
 * 14. Staff grading queue: empty — but with a published, past-due, fully
 * graded assignment, so "all caught up" has something to claim credit for
 * (not just a brand-new class with nothing due yet). The full/backlog case
 * is `scenarioGradingQueueFull` below.
 */
async function scenarioGradingQueueEmpty(classroom, users) {
  await resetScenarioClassroom(classroom.id);
  const mod = await createModule(classroom.id, 'Scenario 14 Module');
  const repo = await createRepo(classroom.id, 'Graphs Repo');
  const asn = await createRepoAssignment(mod.id, repo.id, 'Graphs Assignment', {
    weight: 5, is_published: true, release_at: daysFromNow(-10), student_deadline: daysFromNow(-3),
  });
  for (const student of [users.student1, users.student2]) {
    const gitRepo = await createStudentRepo(classroom.id, repo.id, student, `s14-empty-${student.login}`);
    const sub = await createSubmission(gitRepo.id, asn.id, `s14-empty-${student.login}`, { status: 'CLOSED', closedAt: daysFromNow(-2) });
    await assignGrader(sub.id, users.ta.id);
    await grade(sub.id, users.ta.id, '✅');
  }
}
async function scenarioGradingQueueFull(classroom, users) {
  await resetScenarioClassroom(classroom.id);
  const mod = await createModule(classroom.id, 'Scenario 14 Module');

  // Closed, ungraded — needsAttention via status alone.
  const closedRepo = await createRepo(classroom.id, 'Stacks Repo');
  const closedAsn = await createRepoAssignment(mod.id, closedRepo.id, 'Stacks Assignment', {
    weight: 5, is_published: true, release_at: daysFromNow(-10), student_deadline: daysFromNow(-3),
  });
  for (const student of [users.student1, users.student2, users.student3]) {
    const gitRepo = await createStudentRepo(classroom.id, closedRepo.id, student, `s14-closed-${student.login}`);
    const sub = await createSubmission(gitRepo.id, closedAsn.id, `s14-closed-${student.login}`, { status: 'CLOSED', closedAt: daysFromNow(-2) });
    await assignGrader(sub.id, users.ta.id);
  }

  // Open, ungraded, past grader_deadline — needsAttention via the deadline.
  const pastDeadlineRepo = await createRepo(classroom.id, 'Queues Repo');
  const pastDeadlineAsn = await createRepoAssignment(mod.id, pastDeadlineRepo.id, 'Queues Assignment', {
    weight: 5, is_published: true, release_at: daysFromNow(-10), student_deadline: daysFromNow(-1), grader_deadline: daysFromNow(-1),
  });
  const gr1 = await createStudentRepo(classroom.id, pastDeadlineRepo.id, users.student1, 's14-past');
  const subPast = await createSubmission(gr1.id, pastDeadlineAsn.id, 's14-past', { status: 'OPEN', closedAt: null });
  await assignGrader(subPast.id, users.ta.id);

  // Open, ungraded, grader_deadline still in the future — NOT needsAttention (not counted).
  const futureDeadlineRepo = await createRepo(classroom.id, 'Trees Repo');
  const futureDeadlineAsn = await createRepoAssignment(mod.id, futureDeadlineRepo.id, 'Trees Assignment', {
    weight: 5, is_published: true, release_at: daysFromNow(-3), student_deadline: daysFromNow(3), grader_deadline: daysFromNow(3),
  });
  const gr2 = await createStudentRepo(classroom.id, futureDeadlineRepo.id, users.student2, 's14-future');
  const subFuture = await createSubmission(gr2.id, futureDeadlineAsn.id, 's14-future', { status: 'OPEN', closedAt: null });
  await assignGrader(subFuture.id, users.ta.id);
}

/** 15. Staff: at-risk students populated (>= 2 past-due, ungraded, OPEN submissions for a student). */
async function scenarioAtRiskPopulated(classroom, users) {
  await resetScenarioClassroom(classroom.id);
  const mod = await createModule(classroom.id, 'Scenario 15 Module');
  const topics = ['Graphs', 'Hash Maps'];
  for (let i = 0; i < 2; i++) {
    const repo = await createRepo(classroom.id, `${topics[i]} Repo`);
    const asn = await createRepoAssignment(mod.id, repo.id, `${topics[i]} Assignment`, {
      weight: 5, is_published: true, release_at: daysFromNow(-10), student_deadline: daysFromNow(-3 - i), tokens_per_hour: 0,
    });
    const gitRepo = await createStudentRepo(classroom.id, repo.id, users.student2, `s15-missed-${i}`);
    await createSubmission(gitRepo.id, asn.id, `s15-missed-${i}`, { status: 'OPEN', closedAt: null });
  }
}

/** 16. Staff: multiple assistants with varied grading progress vs a class with no assistants (reusing the shared users, but only crediting fake-ta in the "none" case). */
async function scenarioAssistantsMultiple(classroom, users) {
  await resetScenarioClassroom(classroom.id);
  await ensureMembership(classroom.id, users.ta2.id, 'ASSISTANT');
  const mod = await createModule(classroom.id, 'Scenario 16 Module');
  const repo = await createRepo(classroom.id, 'Dynamic Programming Repo');
  const asn = await createRepoAssignment(mod.id, repo.id, 'Dynamic Programming Assignment', {
    weight: 5, is_published: true, release_at: daysFromNow(-10), student_deadline: daysFromNow(-3),
  });
  const gr1 = await createStudentRepo(classroom.id, repo.id, users.student1, 's16-ta1');
  const sub1 = await createSubmission(gr1.id, asn.id, 's16-ta1', { status: 'CLOSED', closedAt: daysFromNow(-2) });
  await assignGrader(sub1.id, users.ta.id);
  await grade(sub1.id, users.ta.id, '🟢');

  const gr2 = await createStudentRepo(classroom.id, repo.id, users.student2, 's16-ta2');
  const sub2 = await createSubmission(gr2.id, asn.id, 's16-ta2', { status: 'CLOSED', closedAt: daysFromNow(-1) });
  await assignGrader(sub2.id, users.ta2.id); // not yet graded — ta2's progress lags fake-ta's
}
async function scenarioAssistantsNone(classroom) {
  await resetScenarioClassroom(classroom.id);
  // Leaves fake-ta's own membership in place (ensureStandardMemberships ran
  // once already); "no assistants" here means no graded/assigned work to
  // show progress for, not literally zero ASSISTANT memberships.
}

const SCENARIOS = {
  'empty-week': { fn: scenarioEmptyWeek, classroom: 'dedicated' },
  'repo-only': { fn: scenarioRepoOnly, classroom: 'dedicated' },
  'forms-only': { fn: scenarioFormsOnly, classroom: 'dedicated' },
  'owner-banners': { fn: scenarioOwnerBanners, classroom: 'dedicated' },
  'dense-week': { fn: scenarioDenseWeek, classroom: 'scenario' },
  'lecture-assessment-same-day': { fn: scenarioLectureAssessmentSameDay, classroom: 'scenario' },
  'generic-titles': { fn: scenarioGenericTitles, classroom: 'scenario' },
  'lecture-today': { fn: scenarioLectureToday, classroom: 'scenario' },
  'lecture-tomorrow': { fn: scenarioLectureTomorrow, classroom: 'scenario' },
  'lecture-later-this-week': { fn: scenarioLectureLaterThisWeek, classroom: 'scenario' },
  'office-hours-only': { fn: scenarioOfficeHoursOnly, classroom: 'scenario' },
  'many-daybook-rows': { fn: scenarioManyDaybookRows, classroom: 'scenario' },
  'many-clauses': { fn: scenarioManyClauses, classroom: 'scenario' },
  'today-drafts-and-due': { fn: scenarioTodayDraftsAndDue, classroom: 'scenario' },
  'student-recent-grades': { fn: scenarioStudentRecentGrades, classroom: 'scenario' },
  'student-team-formation': { fn: scenarioStudentTeamFormation, classroom: 'scenario' },
  'student-regrade-requests': { fn: scenarioStudentRegradeRequests, classroom: 'scenario' },
  'owner-unpublished-due-soon': { fn: scenarioOwnerUnpublishedDueSoon, classroom: 'scenario' },
  'grading-queue-empty': { fn: scenarioGradingQueueEmpty, classroom: 'scenario' },
  'grading-queue-full': { fn: scenarioGradingQueueFull, classroom: 'scenario' },
  'at-risk-populated': { fn: scenarioAtRiskPopulated, classroom: 'scenario' },
  'assistants-multiple': { fn: scenarioAssistantsMultiple, classroom: 'scenario' },
  'assistants-none': { fn: scenarioAssistantsNone, classroom: 'scenario' },
};

export const SCENARIO_NAMES = Object.keys(SCENARIOS);
/** `scenario-name` → the classroom slug the Playwright spec should navigate into for that scenario. */
export const SCENARIO_CLASSROOM_SLUGS = {
  'empty-week': 'classmoji-dev-dash-empty',
  'repo-only': 'classmoji-dev-dash-repo-only',
  'forms-only': 'classmoji-dev-dash-forms-only',
  'owner-banners': 'classmoji-dev-dash-banners',
};
for (const name of SCENARIO_NAMES) {
  if (!SCENARIO_CLASSROOM_SLUGS[name]) SCENARIO_CLASSROOM_SLUGS[name] = SCENARIO_SLUG;
}

async function runScenario(name) {
  const entry = SCENARIOS[name];
  if (!entry) throw new Error(`Unknown scenario "${name}". Known: ${SCENARIO_NAMES.join(', ')}`);
  const users = await ensureSharedFakeUsers();
  if (entry.classroom === 'dedicated') {
    await entry.fn(users);
  } else {
    const classroom = await ensureDedicatedClassroom(SCENARIO_SLUG, 'Dash Scenario: Shared Sandbox');
    await ensureStandardMemberships(classroom.id, users, { extraTa: false });
    await entry.fn(classroom, users);
  }
  console.log(`✅ Seeded scenario "${name}" (classroom: ${SCENARIO_CLASSROOM_SLUGS[name]})`);
}

async function main() {
  const base = await prisma.classroom.findFirst({ where: { slug: BASE_SLUG } });
  if (!base) throw new Error(`Classroom ${BASE_SLUG} not found — run npm run db:seed first`);

  const arg = process.argv[2];
  if (!arg) {
    console.error(`Usage: node dev-seed-dashboard-scenarios.js <scenario-name|all>\nKnown: ${SCENARIO_NAMES.join(', ')}`);
    process.exit(1); // eslint-disable-line no-process-exit
  }
  if (arg === 'all') {
    for (const name of SCENARIO_NAMES) await runScenario(name);
  } else {
    await runScenario(arg);
  }
}

main()
  .then(() => prisma.$disconnect())
  .catch(async e => {
    console.error(e);
    await prisma.$disconnect();
    process.exit(1); // eslint-disable-line no-process-exit
  });
