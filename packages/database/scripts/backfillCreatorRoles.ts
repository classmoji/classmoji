/**
 * Gives the creator of an existing class (an accepted OWNER who is
 * `classrooms.created_by`, else the class's only accepted owner; co-owners
 * are left alone) what a new class's creator
 * gets (packages/services classroomStudents.ts `creatorMembershipRows`):
 * TEACHER and ASSISTANT rows, and a test STUDENT row (`is_test_student`, their
 * "Student view"), all accepted, none a grader.
 *
 *   DATABASE_URL='postgresql://…' node packages/database/scripts/backfillCreatorRoles.ts          # dry run
 *   DATABASE_URL='postgresql://…' node packages/database/scripts/backfillCreatorRoles.ts --apply  # write
 *
 * Only rows that are missing are added (`skipDuplicates`), so a second run
 * adds nothing. An owner who already holds a STUDENT row in that class (a dev
 * seed, a real enrolment) keeps it as it is: no test student is added for them
 * and their STUDENT row is not changed. Example sandboxes are skipped.
 *
 * Each `--apply` writes one platform_audit_logs row (`classroom.backfill_creator_roles`)
 * with the counts, never names.
 */
import type { PrismaClient } from '@classmoji/database/client';

type Role = 'OWNER' | 'TEACHER' | 'ASSISTANT' | 'STUDENT';

const apply = process.argv.includes('--apply');

async function main() {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error('DATABASE_URL is required');
  const { createPgPrismaClient } = await import('../pgClient.ts');
  const prisma: PrismaClient = createPgPrismaClient(url);

  try {
    const owners = await prisma.classroomMembership.findMany({
      where: { role: 'OWNER', has_accepted_invite: true, classroom: { is_example: false } },
      select: { classroom_id: true, user_id: true, classroom: { select: { created_by: true } } },
    }).then(rows => {
      // The class creator only: a co-owner added later never asked for the
      // other roles, and removing their ownership must still end their access.
      // A class from before `created_by` was recorded counts its creator as its
      // only accepted owner; one with several such owners is skipped.
      const ownersOf = new Map<string, number>();
      for (const r of rows) ownersOf.set(r.classroom_id, (ownersOf.get(r.classroom_id) ?? 0) + 1);
      return rows.filter(r =>
        r.classroom.created_by
          ? r.classroom.created_by === r.user_id
          : ownersOf.get(r.classroom_id) === 1
      );
    });
    const held = await prisma.classroomMembership.findMany({
      where: {
        classroom_id: { in: [...new Set(owners.map(o => o.classroom_id))] },
        user_id: { in: [...new Set(owners.map(o => o.user_id))] },
      },
      select: { classroom_id: true, user_id: true, role: true },
    });
    const has = new Set(held.map(h => `${h.classroom_id}:${h.user_id}:${h.role}`));

    const rows: {
      classroom_id: string;
      user_id: string;
      role: Role;
      has_accepted_invite: boolean;
      is_test_student: boolean;
    }[] = [];
    for (const { classroom_id, user_id } of owners) {
      for (const role of ['TEACHER', 'ASSISTANT', 'STUDENT'] as const) {
        if (has.has(`${classroom_id}:${user_id}:${role}`)) continue;
        rows.push({
          classroom_id,
          user_id,
          role,
          has_accepted_invite: true,
          is_test_student: role === 'STUDENT',
        });
      }
    }

    const counts = {
      owners: owners.length,
      classrooms: new Set(owners.map(o => o.classroom_id)).size,
      teacher_rows: rows.filter(r => r.role === 'TEACHER').length,
      assistant_rows: rows.filter(r => r.role === 'ASSISTANT').length,
      test_student_rows: rows.filter(r => r.role === 'STUDENT').length,
    };
    console.log(apply ? 'APPLY' : 'DRY RUN (pass --apply to write)', counts);
    if (!apply || rows.length === 0) return;

    const created = await prisma.$transaction(async tx => {
      const { count } = await tx.classroomMembership.createMany({
        data: rows,
        skipDuplicates: true,
      });
      await tx.platformAuditLog.create({
        data: {
          actor_id: null,
          action: 'classroom.backfill_creator_roles',
          target_type: 'classrooms',
          data: { ...counts, created: count },
        },
      });
      return count;
    });
    console.log(`created ${created} membership rows`);
  } finally {
    await prisma.$disconnect();
  }
}

main().catch(err => {
  console.error(err);
  process.exitCode = 1;
});
