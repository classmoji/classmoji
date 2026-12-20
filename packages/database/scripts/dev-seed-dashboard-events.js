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
// Also links a page and a slide deck to each lecture (its own dev-only
// fixtures, created here rather than reused from any manually-made page in a
// developer's own database) — so the daybook spine's meeting card has real
// "linked materials" to render, not just a bare title.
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
    return existing.id;
  }
  const created = await prisma.calendarEvent.create({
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
  return created.id;
}

async function upsertPage(classroomId, creatorId, { title, slug }) {
  return prisma.page.upsert({
    where: { classroom_id_title: { classroom_id: classroomId, title } },
    update: {},
    create: {
      classroom_id: classroomId,
      title,
      slug,
      content_path: `pages/${slug}`,
      created_by: creatorId,
      is_draft: false,
      is_public: true,
    },
  });
}

async function upsertSlide(classroomId, creatorId, { title, slug }) {
  return prisma.slide.upsert({
    where: { classroom_id_slug: { classroom_id: classroomId, slug } },
    update: {},
    create: {
      classroom_id: classroomId,
      title,
      slug,
      content_path: `slides/${slug}`,
      kind: 'DECK',
      created_by: creatorId,
      is_draft: false,
      is_public: true,
    },
  });
}

async function linkPageToEvent(eventId, pageId) {
  const existing = await prisma.calendarEventPageLink.findFirst({
    where: { event_id: eventId, page_id: pageId, occurrence_date: null },
    select: { id: true },
  });
  if (existing) return;
  await prisma.calendarEventPageLink.create({
    data: { event_id: eventId, page_id: pageId },
  });
}

async function linkSlideToEvent(eventId, slideId) {
  const existing = await prisma.calendarEventSlideLink.findFirst({
    where: { event_id: eventId, slide_id: slideId, occurrence_date: null },
    select: { id: true },
  });
  if (existing) return;
  await prisma.calendarEventSlideLink.create({
    data: { event_id: eventId, slide_id: slideId },
  });
}

async function main() {
  const classroom = await prisma.classroom.findFirst({ where: { slug: SLUG } });
  if (!classroom) throw new Error(`Classroom ${SLUG} not found — run npm run db:seed first`);

  const taUser = await prisma.user.findFirst({
    where: { accounts: { some: { provider_id: 'github', username: 'fake-ta' } } },
  });

  const lectureDay = nextWeekday(THURSDAY);

  const week3LectureId = await upsertEvent(classroom.id, taUser.id, {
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

  // Materials for the daybook spine's meeting cards — own dev-only fixtures
  // rather than any page a developer happened to create by hand locally, so
  // this script stays reproducible on a fresh database. "Week 1 Lecture" is
  // seed.js's own event (next Tuesday); looked up here, not created, since
  // this script runs after it.
  const week1Lecture = await prisma.calendarEvent.findFirst({
    where: { classroom_id: classroom.id, title: 'Week 1 Lecture' },
    select: { id: true },
  });

  const recursionSlides = await upsertSlide(classroom.id, taUser.id, {
    title: 'Lecture Slides: Recursive Functions',
    slug: 'lecture-slides-recursive-functions',
  });
  const callStacksReading = await upsertPage(classroom.id, taUser.id, {
    title: 'Reading: Call Stacks & Recursion',
    slug: 'reading-call-stacks-recursion',
  });
  if (week1Lecture) {
    await linkSlideToEvent(week1Lecture.id, recursionSlides.id);
    await linkPageToEvent(week1Lecture.id, callStacksReading.id);
  }

  const patternsSlides = await upsertSlide(classroom.id, taUser.id, {
    title: 'Lecture Slides: Recursion Patterns',
    slug: 'lecture-slides-recursion-patterns',
  });
  const divideConquerReading = await upsertPage(classroom.id, taUser.id, {
    title: 'Reading: Divide & Conquer',
    slug: 'reading-divide-and-conquer',
  });
  const debuggingTipsReading = await upsertPage(classroom.id, taUser.id, {
    title: 'Extra Notes: Recursion Debugging Tips',
    slug: 'extra-notes-recursion-debugging',
  });
  await linkSlideToEvent(week3LectureId, patternsSlides.id);
  await linkPageToEvent(week3LectureId, divideConquerReading.id);
  await linkPageToEvent(week3LectureId, debuggingTipsReading.id);

  console.log('✅ Dashboard calendar events seeded for', classroom.name, `(${classroom.slug})`);
  console.log(
    '  ',
    lectureDay.toDateString(),
    ': Week 3 Lecture: Recursion Patterns (LECTURE, 10am) — slides + 2 readings linked'
  );
  console.log('  ', lectureDay.toDateString(), ': Midterm: Loops & Recursion (ASSESSMENT, 2pm)');
  if (week1Lecture) {
    console.log('   Week 1 Lecture — slides + 1 reading linked');
  } else {
    console.log('   Week 1 Lecture not found — run npm run db:seed first to link its materials');
  }
}

main()
  .then(() => prisma.$disconnect())
  .catch(async e => {
    console.error(e);
    await prisma.$disconnect();
    process.exit(1); // eslint-disable-line no-process-exit
  });
