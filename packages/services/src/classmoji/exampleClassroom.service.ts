/**
 * Provision a per-user "Example Course" sandbox.
 *
 * Creates a fully populated, GitHub-free classroom that the new user OWNS, so
 * the in-classroom onboarding tour has real-looking data to walk through. It
 * mirrors the dev seed (packages/database/scripts/seed.js) but:
 *  - is parameterized by the owner,
 *  - lives under a single shared mock GitOrganization whose
 *    `github_installation_id` is NULL, so GitHub-touching views (repositories,
 *    teams, syllabus bot) short-circuit to clean empty states
 *    instead of attempting real API calls,
 *  - marks the classroom `is_example` (which is what auto-starts the tour), and
 *  - namespaces repository provider ids by owner login so they stay globally
 *    unique across every user's sandbox.
 *
 * Idempotent: if the user's example classroom already exists, it returns early.
 * Keyed on the owner's membership in an is_example classroom under the mock
 * org, NOT on the `example-{login}` slug — that slug can take a collision
 * suffix, after which a slug lookup would miss forever and re-provision the
 * sandbox on every call.
 * Shared demo personas (TA + 3 students) are upserted once and reused across all
 * sandboxes; their memberships, repos, and grades are created per classroom.
 *
 * Atomic: every per-classroom write runs inside one interactive transaction, so
 * a mid-run failure rolls the whole sandbox back rather than leaving a partial
 * classroom that the idempotency check would later mistake for "already done".
 */

import getPrisma from '@classmoji/database';
import { canonicalTimeZone, defaultContentRepoName } from '@classmoji/utils';
import { createWithUniqueClassroomSlug } from './classroomSlug.ts';
import { purgeClassroomMedia } from '../media/index.ts';
import {
  NO_SERVICE_AUDIT,
  recordForActor,
  recordPlatformAudit,
  type AuditActor,
  type ServiceAudit,
} from './audit.service.ts';

const EXAMPLE_ORG = {
  provider: 'GITHUB' as const,
  provider_id: 'example-org',
  login: 'classmoji-examples',
};

const DEMO_PEOPLE = [
  {
    login: 'example-ta',
    name: 'Avery (TA)',
    email: 'ta@example.classmoji',
    provider_id: 'ex-10000001',
    role: 'ASSISTANT' as const,
  },
  {
    login: 'example-student-1',
    name: 'Sam Rivera',
    email: 's1@example.classmoji',
    provider_id: 'ex-10000002',
    role: 'STUDENT' as const,
  },
  {
    login: 'example-student-2',
    name: 'Priya Shah',
    email: 's2@example.classmoji',
    provider_id: 'ex-10000003',
    role: 'STUDENT' as const,
  },
  {
    login: 'example-student-3',
    name: 'Diego Costa',
    email: 's3@example.classmoji',
    provider_id: 'ex-10000004',
    role: 'STUDENT' as const,
  },
];

const EMOJI_SCALE = [
  { emoji: '🔴', grade: 50, description: 'Needs Work' },
  { emoji: '🟡', grade: 75, description: 'Getting There' },
  { emoji: '🟢', grade: 100, description: 'Great Work' },
  { emoji: '⭐', grade: 110, description: 'Outstanding' },
];

const LETTER_SCALE = [
  { letter_grade: 'A', min_grade: 90 },
  { letter_grade: 'B', min_grade: 80 },
  { letter_grade: 'C', min_grade: 70 },
  { letter_grade: 'D', min_grade: 60 },
  { letter_grade: 'F', min_grade: 0 },
];

export async function provisionExampleClassroom(params: {
  ownerUserId: string;
  ownerLogin: string;
  /** The creator's browser zone; validated here, dropped when invalid. */
  timezone?: string | null;
  /**
   * Who asked for it, for the new sandbox's CLASSROOM / CREATE row (its
   * owner). Written only when this call built the sandbox: an existing one is
   * handed back with no row. Null (the default) writes nothing.
   */
  actor?: AuditActor | null;
}): Promise<{ id: string; slug: string; audit: ServiceAudit } | null> {
  const { ownerUserId, ownerLogin, actor = null } = params;
  const timezone = canonicalTimeZone(params.timezone);
  const prisma = getPrisma();

  // Shared mock org. Leave github_installation_id NULL on purpose. It's idempotent
  // and shared across every sandbox, so it lives outside the per-classroom tx.
  const org = await prisma.gitOrganization.upsert({
    where: {
      provider_provider_id: {
        provider: EXAMPLE_ORG.provider,
        provider_id: EXAMPLE_ORG.provider_id,
      },
    },
    update: {},
    create: {
      provider: EXAMPLE_ORG.provider,
      provider_id: EXAMPLE_ORG.provider_id,
      login: EXAMPLE_ORG.login,
    },
  });

  const slug = `example-${ownerLogin}`.toLowerCase();

  // Idempotent, keyed on IDENTITY rather than on the slug.
  //
  // `example-{login}` is globally unique only because GitHub logins are — one
  // real classroom slugged `example-tim` and this user's sandbox has to take a
  // suffix. A slug lookup would then miss forever and re-provision on every
  // call. The owner's membership in an is_example classroom under the shared
  // mock org is the thing that is actually stable.
  const existing = await prisma.classroom.findFirst({
    where: {
      git_org_id: org.id,
      is_example: true,
      memberships: { some: { user_id: ownerUserId, role: 'OWNER' } },
    },
    select: { id: true, slug: true },
  });
  if (existing) return { ...existing, audit: NO_SERVICE_AUDIT };

  // Build the entire sandbox in ONE interactive transaction so it's all-or-
  // nothing: any failure rolls back every write, leaving no partial classroom to
  // strand a user in (and the idempotency check above stays accurate, so the next
  // signup retries from a clean slate). Timeout is raised for the ~30 sequential
  // writes; all of them go through `tx`, never `prisma`.
  //
  // The slug guard wraps the transaction from OUTSIDE: a P2002 raised inside an
  // interactive transaction aborts the whole thing (Postgres 25P02), so a retry
  // attempted from within would fail every remaining candidate.
  const { result } = await createWithUniqueClassroomSlug(
    { slug, orgLogin: EXAMPLE_ORG.login },
    classroomSlug =>
      buildExampleSandbox({
        ownerUserId,
        ownerLogin,
        gitOrgId: org.id,
        slug: classroomSlug,
        timezone,
      })
  );
  // The sandbox is built and committed, its owner a member: its first row.
  const audit = await recordForActor(actor, {
    classroomId: result.id,
    resourceType: 'CLASSROOM',
    resourceId: result.id,
    action: 'CREATE',
    data: { is_example: true },
  });
  return { ...result, audit };
}

/**
 * Build one example sandbox on one candidate slug.
 *
 * Split out from `provisionExampleClassroom` so the slug retry can wrap the
 * whole `$transaction` call — a retry attempted from inside an aborted
 * transaction fails every remaining candidate.
 */
function buildExampleSandbox(args: {
  ownerUserId: string;
  ownerLogin: string;
  gitOrgId: string;
  slug: string;
  timezone: string | null;
}): Promise<{ id: string; slug: string }> {
  const { ownerUserId, ownerLogin, gitOrgId, slug, timezone } = args;
  const prisma = getPrisma();

  return prisma.$transaction(
    async tx => {
      const classroom = await tx.classroom.create({
        data: {
          git_org_id: gitOrgId,
          slug,
          name: 'Example Course',
          content_namespace: slug,
          content_repo: defaultContentRepoName(slug),
          is_example: true,
          created_by: ownerUserId,
          plan_owner_id: ownerUserId,
          settings: {
            create: { quizzes_enabled: true, timezone },
          },
        },
      });

      // The real user holds BOTH roles in their sandbox: OWNER (to explore the
      // instructor side) and STUDENT (to explore the student side). The landing
      // shows one card per role, and the in-classroom tour adapts to whichever
      // view they open.
      await tx.classroomMembership.create({
        data: {
          classroom_id: classroom.id,
          user_id: ownerUserId,
          role: 'OWNER',
          has_accepted_invite: true,
        },
      });
      await tx.classroomMembership.create({
        data: {
          classroom_id: classroom.id,
          user_id: ownerUserId,
          role: 'STUDENT',
          has_accepted_invite: true,
        },
      });

      // Shared demo personas + their memberships in this classroom.
      let taUser: { id: string } | null = null;
      const studentUsers: { id: string; login: string }[] = [];
      for (const p of DEMO_PEOPLE) {
        // Personas are made up: no GitHub account, so no picture to show.
        // They carry no image at all and the UI draws their initials. A URL
        // here would be a guess at someone else's service (GitHub's
        // github.com/identicons/<login>.png 404s for logins that don't exist,
        // which is how they came to show a broken-image icon, issue #374).
        // Re-seeding also clears a stale image on an existing persona row.
        const image = null;
        const account = await tx.account.findUnique({
          where: { provider_id_account_id: { provider_id: 'github', account_id: p.provider_id } },
          select: { user_id: true },
        });
        const user = account
          ? await tx.user.update({
              where: { id: account.user_id },
              data: {
                image,
                accounts: {
                  updateMany: {
                    where: { provider_id: 'github', account_id: p.provider_id },
                    data: { image },
                  },
                },
              },
            })
          : await tx.user.create({
              data: {
                name: p.name,
                email: p.email,
                image,
                school_id: 'example',
                accounts: {
                  create: {
                    provider_id: 'github',
                    account_id: p.provider_id,
                    username: p.login,
                    image,
                  },
                },
              },
            });
        await tx.classroomMembership.create({
          data: {
            classroom_id: classroom.id,
            user_id: user.id,
            role: p.role,
            has_accepted_invite: true,
          },
        });
        if (p.role === 'ASSISTANT') taUser = user;
        else studentUsers.push({ id: user.id, login: p.login });
      }

      // Module -> two assignments submitting through one repository (Part 1
      // graded + released, Part 2 awaiting grading).
      const courseModule = await tx.module.create({
        data: {
          classroom_id: classroom.id,
          title: 'Week 1: Hello World',
          slug: 'week-1-hello-world',
          position: 0,
          is_published: true,
        },
      });
      const courseRepository = await tx.repository.create({
        data: {
          classroom_id: classroom.id,
          title: 'hello-world',
          template: 'classmoji-examples/hello-world-template',
          type: 'INDIVIDUAL',
          is_published: true,
        },
      });
      const assignment1 = await tx.assignment.create({
        data: {
          module_id: courseModule.id,
          type: 'REPO',
          repository_id: courseRepository.id,
          title: 'Hello World Part 1',
          weight: 50,
          is_published: true,
          grades_released: true,
        },
      });
      const assignment2 = await tx.assignment.create({
        data: {
          module_id: courseModule.id,
          type: 'REPO',
          repository_id: courseRepository.id,
          title: 'Hello World Part 2',
          weight: 50,
          is_published: true,
          grades_released: false,
        },
      });

      // Grade scales.
      for (const m of EMOJI_SCALE) {
        await tx.emojiMapping.create({
          data: { classroom_id: classroom.id, ...m, extra_tokens: 0 },
        });
      }
      for (const lg of LETTER_SCALE) {
        await tx.letterGradeMapping.create({ data: { classroom_id: classroom.id, ...lg } });
      }

      // Per-student repos, Part 1 grades + token gains, ungraded Part 2 for the queue.
      const gradeEmojis = ['🟢', '🟡', '🔴'];
      let firstGitRepoAssignment: { id: string } | null = null;
      for (let i = 0; i < studentUsers.length; i++) {
        const student = studentUsers[i];
        const emoji = gradeEmojis[i];
        const gradeValue = EMOJI_SCALE.find(m => m.emoji === emoji)?.grade ?? 0;

        const gitRepo = await tx.gitRepo.create({
          data: {
            classroom_id: classroom.id,
            repository_id: courseRepository.id,
            provider: 'GITHUB',
            provider_id: `example-repo-${ownerLogin}-${student.login}`,
            name: `${student.login}-hello-world`,
            student_id: student.id,
          },
        });
        const gitRepoAssignment = await tx.gitRepoAssignment.create({
          data: {
            git_repo_id: gitRepo.id,
            assignment_id: assignment1.id,
            provider: 'GITHUB',
            provider_id: `example-issue-${ownerLogin}-${student.login}`,
            provider_issue_number: 100 + i,
            status: 'CLOSED',
          },
        });
        if (i === 0) firstGitRepoAssignment = gitRepoAssignment;

        await tx.assignmentGrade.create({
          data: {
            git_repo_assignment_id: gitRepoAssignment.id,
            grader_id: taUser?.id ?? null,
            emoji,
          },
        });
        await tx.tokenTransaction.create({
          data: {
            classroom_id: classroom.id,
            student_id: student.id,
            git_repo_assignment_id: gitRepoAssignment.id,
            amount: gradeValue,
            type: 'GAIN',
            balance_after: gradeValue,
          },
        });
        await tx.gitRepoAssignment.create({
          data: {
            git_repo_id: gitRepo.id,
            assignment_id: assignment2.id,
            provider: 'GITHUB',
            provider_id: `example-issue-p2-${ownerLogin}-${student.login}`,
            provider_issue_number: 200 + i,
            status: 'CLOSED',
          },
        });
      }

      // The owner's OWN student submissions, so their student-view dashboard,
      // assignments, grades, and tokens are populated (graded Part 1 + open Part 2).
      const selfGitRepo = await tx.gitRepo.create({
        data: {
          classroom_id: classroom.id,
          repository_id: courseRepository.id,
          provider: 'GITHUB',
          provider_id: `example-repo-${ownerLogin}-self`,
          name: `${ownerLogin}-hello-world`,
          student_id: ownerUserId,
        },
      });
      const selfPart1 = await tx.gitRepoAssignment.create({
        data: {
          git_repo_id: selfGitRepo.id,
          assignment_id: assignment1.id,
          provider: 'GITHUB',
          provider_id: `example-issue-${ownerLogin}-self`,
          provider_issue_number: 110,
          status: 'CLOSED',
        },
      });
      await tx.assignmentGrade.create({
        data: { git_repo_assignment_id: selfPart1.id, grader_id: taUser?.id ?? null, emoji: '⭐' },
      });
      await tx.tokenTransaction.create({
        data: {
          classroom_id: classroom.id,
          student_id: ownerUserId,
          git_repo_assignment_id: selfPart1.id,
          amount: 110,
          type: 'GAIN',
          balance_after: 110,
        },
      });
      await tx.gitRepoAssignment.create({
        data: {
          git_repo_id: selfGitRepo.id,
          assignment_id: assignment2.id,
          provider: 'GITHUB',
          provider_id: `example-issue-p2-${ownerLogin}-self`,
          provider_issue_number: 210,
          status: 'CLOSED',
        },
      });

      // A few calendar events over the coming days.
      const calendarDefs = [
        {
          title: 'Week 1 Lecture',
          event_type: 'LECTURE' as const,
          offsetDays: 1,
          location: 'Room 101',
        },
        { title: 'Week 1 Lab', event_type: 'LAB' as const, offsetDays: 2, location: 'Room 101' },
        {
          title: 'TA Office Hours',
          event_type: 'OFFICE_HOURS' as const,
          offsetDays: 3,
          location: 'Online',
        },
      ];
      for (const ev of calendarDefs) {
        const start = new Date(Date.now() + ev.offsetDays * 24 * 60 * 60 * 1000);
        start.setHours(10, 0, 0, 0);
        const end = new Date(start.getTime() + 90 * 60 * 1000);
        await tx.calendarEvent.create({
          data: {
            classroom_id: classroom.id,
            title: ev.title,
            event_type: ev.event_type,
            start_time: start,
            end_time: end,
            created_by: taUser?.id ?? ownerUserId,
            location: ev.location,
          },
        });
      }

      // One pending regrade request from the lowest-graded student.
      if (firstGitRepoAssignment && studentUsers[0]) {
        await tx.regradeRequest.create({
          data: {
            git_repo_assignment_id: firstGitRepoAssignment.id,
            classroom_id: classroom.id,
            student_id: studentUsers[0].id,
            status: 'IN_REVIEW',
            student_comment: 'I believe my solution deserves a higher grade.',
            previous_grade: ['🔴'],
          },
        });
      }

      return { id: classroom.id, slug: classroom.slug };
    },
    { maxWait: 10000, timeout: 30000 }
  );
}

// ───────── cleanup ─────────

/**
 * How long a sandbox lives, used or not. Provisioning is idempotent and on
 * demand, so deleting one costs the owner nothing but a second or two the
 * next time they click "Take a tour".
 */
export const ABANDONED_EXAMPLE_AGE_DAYS = 3;

export interface ExampleCleanupReport {
  /** Sandboxes older than the cutoff. */
  candidates: number;
  /** Of those, deleted. */
  deleted: number;
  /** Of those, kept for now: their media purge failed (retried next run). */
  kept: number;
}

/**
 * Delete every example classroom older than the cutoff, whatever happened in
 * it. A sandbox is a tour prop, not a course: nothing done in one is kept, and
 * "Take a tour" makes a fresh one. (Counting "used" sandboxes kept all of them:
 * an admin rollout and the tour's own page views wrote audit rows into each.)
 *
 * The row delete cascades through memberships, repositories, git repos,
 * grades, and audit rows, as the danger-zone delete does for a real
 * classroom; there is no Github side to clean because the sandbox org has no
 * installation. A sandbox holding media goes through `purgeClassroomMedia`
 * first, as `classroom.deleteById` does, so no R2 object is left unnamed; one
 * whose purge fails stays until the next run.
 *
 * A run that deletes at least one sandbox leaves one `platform_audit_logs`
 * row, `classroom.delete_sandboxes` (no actor: the schedule), with how many
 * classrooms went and how many audit rows they held (counted just before each
 * delete). A failure writing it is logged (`audit_miss`), never thrown.
 */
export async function deleteAbandonedExampleClassrooms(
  options: { olderThanDays?: number; now?: Date } = {}
): Promise<ExampleCleanupReport> {
  const days = options.olderThanDays ?? ABANDONED_EXAMPLE_AGE_DAYS;
  const now = options.now ?? new Date();
  const cutoff = new Date(now.getTime() - days * 24 * 60 * 60 * 1000);
  const prisma = getPrisma();

  const candidates = await prisma.classroom.findMany({
    where: { is_example: true, created_at: { lt: cutoff } },
    select: { id: true, _count: { select: { media_objects: true } } },
  });

  const plain = candidates.filter(c => (c._count.media_objects ?? 0) === 0).map(c => c.id);
  const auditRowsOf = (ids: string[]) =>
    prisma.auditLog.count({ where: { classroom_id: { in: ids } } });
  let deleted = 0;
  let auditRows = 0;
  if (plain.length > 0) {
    const rows = await auditRowsOf(plain);
    const result = await prisma.classroom.deleteMany({
      where: { id: { in: plain }, is_example: true },
    });
    deleted += result.count;
    if (result.count > 0) auditRows += rows;
  }

  for (const c of candidates.filter(c => (c._count.media_objects ?? 0) > 0)) {
    try {
      await purgeClassroomMedia(c.id);
      const rows = await auditRowsOf([c.id]);
      const result = await prisma.classroom.deleteMany({ where: { id: c.id, is_example: true } });
      deleted += result.count;
      if (result.count > 0) auditRows += rows;
    } catch (error: unknown) {
      console.error('[exampleClassroom] media purge failed; kept until next run', {
        classroomId: c.id,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  if (deleted > 0) {
    await recordPlatformAudit({
      actor_id: null,
      action: 'classroom.delete_sandboxes',
      target_type: 'classrooms',
      target_id: null,
      classroom_id: null,
      data: { classrooms: deleted, audit_rows: auditRows },
    });
  }

  return { candidates: candidates.length, deleted, kept: candidates.length - deleted };
}
