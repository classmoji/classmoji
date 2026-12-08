// Dev-only: seeds one past-due QUIZ assignment with a representative spread
// of quiz-grading-page pill states — on-time, late, late-waived (staff
// shield), staff-adjusted, and an open regrade request — so the Quiz detail
// page's pills (Late/Late waived/Adjusted/Regrade requested) have real data
// to render instead of being empty. Idempotent, purely additive — safe to
// re-run. Requires `npm run db:seed` to have run first (reuses its classroom,
// TA and the three fake students).
import { createPgPrismaClient } from '../pgClient.ts';

const prisma = createPgPrismaClient(process.env.DATABASE_URL);
const SLUG = 'classmoji-dev-winter-2025';
const DAY = 24 * 60 * 60 * 1000;
const daysFromNow = n => new Date(Date.now() + n * DAY);

async function main() {
  const classroom = await prisma.classroom.findFirst({ where: { slug: SLUG } });
  if (!classroom) throw new Error(`Classroom ${SLUG} not found — run npm run db:seed first`);

  const taUser = await prisma.user.findFirst({
    where: { accounts: { some: { provider_id: 'github', username: 'fake-ta' } } },
  });
  const students = await Promise.all(
    ['fake-student-1', 'fake-student-2', 'fake-student-3'].map(async login => ({
      ...(await prisma.user.findFirstOrThrow({
        where: { accounts: { some: { provider_id: 'github', username: login } } },
      })),
      login,
    }))
  );

  const emojiMappings = await prisma.emojiMapping.findMany({
    where: { classroom_id: classroom.id },
  });
  // Falls back to a plausible scale if the classroom's own is empty — this
  // script only needs *some* emoji that `effectivePercentage` can look up.
  const scaleEmoji = emojiMappings.length
    ? emojiMappings.map(m => m.emoji)
    : ['🟢', '🟡', '🔴', '⭐'];

  // ── Module + Quiz + Assignment, deadline 2 days ago ─────────────────────
  const module = await prisma.module.upsert({
    where: { classroom_id_title: { classroom_id: classroom.id, title: 'Quiz Grading Examples' } },
    update: { is_published: true },
    create: {
      classroom_id: classroom.id,
      title: 'Quiz Grading Examples',
      slug: 'quiz-grading-examples',
      position: 99,
      is_published: true,
    },
  });

  const quizName = 'Pill Gallery Check';
  let quiz = await prisma.quiz.findFirst({ where: { classroom_id: classroom.id, name: quizName } });
  if (!quiz) {
    quiz = await prisma.quiz.create({
      data: {
        classroom: { connect: { id: classroom.id } },
        name: quizName,
        rubric_prompt: "Assess understanding of the week's material (seeded for UI review only).",
        status: 'PUBLISHED',
        due_date: daysFromNow(-2),
      },
    });
  }

  const deadline = daysFromNow(-2);
  const assignment = await prisma.assignment.upsert({
    where: { quiz_id: quiz.id },
    update: { student_deadline: deadline, is_published: true, grades_released: false },
    create: {
      module_id: module.id,
      type: 'QUIZ',
      quiz_id: quiz.id,
      title: quizName,
      weight: 10,
      is_published: true,
      release_at: daysFromNow(-10),
      student_deadline: deadline,
      grades_released: false,
    },
  });

  async function upsertAttempt(student, idSlug, { completedAt, adjustedEmoji }) {
    const existing = await prisma.quizAttempt.findFirst({
      where: { quiz_id: quiz.id, user_id: student.id },
    });
    const data = {
      quiz_id: quiz.id,
      user_id: student.id,
      agent_runtime: 'trigger_chat',
      started_at: new Date(completedAt.getTime() - 20 * 60 * 1000),
      completed_at: completedAt,
      partial_credit_percentage: 82,
      first_attempt_percentage: 82,
      session_status: 'completed',
      questions_asked: 4,
      ...(adjustedEmoji
        ? { adjusted_emoji: adjustedEmoji, adjusted_by_id: taUser.id, adjusted_at: new Date() }
        : {}),
    };
    if (existing) return prisma.quizAttempt.update({ where: { id: existing.id }, data });
    return prisma.quizAttempt.create({ data });
  }

  // Student 1 — on time, plain result (no special pill).
  const onTime = await upsertAttempt(students[0], 'on-time', { completedAt: daysFromNow(-3) });

  // Student 2 — completed ~24h after the deadline, no waiver: Late (Amber).
  const late = await upsertAttempt(students[1], 'late', { completedAt: daysFromNow(-1) });

  // Student 3 — also completed late, but staff waived it: Late waived (Orchid).
  const waived = await upsertAttempt(students[2], 'waived', { completedAt: daysFromNow(-1) });
  await prisma.quizLateWaiver.upsert({
    where: {
      assignment_id_student_id: { assignment_id: assignment.id, student_id: students[2].id },
    },
    update: {},
    create: {
      assignment_id: assignment.id,
      student_id: students[2].id,
      classroom_id: classroom.id,
      created_by_id: taUser.id,
    },
  });

  // Student 1 also gets a staff adjustment on a second, later attempt-free
  // path isn't possible (one attempt upserted above) — instead mark their
  // existing attempt as adjusted: Adjusted (Orchid).
  await upsertAttempt(students[0], 'on-time', {
    completedAt: daysFromNow(-3),
    adjustedEmoji: scaleEmoji[0],
  });

  // Student 2's late attempt also has an open regrade request: Regrade
  // requested (Indigo) — shown alongside the Late pill.
  const existingRegrade = await prisma.regradeRequest.findFirst({
    where: { quiz_attempt_id: late.id, status: 'IN_REVIEW' },
  });
  if (!existingRegrade) {
    await prisma.regradeRequest.create({
      data: {
        quiz_attempt_id: late.id,
        classroom_id: classroom.id,
        student_id: students[1].id,
        student_comment:
          'I think the AI misread my answer to question 3 — can you take another look?',
        previous_grade: [],
      },
    });
  }

  console.log('✅ Quiz pill gallery seeded for', classroom.name, `(${classroom.slug})`);
  console.log(`   Module "Quiz Grading Examples" → Quiz "${quizName}" (deadline 2 days ago)`);
  console.log(`   ${students[0].login}: on time, staff-adjusted (Adjusted pill)`);
  console.log(
    `   ${students[1].login}: ~24h late, open regrade request (Late + Regrade requested pills)`
  );
  console.log(`   ${students[2].login}: ~24h late, staff waiver (Late waived pill)`);
  console.log(`   (attempt ids: on-time=${onTime.id}, late=${late.id}, waived=${waived.id})`);
}

main()
  .then(() => prisma.$disconnect())
  .catch(async e => {
    console.error(e);
    await prisma.$disconnect();
    process.exit(1); // eslint-disable-line no-process-exit
  });
