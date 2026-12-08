// Dev-only: flips "Loops Lab" to submission_mode REPO so the repositories
// table's chip-push (Indigo) call site has real data — every other seeded
// assignment defaults to ISSUE mode, so chip-push never otherwise renders.
// Idempotent, purely additive.
import { createPgPrismaClient } from '../pgClient.ts';

const prisma = createPgPrismaClient(process.env.DATABASE_URL);
const SLUG = 'classmoji-dev-winter-2025';

async function main() {
  const classroom = await prisma.classroom.findFirst({ where: { slug: SLUG } });
  if (!classroom) throw new Error(`Classroom ${SLUG} not found — run npm run db:seed first`);

  const assignment = await prisma.assignment.findFirst({
    where: { module: { classroom_id: classroom.id }, title: 'Loops Lab' },
  });
  if (!assignment)
    throw new Error('Loops Lab not found — run dev-seed-assignment-variety.js first');

  await prisma.assignment.update({
    where: { id: assignment.id },
    data: { submission_mode: 'REPO', feedback_place: 'IN_APP' },
  });

  console.log('✅ Loops Lab switched to submission_mode REPO (chip-push example)');
}

main()
  .then(() => prisma.$disconnect())
  .catch(async e => {
    console.error(e);
    await prisma.$disconnect();
    process.exit(1); // eslint-disable-line no-process-exit
  });
