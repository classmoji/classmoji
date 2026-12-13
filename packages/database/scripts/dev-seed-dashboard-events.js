// Dev-only: adds a lecture and an assessment calendar event on the next
// Thursday, and an assessment event tied to the already-seeded "Recursion
// Concepts Check" quiz a few days out — so the dashboard redesign (week-strip
// icons, the daybook spine's meeting/assessment cards, and the weekly-
// summary's today-in-class and assessment clauses) has something real to
// render, including the same-day-as-a-lecture case the summary's clause
// ordering is meant to keep separate. Thursday (not "today") so the lecture
// lands on a realistic class day whatever day the seed happens to run on.
// The base seed's own "Week 1 Lecture" (next Tuesday) and "Week 1 Lab"
// already cover the "tomorrow"/other-day fallback wording.
//
// Idempotent, re-dates on rerun (same reasoning as seed.js's own calendar
// block: these are relative to "now", so skipping an existing row pins it to
// the date of the first run). Requires `npm run db:seed` and
// dev-seed-assignment-variety.js to have run first.
import { createPgPrismaClient } from '../pgClient.ts';

const prisma = createPgPrismaClient(process.env.DATABASE_URL);
const SLUG = 'classmoji-dev-winter-2025';
const THURSDAY = 4;

const today = () => {
  const d = new Date();
  d.setHours(0, 0, 0, 0);
  return d;
};

// The next occurrence of a weekday (0=Sun..6=Sat), today included.
const nextWeekday = targetDow => {
  const d = today();
  d.setDate(d.getDate() + ((targetDow - d.getDay() + 7) % 7));
  return d;
};

async function upsertEvent(
  classroomId,
  creatorId,
  { title, event_type, date, hour, minutes, location }
) {
  const start = new Date(date);
  start.setHours(hour, 0, 0, 0);
  const end = new Date(start.getTime() + minutes * 60 * 1000);

  const existing = await prisma.calendarEvent.findFirst({
    where: { classroom_id: classroomId, title },
    select: { id: true },
  });
  if (existing) {
    await prisma.calendarEvent.update({
      where: { id: existing.id },
      data: { start_time: start, end_time: end },
    });
  } else {
    await prisma.calendarEvent.create({
      data: {
        classroom_id: classroomId,
        title,
        event_type,
        start_time: start,
        end_time: end,
        created_by: creatorId,
        location,
      },
    });
  }
}

async function main() {
  const classroom = await prisma.classroom.findFirst({ where: { slug: SLUG } });
  if (!classroom) throw new Error(`Classroom ${SLUG} not found — run npm run db:seed first`);

  const taUser = await prisma.user.findFirst({
    where: { accounts: { some: { provider_id: 'github', username: 'fake-ta' } } },
  });

  const lectureDay = nextWeekday(THURSDAY);

  await upsertEvent(classroom.id, taUser.id, {
    title: 'Week 3 Lecture: Recursion Patterns',
    event_type: 'LECTURE',
    date: lectureDay,
    hour: 10,
    minutes: 90,
    location: 'Room 101',
  });

  await upsertEvent(classroom.id, taUser.id, {
    title: 'Midterm: Loops & Recursion',
    event_type: 'ASSESSMENT',
    date: lectureDay,
    hour: 14,
    minutes: 60,
    location: 'Room 101',
  });

  console.log('✅ Dashboard calendar events seeded for', classroom.name, `(${classroom.slug})`);
  console.log(
    '  ',
    lectureDay.toDateString(),
    ': Week 3 Lecture: Recursion Patterns (LECTURE, 10am)'
  );
  console.log('  ', lectureDay.toDateString(), ': Midterm: Loops & Recursion (ASSESSMENT, 2pm)');
}

main()
  .then(() => prisma.$disconnect())
  .catch(async e => {
    console.error(e);
    await prisma.$disconnect();
    process.exit(1); // eslint-disable-line no-process-exit
  });
