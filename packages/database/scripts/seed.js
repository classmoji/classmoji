import { createPgPrismaClient } from '../pgClient.ts';
import { seedTeamWithGroupRepo, seedForeignClassroom, upsertGithubUser } from './seed-fixtures.js';

const prisma = createPgPrismaClient(process.env.DATABASE_URL);

async function main() {
  console.log('🌱 Seeding dev database...\n');

  // ── Fake GitOrganization ────────────────────────────────────────────────
  // github_installation_id must be non-null — create-classroom loader filters
  // gitOrganizations where { github_installation_id: { not: null } }
  const org = await prisma.gitOrganization.upsert({
    where: { provider_provider_id: { provider: 'GITHUB', provider_id: '80000000' } },
    update: {},
    create: {
      provider: 'GITHUB',
      provider_id: '80000000',
      login: 'dev-org',
      github_installation_id: '80000001',
    },
  });

  // ── Classroom ────────────────────────────────────────────────────────────
  // Slug must match TEST_CLASSROOM env var default in test-login route.
  // Resolve by slug FIRST (same idiom as seed-test-user.js): long-lived dev
  // DBs may have this classroom under a REAL GitOrganization instead of the
  // fake dev-org, and an org-scoped upsert would create a duplicate classroom.
  // Only create (under dev-org) when no classroom with the slug exists.
  let classroom = await prisma.classroom.findFirst({
    where: { slug: 'classmoji-dev-winter-2025' },
    orderBy: { created_at: 'asc' }, // deterministic if a duplicate slug ever exists
  });
  if (!classroom) {
    classroom = await prisma.classroom.create({
      data: {
        git_org_id: org.id,
        slug: 'classmoji-dev-winter-2025',
        name: 'Dev Classroom',
        content_namespace: 'classmoji-dev-winter-2025',
        content_repo: 'content-classmoji-dev-winter-2025',
      },
    });
  }

  // ── ClassroomSettings ───────────────────────────────────────────────────
  await prisma.classroomSettings.upsert({
    where: { classroom_id: classroom.id },
    update: {},
    create: {
      classroom_id: classroom.id,
      show_grades_to_students: true,
      quizzes_enabled: true,
    },
  });

  // ── Fake Users + Memberships ────────────────────────────────────────────
  // Fully fake — no real GitHub IDs or tokens needed
  // Github ids are stable so re-runs don't create duplicate records
  //
  // CRITICAL (test integrity): prof-classmoji (seed-test-user.js) holds
  // OWNER + ASSISTANT + STUDENT and passes EVERY role gate. Non-owner denial
  // tests MUST use the single-role identities below (fake-ta / fake-teacher /
  // fake-student-*), never prof-classmoji — or a "denied for non-owner"
  // assertion passes vacuously via the OWNER membership.
  const fakeUsers = [
    {
      login: 'fake-ta',
      name: 'Dev TA',
      email: 'ta@dev.local',
      githubId: '10000001',
      role: 'ASSISTANT',
    },
    {
      // TEACHER is a distinct authz tier (grading + pages allowed;
      // roster/settings denied) — keep this the only membership for this user
      login: 'fake-teacher',
      name: 'Dev Teacher',
      email: 'teacher@dev.local',
      githubId: '10000005',
      role: 'TEACHER',
    },
    {
      login: 'fake-student-1',
      name: 'Dev Student 1',
      email: 'student1@dev.local',
      githubId: '10000002',
      role: 'STUDENT',
    },
    {
      login: 'fake-student-2',
      name: 'Dev Student 2',
      email: 'student2@dev.local',
      githubId: '10000003',
      role: 'STUDENT',
    },
    {
      login: 'fake-student-3',
      name: 'Dev Student 3',
      email: 'student3@dev.local',
      githubId: '10000004',
      role: 'STUDENT',
    },
    // No image: fake logins have no Github picture; the UI draws initials.
  ].map(u => ({ ...u, image: null }));

  let taUser = null;
  const studentUsers = [];

  for (const u of fakeUsers) {
    const user = await upsertGithubUser(prisma, u);

    await prisma.classroomMembership.upsert({
      where: {
        classroom_id_user_id_role: { classroom_id: classroom.id, user_id: user.id, role: u.role },
      },
      update: {},
      create: {
        classroom_id: classroom.id,
        user_id: user.id,
        role: u.role,
        has_accepted_invite: true,
      },
    });

    if (u.role === 'ASSISTANT') taUser = user;
    if (u.role === 'STUDENT') studentUsers.push(user);
  }

  // ── Module → Assignments (each pointing at a Repository) ────────────────
  const module = await prisma.module.upsert({
    where: { classroom_id_title: { classroom_id: classroom.id, title: 'Week 1: Hello World' } },
    update: { is_published: true },
    create: {
      classroom_id: classroom.id,
      title: 'Week 1: Hello World',
      slug: 'week-1-hello-world',
      position: 0,
      is_published: true,
    },
  });

  const repository = await prisma.repository.upsert({
    where: { classroom_id_title: { classroom_id: classroom.id, title: 'hello-world' } },
    update: {},
    create: {
      classroom_id: classroom.id,
      title: 'hello-world',
      template: 'dev-org/hello-world-template',
      type: 'INDIVIDUAL',
      is_published: true,
    },
  });
  const assignments = [];
  for (const [i, title] of ['Hello World Part 1', 'Hello World Part 2'].entries()) {
    const a = await prisma.assignment.upsert({
      where: { repository_id_title: { repository_id: repository.id, title } },
      update: { grades_released: i === 0 }, // Part 1 grades visible to students
      create: {
        module_id: module.id,
        type: 'REPO',
        repository_id: repository.id,
        title,
        weight: 50,
        is_published: true,
        grades_released: i === 0,
      },
    });
    assignments.push(a);
  }
  const [assignment1, assignment2] = assignments;

  // ── Emoji Grade Scale ───────────────────────────────────────────────────
  const emojiMappings = [
    { emoji: '🔴', grade: 50, description: 'Needs Work' },
    { emoji: '🟡', grade: 75, description: 'Getting There' },
    { emoji: '🟢', grade: 100, description: 'Great Work' },
    { emoji: '⭐', grade: 110, description: 'Outstanding' },
  ];
  for (const m of emojiMappings) {
    await prisma.emojiMapping.upsert({
      where: { classroom_id_emoji: { classroom_id: classroom.id, emoji: m.emoji } },
      update: {},
      create: { classroom_id: classroom.id, ...m, extra_tokens: 0 },
    });
  }

  // ── Letter Grade Scale ──────────────────────────────────────────────────
  const letterGrades = [
    { letter_grade: 'A', min_grade: 90 },
    { letter_grade: 'B', min_grade: 80 },
    { letter_grade: 'C', min_grade: 70 },
    { letter_grade: 'D', min_grade: 60 },
    { letter_grade: 'F', min_grade: 0 },
  ];
  for (const lg of letterGrades) {
    await prisma.letterGradeMapping.upsert({
      where: {
        classroom_id_letter_grade: { classroom_id: classroom.id, letter_grade: lg.letter_grade },
      },
      update: {},
      create: { classroom_id: classroom.id, ...lg },
    });
  }

  // ── GitRepos + Grades + Token Transactions ──────────────────────────────
  // Grade each student on Part 1 with different emojis. Student 1 gets the
  // lowest grade on purpose — they're the one who files the regrade request
  // below, and its `previous_grade` reads this same array rather than a
  // hardcoded emoji, so the two can never drift apart again.
  const gradeEmojis = ['🔴', '🟡', '🟢'];
  let firstGitRepoAssignment = null;

  for (let i = 0; i < studentUsers.length; i++) {
    const student = studentUsers[i];
    const emoji = gradeEmojis[i];
    const gradeValue = emojiMappings.find(m => m.emoji === emoji).grade;

    const gitRepo = await prisma.gitRepo.upsert({
      where: {
        provider_provider_id: { provider: 'GITHUB', provider_id: `fake-repo-${student.login}` },
      },
      update: {},
      create: {
        classroom_id: classroom.id,
        repository_id: repository.id,
        provider: 'GITHUB',
        provider_id: `fake-repo-${student.login}`,
        name: `${student.login}-hello-world`,
        student_id: student.id,
      },
    });

    const gitRepoAssignment = await prisma.gitRepoAssignment.upsert({
      where: {
        provider_provider_id: { provider: 'GITHUB', provider_id: `fake-issue-${student.login}` },
      },
      update: {},
      create: {
        git_repo_id: gitRepo.id,
        assignment_id: assignment1.id,
        provider: 'GITHUB',
        provider_id: `fake-issue-${student.login}`,
        provider_issue_number: 100 + i,
        status: 'CLOSED',
      },
    });

    if (i === 0) firstGitRepoAssignment = gitRepoAssignment;

    const existingGrade = await prisma.assignmentGrade.findFirst({
      where: { git_repo_assignment_id: gitRepoAssignment.id },
    });
    if (!existingGrade) {
      await prisma.assignmentGrade.create({
        data: {
          git_repo_assignment_id: gitRepoAssignment.id,
          grader_id: taUser.id,
          emoji,
        },
      });
      await prisma.tokenTransaction.create({
        data: {
          classroom_id: classroom.id,
          student_id: student.id,
          git_repo_assignment_id: gitRepoAssignment.id,
          amount: gradeValue,
          type: 'GAIN',
          balance_after: gradeValue,
        },
      });
    }

    // Part 2: submitted but ungraded — fills the TA grading queue
    await prisma.gitRepoAssignment.upsert({
      where: {
        provider_provider_id: { provider: 'GITHUB', provider_id: `fake-issue-p2-${student.login}` },
      },
      update: {},
      create: {
        git_repo_id: gitRepo.id,
        assignment_id: assignment2.id,
        provider: 'GITHUB',
        provider_id: `fake-issue-p2-${student.login}`,
        provider_issue_number: 200 + i,
        status: 'CLOSED',
      },
    });
  }

  // ── Calendar Events ─────────────────────────────────────────────────────
  // "Week 1 Lecture" lands on the next Tuesday (a realistic lecture day)
  // rather than a fixed offset from "now" — otherwise it drifts onto a
  // weekend whenever the seed happens to run on a Friday or Saturday.
  const TUESDAY = 2;
  const offsetToWeekday = targetDow => (targetDow - new Date().getDay() + 7) % 7;

  const calendarDefs = [
    {
      title: 'Week 1 Lecture',
      event_type: 'LECTURE',
      offsetDays: offsetToWeekday(TUESDAY),
      hour: 10,
      location: 'Room 101',
    },
    { title: 'Week 1 Lab', event_type: 'LAB', offsetDays: 2, hour: 10, location: 'Room 101' },
    // 3pm, not the 10am lecture/lab slot — "Week 1 Lecture"'s offset now
    // tracks the weekday rather than a fixed day count, so it can land on the
    // same day as this one; a distinct hour keeps the two from overlapping.
    {
      title: 'TA Office Hours',
      event_type: 'OFFICE_HOURS',
      offsetDays: 3,
      hour: 15,
      location: 'Online',
    },
  ];
  /**
   * A day close to today that is still inside THIS month.
   *
   * The calendar opens on the current month, so an event a couple of days out
   * falls off the screen entirely once "a couple of days out" crosses into the
   * next one — on the 30th, every spec that clicks "Week 1 Lecture" fails, and
   * only on that day. Stepping backwards when the forward date would leave the
   * month keeps the event near today AND in the grid the calendar loads.
   */
  const nearbyDayInThisMonth = offsetDays => {
    const today = new Date();
    const forward = new Date(today);
    forward.setDate(today.getDate() + offsetDays);
    if (forward.getMonth() === today.getMonth()) return forward;

    const backward = new Date(today);
    backward.setDate(today.getDate() - offsetDays);
    // Only a month shorter than the offsets could fail both ways, and none is.
    return backward.getMonth() === today.getMonth() ? backward : today;
  };

  for (const ev of calendarDefs) {
    const start = nearbyDayInThisMonth(ev.offsetDays);
    start.setHours(ev.hour, 0, 0, 0);
    const end = new Date(start.getTime() + 90 * 60 * 1000);

    const existing = await prisma.calendarEvent.findFirst({
      where: { classroom_id: classroom.id, title: ev.title },
      select: { id: true },
    });

    if (existing) {
      // Re-dated, not skipped. These events are defined relative to "now", so
      // skipping an existing one pins it to the date of the FIRST seed — after
      // a few days it falls out of the month the calendar loads, and anything
      // that expects to see it on screen starts failing for no visible reason.
      await prisma.calendarEvent.update({
        where: { id: existing.id },
        data: { start_time: start, end_time: end },
      });
    } else {
      await prisma.calendarEvent.create({
        data: {
          classroom_id: classroom.id,
          title: ev.title,
          event_type: ev.event_type,
          start_time: start,
          end_time: end,
          created_by: taUser.id,
          location: ev.location,
        },
      });
    }
  }

  // ── Regrade Request ─────────────────────────────────────────────────────
  // Student 1 (lowest grade 🔴) requests a regrade
  if (firstGitRepoAssignment) {
    const existingRegrade = await prisma.regradeRequest.findFirst({
      where: { git_repo_assignment_id: firstGitRepoAssignment.id },
    });
    if (!existingRegrade) {
      await prisma.regradeRequest.create({
        data: {
          git_repo_assignment_id: firstGitRepoAssignment.id,
          classroom_id: classroom.id,
          student_id: studentUsers[0].id,
          status: 'IN_REVIEW',
          student_comment: 'I believe my solution deserves a higher grade.',
          previous_grade: [gradeEmojis[0]],
        },
      });
    }
  }

  // ── Team + GROUP-repository fixture ─────────────────────────────────────
  // Team Alpha (fake-student-1 + fake-student-2) with a team-owned GitRepo —
  // target for group-grading and team-scoped authz tests
  const { team } = await seedTeamWithGroupRepo(prisma, {
    classroom,
    students: studentUsers.slice(0, 2),
  });

  // ── Classmoji-owned MCP client ids ──────────────────────────────────────
  // Ask Moji (and the quiz agent) call the MCP with per-turn tokens Classmoji
  // mints itself (`mintMcpAccessToken`, packages/auth/src/mcpToken.ts, client
  // `classmoji-ask-moji`), and apps/mcp's dev mint does the same for
  // `classmoji-dev-mint`. Those tokens live in `mcp_internal_tokens` and never
  // touch the OAuth server (better-auth 1.7, `oauth2_clients`), where both ids
  // are reserved as disabled clients with no grants, redirect URIs or secret,
  // so no OAuth client can ever carry them. The migration that creates the
  // table inserts them too; `update` keeps an existing row disabled.
  for (const [clientId, name] of [
    ['classmoji-ask-moji', 'Ask Moji'],
    ['classmoji-dev-mint', 'Classmoji dev mint'],
  ]) {
    await prisma.oauthClient.upsert({
      where: { clientId },
      update: { disabled: true },
      create: {
        clientId,
        name,
        disabled: true,
        redirectUris: [],
        grantTypes: [],
        responseTypes: [],
        tokenEndpointAuthMethod: 'client_secret_basic',
      },
    });
  }

  // ── Foreign classroom ───────────────────────────────────────────────────
  // classmoji-other-class: none of the test identities are members — exercises
  // "not a member" denials and S1 cross-classroom UUID rejection
  const { classroom: otherClassroom } = await seedForeignClassroom(prisma, { org });

  console.log('✅ Dev seed complete!\n');
  console.log(`   Org:         ${org.login}`);
  console.log(`   Classroom:   ${classroom.name} (${classroom.slug})`);
  console.log(`   Fake users:  1 TA + 1 teacher + 3 students`);
  console.log(`   Repository:  hello-world (2 assignments)`);
  console.log(`   Emoji scale: 🔴 🟡 🟢 ⭐`);
  console.log(`   Grades:      Part 1 graded — 🟢 🟡 🔴 (released)`);
  console.log(`   TA queue:    3 Part 2 submissions awaiting grading`);
  console.log(`   Calendar:    3 events (lecture, lab, office hours)`);
  console.log(`   Regrade:     1 pending request`);
  console.log(`   Team:        ${team.name} (2 students) + GROUP repo group-project`);
  console.log(
    `   Foreign:     ${otherClassroom.slug} (own owner/student — no test-identity members)`
  );
  console.log('   OAuth:       classmoji-ask-moji, classmoji-dev-mint reserved (disabled)');
  console.log(`\nSign in via GitHub OAuth → auto-join as OWNER + ASSISTANT + STUDENT.`);
  console.log(`Your student data (graded Part 1 + open Part 2) is created on first login.`);
}

main()
  .then(() => prisma.$disconnect())
  .catch(async e => {
    console.error(e);
    await prisma.$disconnect();
    process.exit(1); // eslint-disable-line no-process-exit
  });
