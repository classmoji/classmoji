/**
 * S4 — role alignment matrix (plan §8, HIGH) over the Phase-2 tool + resource
 * surface: for each role tier, one allow and one deny at the adjacent role
 * boundary, plus the not-a-member branch, assignment_update per-field
 * tiering, roster field tiering, and S2 revocation extended to a WRITE tool.
 *
 * Test-integrity guard (S10): prof-classmoji holds OWNER+ASSISTANT+STUDENT and
 * passes every role gate — it is used ONLY for OWNER-allow paths. Every
 * denial uses a single-role identity, and the first test PROVES the
 * identities are distinct single-role users (modeled on
 * apps/webapp/tests/auth.setup.ts:122-149).
 *
 * Audit: each successful write is asserted against audit_logs (every write is
 * its own row).
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  callTool,
  CleanupStack,
  deleteMcpAuditRows,
  deleteMintedTokens,
  deleteTestNotifications,
  DEV_REF,
  expectAuditRow,
  expectForbidden,
  expectScopedNotFound,
  getPrisma,
  grantTestPro,
  loadFixtures,
  mintToken,
  readResource,
  RESOURCE_FORBIDDEN,
  revokeToken,
  rpcRaw,
  startServer,
  type Fixtures,
  type MintedToken,
  type ServerHandle,
  OWNER_LOGIN,
} from './helpers.ts';

const prisma = getPrisma();
const suiteStart = new Date();
const cleanup = new CleanupStack();

let server: ServerHandle;
let fx: Fixtures;

let ownerMint: MintedToken; // prof-classmoji — OWNER-allow paths ONLY
let teacherMint: MintedToken; // fake-teacher — TEACHER (single role)
let taMint: MintedToken; // fake-ta — ASSISTANT (single role)
let student1Mint: MintedToken; // fake-student-1 — STUDENT (single role)
let student2Mint: MintedToken; // fake-student-2 — STUDENT (single role)
let otherOwnerMint: MintedToken; // fake-other-owner — no dev-classroom membership

let owner: string;
let teacher: string;
let ta: string;
let student1: string;
let student2: string;
let otherOwner: string;

/** Assignment created for this file (no GitRepoAssignments → the notifying
 * update paths have zero recipients). */
let tierAssignmentId: string;
/** Page created for this file (dev classroom, draft). */
let tierPageId: string;
let itemPageId: string;

const S4_TITLES = {
  assignment: 'MCP-S4 Tier Assignment',
  page: 'MCP-S4 Tier Page',
  pageRenamed: 'MCP-S4 Tier Page Renamed',
  itemPage: 'MCP-S4 Module Item Page',
  module: 'MCP-S4 Module',
  moduleRenamed: 'MCP-S4 Module Renamed',
  taEvent: 'MCP-S4 TA Event',
  ownerEvent: 'MCP-S4 Owner Event',
  revocationEvent: 'MCP-S4 Revocation Event',
  letterGrade: 'MCPZ',
} as const;

beforeAll(async () => {
  fx = await loadFixtures();

  // Defensive pre-clean (crashed earlier runs must not break unique keys).
  await prisma.assignment.deleteMany({
    where: { title: S4_TITLES.assignment, repository: { classroom_id: fx.dev.id } },
  });
  await prisma.page.deleteMany({
    where: {
      title: { in: [S4_TITLES.page, S4_TITLES.pageRenamed, S4_TITLES.itemPage] },
      classroom_id: fx.dev.id,
    },
  });
  await prisma.module.deleteMany({
    where: {
      title: { in: [S4_TITLES.module, S4_TITLES.moduleRenamed] },
      classroom_id: fx.dev.id,
    },
  });
  await prisma.calendarEvent.deleteMany({
    where: {
      title: { in: [S4_TITLES.taEvent, S4_TITLES.ownerEvent, S4_TITLES.revocationEvent] },
      classroom_id: fx.dev.id,
    },
  });
  await prisma.letterGradeMapping.deleteMany({
    where: { classroom_id: fx.dev.id, letter_grade: S4_TITLES.letterGrade },
  });
  // The team fixture must START ungraded (it must also END ungraded), and
  // carry no stray token transactions (a concurrent agent shares this DB).
  await prisma.assignmentGrade.deleteMany({
    where: { git_repo_assignment_id: fx.teamGra.id },
  });
  await prisma.tokenTransaction.deleteMany({
    where: { git_repo_assignment_id: fx.teamGra.id },
  });

  server = await startServer();

  [ownerMint, teacherMint, taMint, student1Mint, student2Mint, otherOwnerMint] = await Promise.all([
    mintToken({ login: OWNER_LOGIN }),
    mintToken({ login: 'fake-teacher' }),
    mintToken({ login: 'fake-ta' }),
    mintToken({ login: 'fake-student-1' }),
    mintToken({ login: 'fake-student-2' }),
    mintToken({ login: 'fake-other-owner' }),
  ]);
  owner = ownerMint.access_token;
  teacher = teacherMint.access_token;
  ta = taMint.access_token;
  student1 = student1Mint.access_token;
  student2 = student2Mint.access_token;
  otherOwner = otherOwnerMint.access_token;

  const tierAssignment = await prisma.assignment.create({
    data: {
      module_id: fx.releasedAssignment.module_id,
      type: 'REPO',
      repository_id: fx.devRepository.id,
      title: S4_TITLES.assignment,
      weight: 10,
      is_published: false,
    },
  });
  tierAssignmentId = tierAssignment.id;
  cleanup.add('tier assignment', () =>
    prisma.assignment.deleteMany({ where: { id: tierAssignmentId } })
  );

  const tierPage = await prisma.page.create({
    data: {
      classroom_id: fx.dev.id,
      title: S4_TITLES.page,
      content_path: 'pages/mcp-s4-tier-page',
      created_by: fx.users.owner.id,
    },
  });
  tierPageId = tierPage.id;
  cleanup.add('tier page (fallback if page_delete test did not run)', () =>
    prisma.page.deleteMany({ where: { id: tierPageId } })
  );

  // The module tools' item step. Its own page: the page tools later delete the
  // tier page, which must not be the target of a live module item.
  const itemPage = await prisma.page.create({
    data: {
      classroom_id: fx.dev.id,
      title: S4_TITLES.itemPage,
      content_path: 'pages/mcp-s4-module-item-page',
      created_by: fx.users.owner.id,
    },
  });
  itemPageId = itemPage.id;
  cleanup.add('module item page', () => prisma.page.deleteMany({ where: { id: itemPageId } }));

  // Quiz resources and quiz extensions are Pro.
  await grantTestPro(fx.users.owner.id, 's4', cleanup);
}, 300_000);

afterAll(async () => {
  try {
    await cleanup.run();
  } finally {
    try {
      await deleteMcpAuditRows(
        suiteStart,
        Object.values(fx?.users ?? {}).map(u => u.id)
      );
      await deleteTestNotifications(suiteStart, [fx.dev.id, fx.foreign.id]);
      await deleteMintedTokens();
    } finally {
      await server?.stop();
      await prisma.$disconnect();
    }
  }
}, 120_000);

// ─── S10 guard: the denial identities are DISTINCT single-role users ─────────

describe('identity integrity (S10 guard)', () => {
  it('all matrix identities are distinct users', () => {
    const ids = [
      ownerMint.user_id,
      teacherMint.user_id,
      taMint.user_id,
      student1Mint.user_id,
      student2Mint.user_id,
      otherOwnerMint.user_id,
    ];
    expect(new Set(ids).size).toBe(ids.length);
    expect(teacherMint.login).toBe('fake-teacher');
    expect(taMint.login).toBe('fake-ta');
    expect(student1Mint.login).toBe('fake-student-1');
  });

  it('denial identities hold exactly ONE role in the dev classroom (never multi-role)', async () => {
    const rolesOf = async (userId: string) =>
      (
        await prisma.classroomMembership.findMany({
          where: { classroom_id: fx.dev.id, user_id: userId },
          select: { role: true },
        })
      ).map(m => m.role);

    expect(await rolesOf(teacherMint.user_id)).toEqual(['TEACHER']);
    expect(await rolesOf(taMint.user_id)).toEqual(['ASSISTANT']);
    expect(await rolesOf(student1Mint.user_id)).toEqual(['STUDENT']);
    expect(await rolesOf(otherOwnerMint.user_id)).toEqual([]);
    // …and the all-roles identity really is multi-role (allow-path only).
    expect((await rolesOf(ownerMint.user_id)).sort()).toEqual(['ASSISTANT', 'OWNER', 'STUDENT']);
  });
});

// ─── Grading tier (TEACHING_TEAM; remove_all OWNER) ──────────────────────────

describe('grading tools', () => {
  it('grade_add/remove: TA and TEACHER allowed, STUDENT denied, remove_all OWNER-only', async () => {
    const gra = fx.teamGra.id;

    // DENY (adjacent boundary): STUDENT cannot grade.
    expectForbidden(
      await callTool(student1, 'grade_add', {
        classroom: DEV_REF,
        git_repo_assignment_id: gra,
        emoji: '🟡',
      }),
      'grade_add as student',
      'INSUFFICIENT_ROLE'
    );

    // ALLOW: ASSISTANT adds 🟡 (extra_tokens=0 in the seed scale → no tokens).
    const added = await callTool(ta, 'grade_add', {
      classroom: DEV_REF,
      git_repo_assignment_id: gra,
      emoji: '🟡',
    });
    expect(added.isError).toBe(false);
    expect(added.payload.deduplicated).toBe(false);
    await expectAuditRow({
      userId: taMint.user_id,
      classroomId: fx.dev.id,
      role: 'ASSISTANT',
      resourceType: 'GIT_REPO_ASSIGNMENT',
      action: 'CREATE',
      resourceId: gra,
      tool: 'grade_add',
      since: suiteStart,
    });

    // The orchestrator dedups a repeated emoji silently; the tool surfaces it.
    const duped = await callTool(ta, 'grade_add', {
      classroom: DEV_REF,
      git_repo_assignment_id: gra,
      emoji: '🟡',
    });
    expect(duped.isError).toBe(false);
    expect(duped.payload.deduplicated).toBe(true);
    expect(await prisma.assignmentGrade.count({ where: { git_repo_assignment_id: gra } })).toBe(1);

    // ALLOW: ⭐ too, so remove and remove_all each have a target.
    const starred = await callTool(ta, 'grade_add', {
      classroom: DEV_REF,
      git_repo_assignment_id: gra,
      emoji: '⭐',
    });
    expect(starred.isError).toBe(false);
    const grades = starred.payload.grades as Array<{ id: string; emoji: string }>;
    const yellowGrade = grades.find(g => g.emoji === '🟡');
    expect(yellowGrade).toBeDefined();

    // S9: an emoji outside the classroom scale is rejected up front.
    const junk = await callTool(ta, 'grade_add', {
      classroom: DEV_REF,
      git_repo_assignment_id: gra,
      emoji: '🦄',
    });
    expect(junk.isError).toBe(true);
    expect(junk.payload.error).toBe('invalid_params');

    // ALLOW: TEACHER (grading tier includes TEACHER) removes 🟡.
    const removed = await callTool(teacher, 'grade_remove', {
      classroom: DEV_REF,
      git_repo_assignment_id: gra,
      grade_id: yellowGrade!.id,
    });
    expect(removed.isError).toBe(false);
    await expectAuditRow({
      userId: teacherMint.user_id,
      classroomId: fx.dev.id,
      role: 'TEACHER',
      resourceType: 'GIT_REPO_ASSIGNMENT',
      action: 'DELETE',
      resourceId: gra,
      tool: 'grade_remove',
      since: suiteStart,
    });

    // DENY (adjacent boundary): remove_all is OWNER-only — TEACHER refused.
    expectForbidden(
      await callTool(teacher, 'grade_remove_all', {
        classroom: DEV_REF,
        git_repo_assignment_id: gra,
      }),
      'grade_remove_all as teacher',
      'INSUFFICIENT_ROLE'
    );
    expect(await prisma.assignmentGrade.count({ where: { git_repo_assignment_id: gra } })).toBe(1);

    // ALLOW: OWNER clears the rest — the team fixture ends ungraded.
    const removedAll = await callTool(owner, 'grade_remove_all', {
      classroom: DEV_REF,
      git_repo_assignment_id: gra,
    });
    expect(removedAll.isError).toBe(false);
    expect(removedAll.payload.removed_count).toBe(1);
    await expectAuditRow({
      userId: ownerMint.user_id,
      classroomId: fx.dev.id,
      role: 'OWNER',
      resourceType: 'GIT_REPO_ASSIGNMENT',
      action: 'DELETE',
      resourceId: gra,
      tool: 'grade_remove_all',
      since: suiteStart,
    });
    expect(await prisma.assignmentGrade.count({ where: { git_repo_assignment_id: gra } })).toBe(0);
    // Zero-token emojis must not have minted anything DURING this suite
    // (timestamp-scoped: a concurrent agent may touch the shared fixture).
    expect(
      await prisma.tokenTransaction.count({
        where: { git_repo_assignment_id: gra, created_at: { gte: suiteStart } },
      })
    ).toBe(0);
  });
});

// ─── Grader assignment (OWNER + TEACHER) ────────────────────────────────────

describe('grader_assign / grader_unassign admit OWNER + TEACHER, like the web assignment page', () => {
  // The grader named is a STUDENT, who is never grader-eligible, so an admitted
  // caller reaches the handler and gets invalid_params without anything being
  // written or any GitHub call (the seeded repos are fake).
  const args = () => ({
    classroom: DEV_REF,
    git_repo_assignment_id: fx.teamGra.id,
    grader_id: fx.users['fake-student-1'].id,
  });

  it('a TEACHER passes the role gate', async () => {
    for (const tool of ['grader_assign', 'grader_unassign']) {
      const outcome = await callTool(teacher, tool, args());
      expect(outcome.isError, `${tool} as teacher`).toBe(true);
      expect(outcome.payload.error, `${tool} as teacher reaches the handler`).toBe(
        'invalid_params'
      );
    }
    expect(
      await prisma.gitRepoAssignmentGrader.count({
        where: { git_repo_assignment_id: fx.teamGra.id },
      })
    ).toBe(0);
  });

  it('an ASSISTANT and a STUDENT are refused', async () => {
    for (const tool of ['grader_assign', 'grader_unassign']) {
      expectForbidden(await callTool(ta, tool, args()), `${tool} as ta`, 'INSUFFICIENT_ROLE');
      expectForbidden(
        await callTool(student1, tool, args()),
        `${tool} as student`,
        'INSUFFICIENT_ROLE'
      );
    }
    expect(
      await prisma.gitRepoAssignmentGrader.count({
        where: { git_repo_assignment_id: fx.teamGra.id },
      })
    ).toBe(0);
  });
});

// ─── Grading-scale tiers (OWNER-only) ───────────────────────────────────────

describe('OWNER-only tools deny the adjacent TEACHER boundary', () => {
  it('emoji/letter grade mappings: TEACHER denied, OWNER allowed (letter)', async () => {
    expectForbidden(
      await callTool(teacher, 'emoji_mapping_upsert', {
        classroom: DEV_REF,
        emoji: '🟢',
        grade: 100,
      }),
      'emoji_mapping_upsert as teacher',
      'INSUFFICIENT_ROLE'
    );
    expectForbidden(
      await callTool(teacher, 'letter_grade_mapping_upsert', {
        classroom: DEV_REF,
        letter_grade: S4_TITLES.letterGrade,
        min_grade: 0,
      }),
      'letter_grade_mapping_upsert as teacher',
      'INSUFFICIENT_ROLE'
    );
    expect(
      await prisma.letterGradeMapping.count({
        where: { classroom_id: fx.dev.id, letter_grade: S4_TITLES.letterGrade },
      })
    ).toBe(0);

    const created = await callTool(owner, 'letter_grade_mapping_upsert', {
      classroom: DEV_REF,
      letter_grade: S4_TITLES.letterGrade,
      min_grade: 1,
    });
    expect(created.isError).toBe(false);
    cleanup.add('letter grade mapping', () =>
      prisma.letterGradeMapping.deleteMany({
        where: { classroom_id: fx.dev.id, letter_grade: S4_TITLES.letterGrade },
      })
    );
    const row = await prisma.letterGradeMapping.findFirstOrThrow({
      where: { classroom_id: fx.dev.id, letter_grade: S4_TITLES.letterGrade },
    });
    expect(row.min_grade).toBe(1);
    await expectAuditRow({
      userId: ownerMint.user_id,
      classroomId: fx.dev.id,
      role: 'OWNER',
      resourceType: 'SETTINGS',
      action: 'UPDATE',
      resourceId: row.id,
      tool: 'letter_grade_mapping_upsert',
      since: suiteStart,
    });
  });

  it('token_grant: TEACHER denied; OWNER may grant only to enrolled STUDENTs', async () => {
    expectForbidden(
      await callTool(teacher, 'token_grant', {
        classroom: DEV_REF,
        student_id: fx.users['fake-student-3'].id,
        amount: 3,
      }),
      'token_grant as teacher',
      'INSUFFICIENT_ROLE'
    );

    // S9: a non-STUDENT target (the TA) is refused with the uniform not_found.
    expectScopedNotFound(
      await callTool(owner, 'token_grant', {
        classroom: DEV_REF,
        student_id: fx.users['fake-ta'].id,
        amount: 3,
      }),
      'token_grant to a non-student'
    );

    const before = await prisma.tokenTransaction.findFirst({
      where: { classroom_id: fx.dev.id, student_id: fx.users['fake-student-3'].id },
      orderBy: { created_at: 'desc' },
    });
    const balanceBefore = before?.balance_after ?? 0;

    const granted = await callTool(owner, 'token_grant', {
      classroom: DEV_REF,
      student_id: fx.users['fake-student-3'].id,
      amount: 3,
      description: 'MCP-S4 token grant',
    });
    expect(granted.isError).toBe(false);
    const txn = granted.payload.transaction as { id: string; balance_after: number };
    expect(txn.balance_after).toBe(balanceBefore + 3);
    cleanup.add('granted token transaction (balance restores to previous head)', () =>
      prisma.tokenTransaction.deleteMany({ where: { id: txn.id } })
    );
    await expectAuditRow({
      userId: ownerMint.user_id,
      classroomId: fx.dev.id,
      role: 'OWNER',
      resourceType: 'TOKEN_GRANT',
      action: 'CREATE',
      resourceId: txn.id,
      tool: 'token_grant',
      since: suiteStart,
    });
  });
});

// ─── submission_late_override (OWNER_TEACHER — the web shield button) ───────

describe('submission_late_override', () => {
  // The seeded 'Hello World Part 1' has no deadline, so nothing in it is late
  // and every set would be skipped as not_late. For this block: a deadline in
  // the past, fake-student-1 turned in LATE, fake-student-2 ON TIME, and the
  // rest never submitted. Everything is put back in afterAll, before later
  // blocks read these rows.
  const DEADLINE = new Date('2026-01-10T12:00:00Z');
  const LATE_CLOSE = new Date('2026-01-12T12:00:00Z');
  const ON_TIME_CLOSE = new Date('2026-01-09T12:00:00Z');

  let subs: Array<{ id: string; closed_at: Date | null; is_late_override: boolean }> = [];
  let deadlineBefore: Date | null = null;
  let foreignBefore = false;
  let student2GraId = '';

  beforeAll(async () => {
    const assignment = await prisma.assignment.findUniqueOrThrow({
      where: { id: fx.releasedAssignment.id },
      select: { student_deadline: true },
    });
    deadlineBefore = assignment.student_deadline;
    subs = await prisma.gitRepoAssignment.findMany({
      where: { assignment_id: fx.releasedAssignment.id, git_repo: { classroom_id: fx.dev.id } },
      select: { id: true, closed_at: true, is_late_override: true },
    });
    foreignBefore = (
      await prisma.gitRepoAssignment.findUniqueOrThrow({
        where: { id: fx.foreignGra.id },
        select: { is_late_override: true },
      })
    ).is_late_override;
    student2GraId = (
      await prisma.gitRepoAssignment.findUniqueOrThrow({
        where: {
          provider_provider_id: { provider: 'GITHUB', provider_id: 'fake-issue-fake-student-2' },
        },
        select: { id: true },
      })
    ).id;
    expect(subs.map(s => s.id)).toEqual(expect.arrayContaining([fx.student1Gra.id, student2GraId]));

    await prisma.assignment.update({
      where: { id: fx.releasedAssignment.id },
      data: { student_deadline: DEADLINE },
    });
    await prisma.gitRepoAssignment.updateMany({
      where: { id: { in: subs.map(s => s.id) } },
      data: { is_late_override: false, closed_at: null },
    });
    await prisma.gitRepoAssignment.update({
      where: { id: fx.student1Gra.id },
      data: { closed_at: LATE_CLOSE },
    });
    await prisma.gitRepoAssignment.update({
      where: { id: student2GraId },
      data: { closed_at: ON_TIME_CLOSE },
    });
  });

  afterAll(async () => {
    await prisma.$transaction([
      prisma.assignment.update({
        where: { id: fx.releasedAssignment.id },
        data: { student_deadline: deadlineBefore },
      }),
      ...subs.map(s =>
        prisma.gitRepoAssignment.update({
          where: { id: s.id },
          data: { closed_at: s.closed_at, is_late_override: s.is_late_override },
        })
      ),
      prisma.gitRepoAssignment.update({
        where: { id: fx.foreignGra.id },
        data: { is_late_override: foreignBefore },
      }),
    ]);
  });

  const overrideOf = async (id: string) =>
    (
      await prisma.gitRepoAssignment.findUniqueOrThrow({
        where: { id },
        select: { is_late_override: true },
      })
    ).is_late_override;

  it('TEACHER sets + clears; ASSISTANT/STUDENT denied; on-time skipped; foreign ids never written', async () => {
    const gra = fx.student1Gra.id;

    // DENY (role gate): ASSISTANT and STUDENT are outside OWNER_TEACHER.
    for (const [token, who] of [
      [ta, 'assistant'],
      [student1, 'student'],
    ] as const) {
      expectForbidden(
        await callTool(token, 'submission_late_override', {
          classroom: DEV_REF,
          git_repo_assignment_id: gra,
          is_late_override: true,
        }),
        `submission_late_override as ${who}`,
        'INSUFFICIENT_ROLE'
      );
    }
    expect(await overrideOf(gra)).toBe(false);

    // ALLOW: TEACHER, list mode — a late row, an on-time row, a foreign id.
    const set = await callTool(teacher, 'submission_late_override', {
      classroom: DEV_REF,
      git_repo_assignment_ids: [gra, student2GraId, fx.foreignGra.id],
      is_late_override: true,
    });
    expect(set.isError).toBe(false);
    expect(set.payload).toMatchObject({
      mode: 'ids',
      updated_count: 1,
      updated_ids: [gra],
      not_late_count: 1,
      not_late_ids: [student2GraId],
      not_found_count: 1,
      not_found_ids: [fx.foreignGra.id],
    });
    expect(await overrideOf(gra)).toBe(true);
    expect(await overrideOf(student2GraId)).toBe(false);
    expect(await overrideOf(fx.foreignGra.id)).toBe(foreignBefore);
    await expectAuditRow({
      userId: teacherMint.user_id,
      classroomId: fx.dev.id,
      role: 'TEACHER',
      resourceType: 'GIT_REPO_ASSIGNMENT',
      action: 'UPDATE',
      resourceId: gra,
      tool: 'submission_late_override',
      since: suiteStart,
    });

    // A single on-time id → success with a not_late reason, nothing written.
    const onTime = await callTool(teacher, 'submission_late_override', {
      classroom: DEV_REF,
      git_repo_assignment_id: student2GraId,
      is_late_override: true,
    });
    expect(onTime.isError).toBe(false);
    expect(onTime.payload).toMatchObject({ updated_count: 0, not_late_count: 1 });
    expect(String(onTime.payload.reason)).toMatch(/^not_late/);
    expect(await overrideOf(student2GraId)).toBe(false);

    // Repeat → unchanged, no write.
    const again = await callTool(teacher, 'submission_late_override', {
      classroom: DEV_REF,
      git_repo_assignment_id: gra,
      is_late_override: true,
    });
    expect(again.payload).toMatchObject({ updated_count: 0, unchanged_count: 1 });

    // Single mode on a foreign id / assignment mode on a foreign assignment →
    // the uniform not_found, nothing written.
    expectScopedNotFound(
      await callTool(teacher, 'submission_late_override', {
        classroom: DEV_REF,
        git_repo_assignment_id: fx.foreignGra.id,
        is_late_override: !foreignBefore,
      }),
      'submission_late_override on a foreign submission'
    );
    expectScopedNotFound(
      await callTool(teacher, 'submission_late_override', {
        classroom: DEV_REF,
        assignment_id: fx.foreignAssignment.id,
        is_late_override: !foreignBefore,
      }),
      'submission_late_override on a foreign assignment'
    );
    expect(await overrideOf(fx.foreignGra.id)).toBe(foreignBefore);

    // Clear → false, audited with value:false.
    const cleared = await callTool(teacher, 'submission_late_override', {
      classroom: DEV_REF,
      git_repo_assignment_id: gra,
      is_late_override: false,
    });
    expect(cleared.payload).toMatchObject({ mode: 'single', updated_count: 1 });
    expect(await overrideOf(gra)).toBe(false);
    const clearAudit = await prisma.auditLog.findFirst({
      where: {
        user_id: teacherMint.user_id,
        resource_id: gra,
        resource_type: 'GIT_REPO_ASSIGNMENT',
        timestamp: { gte: suiteStart },
        data: { path: ['value'], equals: false },
      },
    });
    expect(clearAudit?.data).toMatchObject({ tool: 'submission_late_override', value: false });
  });

  it('OWNER exempts a whole assignment: only late, submitted rows; missing work keeps its zero', async () => {
    const unsubmitted = subs.length - 2;
    expect(unsubmitted).toBeGreaterThan(0);

    const res = await callTool(owner, 'submission_late_override', {
      classroom: DEV_REF,
      assignment_id: fx.releasedAssignment.id,
      is_late_override: true,
    });
    expect(res.isError).toBe(false);
    expect(res.payload).toMatchObject({
      mode: 'assignment',
      matched_count: subs.length,
      updated_count: 1,
      updated_ids: [fx.student1Gra.id],
      not_late_count: 1,
      not_late_ids: [student2GraId],
      not_submitted_count: unsubmitted,
      // student-1 (turned in late) + every unsubmitted row past the deadline.
      late_count: 1 + unsubmitted,
      late_updated_count: 1,
    });
    expect(
      await prisma.gitRepoAssignment.count({
        where: { id: { in: subs.map(s => s.id) }, is_late_override: true },
      })
    ).toBe(1);
  });
});

// ─── submission_feedback_update (TEACHING_TEAM — the grading tier) ──────────

describe('submission_feedback_update and the feedback reads', () => {
  // The two fixture submissions' assignments are put In Classmoji and
  // unreleased for this block and the three fixture submissions' texts
  // cleared; afterAll puts every one of them back as it found it, before later
  // blocks read these rows.
  const TEXT = 'MCP-S4 feedback: the loop never ends on an empty list.';
  const TEAM_TEXT = 'MCP-S4 team feedback: split the parser out.';
  let before: Array<{ id: string; grades_released: boolean; feedback_place: string }> = [];
  let textsBefore: Array<{
    git_repo_assignment_id: string;
    body: string;
    author_id: string | null;
    created_at: Date;
    updated_at: Date;
  }> = [];
  let teamAssignmentId = '';

  const feedbackIds = () => [fx.student1Gra.id, fx.teamGra.id, fx.foreignGra.id];

  beforeAll(async () => {
    teamAssignmentId = (
      await prisma.gitRepoAssignment.findUniqueOrThrow({
        where: { id: fx.teamGra.id },
        select: { assignment_id: true },
      })
    ).assignment_id;
    before = await prisma.assignment.findMany({
      where: { id: { in: [fx.releasedAssignment.id, teamAssignmentId] } },
      select: { id: true, grades_released: true, feedback_place: true },
    });
    await prisma.assignment.updateMany({
      where: { id: { in: before.map(a => a.id) } },
      data: { grades_released: false, feedback_place: 'IN_APP' },
    });
    textsBefore = await prisma.submissionFeedback.findMany({
      where: { git_repo_assignment_id: { in: feedbackIds() } },
      select: {
        git_repo_assignment_id: true,
        body: true,
        author_id: true,
        created_at: true,
        updated_at: true,
      },
    });
    await prisma.submissionFeedback.deleteMany({
      where: { git_repo_assignment_id: { in: feedbackIds() } },
    });
  });

  afterAll(async () => {
    await prisma.submissionFeedback.deleteMany({
      where: { git_repo_assignment_id: { in: feedbackIds() } },
    });
    if (textsBefore.length > 0) {
      await prisma.submissionFeedback.createMany({ data: textsBefore });
    }
    await prisma.$transaction(
      before.map(a =>
        prisma.assignment.update({
          where: { id: a.id },
          data: {
            grades_released: a.grades_released,
            feedback_place: a.feedback_place as 'IN_APP' | 'ISSUE' | 'PULL_REQUEST',
          },
        })
      )
    );
  });

  const storedText = async (id: string) =>
    (
      await prisma.submissionFeedback.findUnique({
        where: { git_repo_assignment_id: id },
        select: { body: true },
      })
    )?.body ?? null;

  const myGrades = async (token: string) =>
    (await callTool(token, 'my_grades', { classroom: DEV_REF })).payload as {
      grades: Array<{ id: string; feedback: unknown }>;
    };

  it('the teaching team writes, a student cannot, a foreign id is not found; audited', async () => {
    expectForbidden(
      await callTool(student1, 'submission_feedback_update', {
        classroom: DEV_REF,
        git_repo_assignment_id: fx.student1Gra.id,
        feedback: TEXT,
      }),
      'submission_feedback_update as student',
      'INSUFFICIENT_ROLE'
    );
    expect(await storedText(fx.student1Gra.id)).toBeNull();

    const set = await callTool(ta, 'submission_feedback_update', {
      classroom: DEV_REF,
      git_repo_assignment_id: fx.student1Gra.id,
      feedback: TEXT,
    });
    expect(set.isError).toBe(false);
    expect(set.payload).toMatchObject({
      submission_id: fx.student1Gra.id,
      feedback_set: true,
      length: TEXT.length,
      changed: true,
    });
    expect(JSON.stringify(set.payload)).not.toContain(TEXT);
    expect(await storedText(fx.student1Gra.id)).toBe(TEXT);
    await expectAuditRow({
      userId: taMint.user_id,
      classroomId: fx.dev.id,
      role: 'ASSISTANT',
      resourceType: 'GIT_REPO_ASSIGNMENT',
      action: 'UPDATE',
      resourceId: fx.student1Gra.id,
      tool: 'submission_feedback_update',
      since: suiteStart,
    });

    // The same text again: unchanged, no second row.
    const again = await callTool(ta, 'submission_feedback_update', {
      classroom: DEV_REF,
      git_repo_assignment_id: fx.student1Gra.id,
      feedback: TEXT,
    });
    expect(again.payload).toMatchObject({ feedback_set: true, changed: false });
    expect(
      await prisma.auditLog.count({
        where: {
          user_id: taMint.user_id,
          resource_id: fx.student1Gra.id,
          timestamp: { gte: suiteStart },
          data: { path: ['tool'], equals: 'submission_feedback_update' },
        },
      })
    ).toBe(1);

    expectScopedNotFound(
      await callTool(teacher, 'submission_feedback_update', {
        classroom: DEV_REF,
        git_repo_assignment_id: fx.foreignGra.id,
        feedback: TEXT,
      }),
      'submission_feedback_update on a foreign submission'
    );
    expect(await storedText(fx.foreignGra.id)).toBeNull();
  });

  it('staff read the text in get_submission and the marker in list_submissions', async () => {
    const detail = await callTool(teacher, 'get_submission', {
      classroom: DEV_REF,
      submission_id: fx.student1Gra.id,
    });
    expect(detail.isError).toBe(false);
    expect(detail.payload).toMatchObject({
      feedback_place: 'IN_APP',
      feedback_url: null,
      feedback_set: true,
      feedback: { text: TEXT, author: { id: taMint.user_id } },
    });

    const list = await callTool(teacher, 'list_submissions', {
      classroom: DEV_REF,
      assignment_id: fx.releasedAssignment.id,
    });
    const rows = (list.payload as { submissions: Array<{ id: string; feedback_set: boolean }> })
      .submissions;
    expect(rows.find(r => r.id === fx.student1Gra.id)?.feedback_set).toBe(true);
    expect(rows.filter(r => r.id !== fx.student1Gra.id).every(r => !r.feedback_set)).toBe(true);
    expect(JSON.stringify(list.payload)).not.toContain(TEXT);
  });

  it('a student reads it only once grades are released; another student never does', async () => {
    const unreleased = await myGrades(student1);
    expect(JSON.stringify(unreleased)).not.toContain(TEXT);

    await prisma.assignment.update({
      where: { id: fx.releasedAssignment.id },
      data: { grades_released: true },
    });
    const released = await myGrades(student1);
    expect(released.grades.find(g => g.id === fx.student1Gra.id)?.feedback).toMatchObject({
      place: 'IN_APP',
      text: TEXT,
    });
    expect(JSON.stringify(await myGrades(student2))).not.toContain(TEXT);
  });

  it("a team's feedback reaches every member once released, and clears", async () => {
    const set = await callTool(teacher, 'submission_feedback_update', {
      classroom: DEV_REF,
      git_repo_assignment_id: fx.teamGra.id,
      feedback: TEAM_TEXT,
    });
    expect(set.isError).toBe(false);
    expect(JSON.stringify(await myGrades(student2))).not.toContain(TEAM_TEXT);

    await prisma.assignment.update({
      where: { id: teamAssignmentId },
      data: { grades_released: true },
    });
    for (const token of [student1, student2]) {
      const team = (await myGrades(token)).grades.find(g => g.id === fx.teamGra.id);
      expect(team?.feedback).toMatchObject({ place: 'IN_APP', text: TEAM_TEXT });
    }

    const cleared = await callTool(teacher, 'submission_feedback_update', {
      classroom: DEV_REF,
      git_repo_assignment_id: fx.teamGra.id,
      feedback: '',
    });
    expect(cleared.payload).toMatchObject({ feedback_set: false, changed: true });
    expect(await storedText(fx.teamGra.id)).toBeNull();
  });
});

// ─── assignment_update per-field tiering (OWNER_TEACHER + in-handler gate) ──

describe('assignment_update per-field tiering', () => {
  it('TEACHER may flip grades_released + move student_deadline, NOT weight or the grader/release dates; ASSISTANT denied outright', async () => {
    // DENY (role gate): ASSISTANT is outside OWNER_TEACHER.
    expectForbidden(
      await callTool(ta, 'assignment_update', {
        classroom: DEV_REF,
        assignment_id: tierAssignmentId,
        grades_released: true,
      }),
      'assignment_update as assistant',
      'INSUFFICIENT_ROLE'
    );

    // ALLOW: TEACHER updates the TEACHER-tier fields.
    const deadline = '2026-08-15T23:59:00-04:00';
    const updated = await callTool(teacher, 'assignment_update', {
      classroom: DEV_REF,
      assignment_id: tierAssignmentId,
      grades_released: true,
      student_deadline: deadline,
    });
    expect(updated.isError).toBe(false);
    const afterTeacher = await prisma.assignment.findUniqueOrThrow({
      where: { id: tierAssignmentId },
    });
    expect(afterTeacher.grades_released).toBe(true);
    expect(afterTeacher.student_deadline?.toISOString()).toBe(new Date(deadline).toISOString());
    await expectAuditRow({
      userId: teacherMint.user_id,
      classroomId: fx.dev.id,
      role: 'TEACHER',
      resourceType: 'ASSIGNMENT',
      action: 'UPDATE',
      resourceId: tierAssignmentId,
      tool: 'assignment_update',
      since: suiteStart,
    });

    // DENY (in-handler per-field gate): weight is OWNER-only.
    const weightDenied = await callTool(teacher, 'assignment_update', {
      classroom: DEV_REF,
      assignment_id: tierAssignmentId,
      weight: 60,
    });
    expectForbidden(weightDenied, 'weight update as teacher', 'INSUFFICIENT_ROLE');
    expect(String(weightDenied.payload.message)).toMatch(/weight/);
    // …and a mixed update must not partially apply the allowed fields.
    const mixedDenied = await callTool(teacher, 'assignment_update', {
      classroom: DEV_REF,
      assignment_id: tierAssignmentId,
      grades_released: false,
      weight: 60,
    });
    expectForbidden(mixedDenied, 'mixed update as teacher', 'INSUFFICIENT_ROLE');
    const afterDenied = await prisma.assignment.findUniqueOrThrow({
      where: { id: tierAssignmentId },
    });
    expect(afterDenied.weight).toBe(10);
    expect(afterDenied.grades_released).toBe(true);

    // ALLOW: OWNER updates weight.
    const ownerUpdate = await callTool(owner, 'assignment_update', {
      classroom: DEV_REF,
      assignment_id: tierAssignmentId,
      weight: 60,
    });
    expect(ownerUpdate.isError).toBe(false);
    expect(
      (await prisma.assignment.findUniqueOrThrow({ where: { id: tierAssignmentId } })).weight
    ).toBe(60);

    // ALLOW: OWNER sets grader_deadline + release_at. Far-future dates: a past
    // release_at on this unpublished REPO assignment would make it eligible for
    // the nightly release cron until the clear below.
    const graderDeadline = '2099-08-22T23:59:00-04:00';
    const releaseAt = '2099-08-01T09:00:00-04:00';
    const ownerDates = await callTool(owner, 'assignment_update', {
      classroom: DEV_REF,
      assignment_id: tierAssignmentId,
      grader_deadline: graderDeadline,
      release_at: releaseAt,
    });
    expect(ownerDates.isError).toBe(false);
    const expectOwnerDates = async () => {
      const row = await prisma.assignment.findUniqueOrThrow({ where: { id: tierAssignmentId } });
      expect(row.grader_deadline?.toISOString()).toBe(new Date(graderDeadline).toISOString());
      expect(row.release_at?.toISOString()).toBe(new Date(releaseAt).toISOString());
    };
    await expectOwnerDates();

    // DENY (in-handler per-field gate): grader_deadline and release_at are
    // OWNER-only (the web edit form posts to the requireClassroomAdmin route),
    // whether setting or clearing them. Runs while the OWNER's values are in
    // place, so a clear that slipped through would show in the DB check.
    for (const [field, value] of [
      ['grader_deadline', '2099-09-22T23:59:00-04:00'],
      ['release_at', '2099-09-01T09:00:00-04:00'],
      ['grader_deadline', null],
      ['release_at', null],
    ] as const) {
      const dateDenied = await callTool(teacher, 'assignment_update', {
        classroom: DEV_REF,
        assignment_id: tierAssignmentId,
        [field]: value,
      });
      expectForbidden(dateDenied, `${field}=${value} as teacher`, 'INSUFFICIENT_ROLE');
      expect(String(dateDenied.payload.message)).toMatch(new RegExp(field));
    }
    await expectOwnerDates();

    // ALLOW: OWNER clears both with null.
    const ownerCleared = await callTool(owner, 'assignment_update', {
      classroom: DEV_REF,
      assignment_id: tierAssignmentId,
      grader_deadline: null,
      release_at: null,
    });
    expect(ownerCleared.isError).toBe(false);
    const afterCleared = await prisma.assignment.findUniqueOrThrow({
      where: { id: tierAssignmentId },
    });
    expect(afterCleared.grader_deadline).toBeNull();
    expect(afterCleared.release_at).toBeNull();
  });
});

// ─── Regrades (student self-create; teaching-team resolve) ───────────────────
//
// dd9ae64 rewired BOTH success paths through Trigger.dev tasks
// (request_regrade / update_regrade_request) with a 60s run-completion poll.
// Without a live Trigger.dev worker the runs never complete AND every attempt
// queues a task that may execute later (side effects beyond the DB), so the
// success paths only run when MCP_IT_TRIGGER_TASKS=true. All authorization
// boundaries below fire BEFORE tasks.trigger and stay covered unconditionally.

const TRIGGER_TASKS_ENABLED = process.env.MCP_IT_TRIGGER_TASKS === 'true';

describe('regrade tools', () => {
  it('denial boundaries: role gate, IDOR self-scoping, team-owned rejection, resolve tier', async () => {
    // DENY (role gate): staff cannot file student regrades.
    expectForbidden(
      await callTool(ta, 'regrade_create', {
        classroom: DEV_REF,
        git_repo_assignment_id: fx.student1Gra.id,
        comment: 'as staff',
      }),
      'regrade_create as assistant',
      'INSUFFICIENT_ROLE'
    );

    // DENY (self-scoping IDOR): another student's submission → uniform not_found.
    expectScopedNotFound(
      await callTool(student2, 'regrade_create', {
        classroom: DEV_REF,
        git_repo_assignment_id: fx.student1Gra.id,
        comment: 'not mine',
      }),
      'regrade_create for another student'
    );

    // DENY: team-owned submissions are rejected (mirrors the web action).
    expectScopedNotFound(
      await callTool(student1, 'regrade_create', {
        classroom: DEV_REF,
        git_repo_assignment_id: fx.teamGra.id,
        comment: 'team repo',
      }),
      'regrade_create on a team submission'
    );

    // No regrade rows may have been created by the denials.
    expect(
      await prisma.regradeRequest.count({
        where: { created_at: { gte: suiteStart }, classroom_id: fx.dev.id },
      })
    ).toBe(0);

    // DENY (adjacent boundary): a STUDENT cannot resolve. The pending request
    // is created directly in the DB — the tool's create path is task-bound.
    const pending = await prisma.regradeRequest.create({
      data: {
        classroom_id: fx.dev.id,
        git_repo_assignment_id: fx.student1Gra.id,
        student_id: student1Mint.user_id,
        student_comment: 'MCP-S4 pending regrade fixture',
        previous_grade: ['🟢'],
      },
    });
    cleanup.add('pending regrade fixture', () =>
      prisma.regradeRequest.deleteMany({ where: { id: pending.id } })
    );
    expectForbidden(
      await callTool(student1, 'regrade_resolve', {
        classroom: DEV_REF,
        regrade_request_id: pending.id,
        resolution: 'APPROVED',
      }),
      'regrade_resolve as student',
      'INSUFFICIENT_ROLE'
    );
    expect(
      (await prisma.regradeRequest.findUniqueOrThrow({ where: { id: pending.id } })).status
    ).toBe('IN_REVIEW');

    // Close the fixture out immediately (an open IN_REVIEW request changes
    // grade_add semantics on that submission — never leave one behind).
    await prisma.regradeRequest.delete({ where: { id: pending.id } });
  });

  // Success paths require a live Trigger.dev worker since dd9ae64 — opt in
  // with MCP_IT_TRIGGER_TASKS=true. Kept as the executable spec of the
  // task-orchestrated flow for environments that run `npm run trigger:dev`.
  it.runIf(TRIGGER_TASKS_ENABLED)(
    'student self-create + teaching-team resolve (Trigger.dev-backed)',
    async () => {
      const created = await callTool(student1, 'regrade_create', {
        classroom: DEV_REF,
        git_repo_assignment_id: fx.student1Gra.id,
        comment: 'MCP-S4 regrade request',
      });
      expect(created.isError).toBe(false);
      const request = created.payload.regrade_request as {
        id: string;
        status: string;
        previous_grade: string[];
      };
      cleanup.add('regrade request', () =>
        prisma.regradeRequest.deleteMany({ where: { id: request.id } })
      );
      expect(request.status).toBe('IN_REVIEW');
      expect(request.previous_grade).toContain('🟢'); // seeded grade on that GRA
      await expectAuditRow({
        userId: student1Mint.user_id,
        classroomId: fx.dev.id,
        role: 'STUDENT',
        resourceType: 'REGRADE_REQUEST',
        action: 'CREATE',
        resourceId: request.id,
        tool: 'regrade_create',
        since: suiteStart,
      });

      // ALLOW: teaching team resolves (close it out so the grade fixture on
      // student1Gra is never subject to the open-regrade replace path).
      const resolved = await callTool(ta, 'regrade_resolve', {
        classroom: DEV_REF,
        regrade_request_id: request.id,
        resolution: 'DENIED',
      });
      expect(resolved.isError).toBe(false);
      expect(
        (await prisma.regradeRequest.findUniqueOrThrow({ where: { id: request.id } })).status
      ).toBe('DENIED');
      await expectAuditRow({
        userId: taMint.user_id,
        classroomId: fx.dev.id,
        role: 'ASSISTANT',
        resourceType: 'REGRADE_REQUEST',
        action: 'UPDATE',
        resourceId: request.id,
        tool: 'regrade_resolve',
        since: suiteStart,
      });
    },
    150_000
  );
});

// ─── Modules (OWNER-only CRUD) ───────────────────────────────────────────────

describe('module tools', () => {
  it('TEACHER denied; OWNER create → update → item_add → publish', async () => {
    expectForbidden(
      await callTool(teacher, 'module_create', {
        classroom: DEV_REF,
        title: S4_TITLES.module,
      }),
      'module_create as teacher',
      'INSUFFICIENT_ROLE'
    );

    const created = await callTool(owner, 'module_create', {
      classroom: DEV_REF,
      title: S4_TITLES.module,
      description: 'S4 matrix module',
    });
    expect(created.isError).toBe(false);
    const moduleId = (created.payload.module as { id: string }).id;
    cleanup.add('S4 module (items cascade)', () =>
      prisma.module.deleteMany({ where: { id: moduleId } })
    );
    await expectAuditRow({
      userId: ownerMint.user_id,
      classroomId: fx.dev.id,
      role: 'OWNER',
      resourceType: 'MODULES',
      action: 'CREATE',
      resourceId: moduleId,
      tool: 'module_create',
      since: suiteStart,
    });

    const renamed = await callTool(owner, 'module_update', {
      classroom: DEV_REF,
      module_id: moduleId,
      title: S4_TITLES.moduleRenamed,
    });
    expect(renamed.isError).toBe(false);
    await expectAuditRow({
      userId: ownerMint.user_id,
      classroomId: fx.dev.id,
      role: 'OWNER',
      resourceType: 'MODULES',
      action: 'UPDATE',
      resourceId: moduleId,
      tool: 'module_update',
      since: suiteStart,
    });

    const item = await callTool(owner, 'module_item_add', {
      classroom: DEV_REF,
      module_id: moduleId,
      item_type: 'PAGE',
      target_id: itemPageId,
    });
    expect(item.isError).toBe(false);
    await expectAuditRow({
      userId: ownerMint.user_id,
      classroomId: fx.dev.id,
      role: 'OWNER',
      resourceType: 'MODULE_ITEM',
      action: 'CREATE',
      tool: 'module_item_add',
      since: suiteStart,
    });

    // module_publish audits (MODULES, id, UPDATE), the same shape as
    // module_update above: its own row all the same.
    const publishedAt = new Date();
    const published = await callTool(owner, 'module_publish', {
      classroom: DEV_REF,
      module_id: moduleId,
      published: true,
    });
    expect(published.isError).toBe(false);
    expect((published.payload.module as { is_published: boolean }).is_published).toBe(true);
    await expectAuditRow({
      userId: ownerMint.user_id,
      classroomId: fx.dev.id,
      role: 'OWNER',
      resourceType: 'MODULES',
      action: 'UPDATE',
      resourceId: moduleId,
      tool: 'module_publish',
      since: publishedAt,
    });
  }, 60_000);
});

// ─── Calendar (teaching team; assistants own-events-only) ────────────────────

describe('calendar tools', () => {
  it('assistant own-events rule + student denied', async () => {
    expectForbidden(
      await callTool(student1, 'calendar_event_create', {
        classroom: DEV_REF,
        title: 'nope',
        event_type: 'LECTURE',
        start_time: '2026-07-21T10:00:00-04:00',
        end_time: '2026-07-21T11:00:00-04:00',
      }),
      'calendar_event_create as student',
      'INSUFFICIENT_ROLE'
    );

    const taEvent = await callTool(ta, 'calendar_event_create', {
      classroom: DEV_REF,
      title: S4_TITLES.taEvent,
      event_type: 'OFFICE_HOURS',
      start_time: '2026-07-21T10:00:00-04:00',
      end_time: '2026-07-21T11:00:00-04:00',
    });
    expect(taEvent.isError).toBe(false);
    const taEventId = (taEvent.payload.event as { id: string }).id;
    cleanup.add('TA calendar event (fallback)', () =>
      prisma.calendarEvent.deleteMany({ where: { id: taEventId } })
    );
    await expectAuditRow({
      userId: taMint.user_id,
      classroomId: fx.dev.id,
      role: 'ASSISTANT',
      resourceType: 'CALENDAR',
      action: 'CREATE',
      resourceId: taEventId,
      tool: 'calendar_event_create',
      since: suiteStart,
    });

    const ownerEvent = await callTool(owner, 'calendar_event_create', {
      classroom: DEV_REF,
      title: S4_TITLES.ownerEvent,
      event_type: 'LECTURE',
      start_time: '2026-07-22T10:00:00-04:00',
      end_time: '2026-07-22T11:00:00-04:00',
    });
    expect(ownerEvent.isError).toBe(false);
    const ownerEventId = (ownerEvent.payload.event as { id: string }).id;
    cleanup.add('owner calendar event (fallback)', () =>
      prisma.calendarEvent.deleteMany({ where: { id: ownerEventId } })
    );

    // DENY: an ASSISTANT may not touch someone else's event.
    expectForbidden(
      await callTool(ta, 'calendar_event_update', {
        classroom: DEV_REF,
        event_id: ownerEventId,
        title: 'HIJACKED',
      }),
      'assistant updating another creator’s event',
      'INSUFFICIENT_ROLE'
    );
    expectForbidden(
      await callTool(ta, 'calendar_event_delete', {
        classroom: DEV_REF,
        event_id: ownerEventId,
      }),
      'assistant deleting another creator’s event',
      'INSUFFICIENT_ROLE'
    );
    expect(
      (await prisma.calendarEvent.findUniqueOrThrow({ where: { id: ownerEventId } })).title
    ).toBe(S4_TITLES.ownerEvent);

    // ALLOW: the assistant edits their OWN event.
    const ownUpdate = await callTool(ta, 'calendar_event_update', {
      classroom: DEV_REF,
      event_id: taEventId,
      location: 'Sudikoff 115',
    });
    expect(ownUpdate.isError).toBe(false);
    await expectAuditRow({
      userId: taMint.user_id,
      classroomId: fx.dev.id,
      role: 'ASSISTANT',
      resourceType: 'CALENDAR',
      action: 'UPDATE',
      resourceId: taEventId,
      tool: 'calendar_event_update',
      since: suiteStart,
    });

    // ALLOW: TEACHER may edit anyone's event (OWNER/TEACHER escape hatch).
    const teacherUpdate = await callTool(teacher, 'calendar_event_update', {
      classroom: DEV_REF,
      event_id: taEventId,
      description: 'teacher was here',
    });
    expect(teacherUpdate.isError).toBe(false);

    // calendar_event_links_set follows the same tiers: students refused, an
    // assistant only on their own event, OWNER/TEACHER on any.
    expectForbidden(
      await callTool(student1, 'calendar_event_links_set', {
        classroom: DEV_REF,
        event_id: taEventId,
        page_ids: [tierPageId],
      }),
      'calendar_event_links_set as student',
      'INSUFFICIENT_ROLE'
    );
    expectForbidden(
      await callTool(ta, 'calendar_event_links_set', {
        classroom: DEV_REF,
        event_id: ownerEventId,
        page_ids: [tierPageId],
      }),
      'assistant linking content to another creator’s event',
      'INSUFFICIENT_ROLE'
    );
    expect(await prisma.calendarEventPageLink.count({ where: { event_id: ownerEventId } })).toBe(0);

    const ownLinks = await callTool(ta, 'calendar_event_links_set', {
      classroom: DEV_REF,
      event_id: taEventId,
      page_ids: [tierPageId],
      featured: { kind: 'page', id: tierPageId },
    });
    expect(ownLinks.isError).toBe(false);
    expect(ownLinks.payload.featured).toEqual({ kind: 'page', id: tierPageId });
    // A single event's links live in the undated bucket.
    const linkRows = await prisma.calendarEventPageLink.findMany({
      where: { event_id: taEventId },
    });
    expect(linkRows).toHaveLength(1);
    expect(linkRows[0]).toMatchObject({
      page_id: tierPageId,
      occurrence_date: null,
      featured: true,
    });
    await expectAuditRow({
      userId: taMint.user_id,
      classroomId: fx.dev.id,
      role: 'ASSISTANT',
      resourceType: 'CALENDAR',
      action: 'UPDATE',
      resourceId: taEventId,
      tool: 'calendar_event_links_set',
      since: suiteStart,
    });

    // TEACHER may change anyone's links: clearing the pages takes the star too.
    const teacherLinks = await callTool(teacher, 'calendar_event_links_set', {
      classroom: DEV_REF,
      event_id: taEventId,
      page_ids: [],
    });
    expect(teacherLinks.isError).toBe(false);
    expect(teacherLinks.payload.featured).toBeNull();
    expect(await prisma.calendarEventPageLink.count({ where: { event_id: taEventId } })).toBe(0);

    // ALLOW: OWNER deletes both events (also the cleanup path).
    for (const eventId of [taEventId, ownerEventId]) {
      const deleted = await callTool(owner, 'calendar_event_delete', {
        classroom: DEV_REF,
        event_id: eventId,
      });
      expect(deleted.isError).toBe(false);
    }
    await expectAuditRow({
      userId: ownerMint.user_id,
      classroomId: fx.dev.id,
      role: 'OWNER',
      resourceType: 'CALENDAR',
      action: 'DELETE',
      resourceId: ownerEventId,
      tool: 'calendar_event_delete',
      since: suiteStart,
    });
    expect(
      await prisma.calendarEvent.count({ where: { id: { in: [taEventId, ownerEventId] } } })
    ).toBe(0);
  });
});

// ─── Pages (OWNER+TEACHER; ASSISTANT excluded) ───────────────────────────────

describe('page tools', () => {
  // Live editing is on by default, and page_delete then closes the live doc
  // on a collab server this suite does not run: off for these tests only.
  let collabWas = true;
  beforeAll(async () => {
    ({ collab_enabled: collabWas } = await prisma.classroom.findUniqueOrThrow({
      where: { id: fx.dev.id },
      select: { collab_enabled: true },
    }));
    await prisma.classroom.update({ where: { id: fx.dev.id }, data: { collab_enabled: false } });
  });
  afterAll(async () => {
    await prisma.classroom.update({
      where: { id: fx.dev.id },
      data: { collab_enabled: collabWas },
    });
  });

  it('ASSISTANT denied; TEACHER updates and deletes', async () => {
    expectForbidden(
      await callTool(ta, 'page_update', {
        classroom: DEV_REF,
        page_id: tierPageId,
        title: 'nope',
      }),
      'page_update as assistant',
      'INSUFFICIENT_ROLE'
    );

    const renamed = await callTool(teacher, 'page_update', {
      classroom: DEV_REF,
      page_id: tierPageId,
      title: S4_TITLES.pageRenamed,
      width: 3,
    });
    expect(renamed.isError).toBe(false);
    const afterRename = await prisma.page.findUniqueOrThrow({ where: { id: tierPageId } });
    expect(afterRename.title).toBe(S4_TITLES.pageRenamed);
    expect(afterRename.width).toBe(3);
    await expectAuditRow({
      userId: teacherMint.user_id,
      classroomId: fx.dev.id,
      role: 'TEACHER',
      resourceType: 'PAGES',
      action: 'UPDATE',
      resourceId: tierPageId,
      tool: 'page_update',
      since: suiteStart,
    });

    // Assets + cover sit on the same OWNER+TEACHER tier as the rest of page
    // editing. Only the denials are asserted here: the happy paths commit to a
    // real content repo, which this synthetic page does not have.
    expectForbidden(
      await callTool(ta, 'page_asset_upload', {
        classroom: DEV_REF,
        page_id: tierPageId,
        filename: 'nope.png',
        // A real 1x1 PNG — the gate must refuse before the bytes matter.
        content_base64:
          'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
      }),
      'page_asset_upload as assistant',
      'INSUFFICIENT_ROLE'
    );

    expectForbidden(
      await callTool(ta, 'page_cover_set', {
        classroom: DEV_REF,
        page_id: tierPageId,
        url: 'pages/tier/assets/nope.png',
      }),
      'page_cover_set as assistant',
      'INSUFFICIENT_ROLE'
    );

    expectForbidden(
      await callTool(ta, 'page_delete', { classroom: DEV_REF, page_id: tierPageId }),
      'page_delete as assistant',
      'INSUFFICIENT_ROLE'
    );

    // Orchestrated delete (the GitHub folder removal 404s on this synthetic
    // page and is tolerated by the service).
    const deleted = await callTool(teacher, 'page_delete', {
      classroom: DEV_REF,
      page_id: tierPageId,
    });
    expect(deleted.isError).toBe(false);
    expect(await prisma.page.count({ where: { id: tierPageId } })).toBe(0);
    await expectAuditRow({
      userId: teacherMint.user_id,
      classroomId: fx.dev.id,
      role: 'TEACHER',
      resourceType: 'PAGES',
      action: 'DELETE',
      resourceId: tierPageId,
      tool: 'page_delete',
      since: suiteStart,
    });
  }, 60_000);
});

// ─── Not-a-member branch (distinct from insufficient role) ───────────────────

describe('not-a-member denial', () => {
  it('a foreign classroom OWNER gets NOT_A_MEMBER on dev-classroom surfaces', async () => {
    expectForbidden(
      await callTool(otherOwner, 'grade_add', {
        classroom: DEV_REF,
        git_repo_assignment_id: fx.teamGra.id,
        emoji: '🟢',
      }),
      'grade_add as non-member',
      'NOT_A_MEMBER'
    );

    const roster = await readResource(otherOwner, `classmoji://${DEV_REF}/roster`);
    expect(roster.payload).toBeUndefined();
    expect(roster.error?.code).toBe(RESOURCE_FORBIDDEN);

    // …while their own identity resource still works.
    const me = await readResource(otherOwner, 'classmoji://me');
    expect(me.error).toBeUndefined();
    const memberships = me.payload!.memberships as Array<{ classroom: string }>;
    expect(memberships.some(m => m.classroom.endsWith('/classmoji-other-class'))).toBe(true);
    expect(memberships.some(m => m.classroom.endsWith('/classmoji-dev-winter-2025'))).toBe(false);
  });
});

// ─── Resource role matrix ────────────────────────────────────────────────────

describe('resource tiers', () => {
  it('roster: TA sees identity-only fields, OWNER sees contact + grade fields, STUDENT denied', async () => {
    const taRoster = await readResource(ta, `classmoji://${DEV_REF}/roster`);
    expect(taRoster.error).toBeUndefined();
    const taStudents = taRoster.payload!.students as Array<Record<string, unknown>>;
    expect(taStudents.length).toBeGreaterThanOrEqual(3);
    for (const s of taStudents) {
      expect(s).toHaveProperty('login');
      expect(s).toHaveProperty('is_grader');
      expect(s).not.toHaveProperty('email');
      expect(s).not.toHaveProperty('school_id');
      expect(s).not.toHaveProperty('letter_grade');
      expect(s).not.toHaveProperty('comment');
    }

    // prof-classmoji holds OWNER+ASSISTANT+STUDENT — this also pins U6: multi-role
    // callers must DETERMINISTICALLY resolve to their highest matching role
    // (OWNER), never an arbitrary ASSISTANT membership that would drop the
    // OWNER-only fields below.
    const ownerRoster = await readResource(owner, `classmoji://${DEV_REF}/roster`);
    expect(ownerRoster.error).toBeUndefined();
    const ownerStudents = ownerRoster.payload!.students as Array<Record<string, unknown>>;
    expect(ownerStudents[0]).toHaveProperty('email');
    expect(ownerStudents[0]).toHaveProperty('school_id');
    expect(ownerStudents[0]).toHaveProperty('letter_grade');
    expect(ownerStudents[0]).toHaveProperty('comment');

    const denied = await readResource(student1, `classmoji://${DEV_REF}/roster`);
    expect(denied.error?.code).toBe(RESOURCE_FORBIDDEN);
  });

  it('grading-queue + submission: teaching team only', async () => {
    const queue = await readResource(ta, `classmoji://${DEV_REF}/grading-queue`);
    expect(queue.error).toBeUndefined();
    expect(Array.isArray(queue.payload!.all)).toBe(true);
    expect(Array.isArray(queue.payload!.emoji_scale)).toBe(true);
    const all = queue.payload!.all as Array<{ id: string }>;
    expect(all.some(s => s.id === fx.teamGra.id)).toBe(true);

    const denied = await readResource(student1, `classmoji://${DEV_REF}/grading-queue`);
    expect(denied.error?.code).toBe(RESOURCE_FORBIDDEN);

    const submission = await readResource(
      ta,
      `classmoji://${DEV_REF}/submissions/${fx.teamGra.id}`
    );
    expect(submission.error).toBeUndefined();
    expect(submission.payload!.id).toBe(fx.teamGra.id);

    const submissionDenied = await readResource(
      student1,
      `classmoji://${DEV_REF}/submissions/${fx.teamGra.id}`
    );
    expect(submissionDenied.error?.code).toBe(RESOURCE_FORBIDDEN);
  });

  it('leaderboard: OWNER only (TEACHER is the adjacent deny)', async () => {
    const denied = await readResource(teacher, `classmoji://${DEV_REF}/leaderboard`);
    expect(denied.error?.code).toBe(RESOURCE_FORBIDDEN);

    const allowed = await readResource(owner, `classmoji://${DEV_REF}/leaderboard`);
    expect(allowed.error).toBeUndefined();
    const rows = allowed.payload!.leaderboard as Array<{ login?: string }>;
    expect(rows.length).toBeGreaterThan(0);
  });

  it('regrade queues: staff queue and the student view both carry grader_comment (the staff reply)', async () => {
    const queue = await readResource(ta, `classmoji://${DEV_REF}/regrade-requests`);
    expect(queue.error).toBeUndefined();
    const staffRows = queue.payload!.requests as Array<Record<string, unknown>>;
    expect(staffRows.length).toBeGreaterThan(0);
    expect(staffRows[0]).toHaveProperty('grader_comment');

    const queueDenied = await readResource(student1, `classmoji://${DEV_REF}/regrade-requests`);
    expect(queueDenied.error?.code).toBe(RESOURCE_FORBIDDEN);

    const mine = await readResource(student1, `classmoji://${DEV_REF}/regrade-requests/mine`);
    expect(mine.error).toBeUndefined();
    const myRows = mine.payload!.requests as Array<Record<string, unknown>>;
    expect(myRows.length).toBeGreaterThan(0); // seeded APPROVED request
    for (const row of myRows) {
      // The staff reply is the student's to read (null until one is written).
      expect(row).toHaveProperty('grader_comment');
      expect(row).toHaveProperty('student_comment');
    }

    const mineDenied = await readResource(ta, `classmoji://${DEV_REF}/regrade-requests/mine`);
    expect(mineDenied.error?.code).toBe(RESOURCE_FORBIDDEN);
  });

  it('grades-mine + tokens: student self only', async () => {
    const grades = await readResource(student1, `classmoji://${DEV_REF}/grades-mine`);
    expect(grades.error).toBeUndefined();
    expect(typeof grades.payload!.count).toBe('number');

    const gradesDenied = await readResource(ta, `classmoji://${DEV_REF}/grades-mine`);
    expect(gradesDenied.error?.code).toBe(RESOURCE_FORBIDDEN);

    const tokens = await readResource(student1, `classmoji://${DEV_REF}/tokens`);
    expect(tokens.error).toBeUndefined();
    expect(typeof tokens.payload!.balance).toBe('number');
    expect(Array.isArray(tokens.payload!.transactions)).toBe(true);

    const tokensDenied = await readResource(ta, `classmoji://${DEV_REF}/tokens`);
    expect(tokensDenied.error?.code).toBe(RESOURCE_FORBIDDEN);
  });

  it('repos: staff shape vs student shape', async () => {
    const staff = await readResource(ta, `classmoji://${DEV_REF}/repos`);
    expect(staff.error).toBeUndefined();
    const staffRepos = staff.payload!.repositories as Array<Record<string, unknown>>;
    expect(staffRepos.length).toBeGreaterThan(0);
    // Staff rows carry publish state + grader-facing fields.
    expect(staffRepos[0]).toHaveProperty('is_published');
    const staffAssignments = staffRepos.flatMap(
      r => r.assignments as Array<Record<string, unknown>>
    );
    expect(staffAssignments[0]).toHaveProperty('grader_deadline');
    expect(staffAssignments[0]).not.toHaveProperty('my_submission');

    const studentView = await readResource(student1, `classmoji://${DEV_REF}/repos`);
    expect(studentView.error).toBeUndefined();
    const studentRepos = studentView.payload!.repositories as Array<Record<string, unknown>>;
    expect(studentRepos.length).toBeGreaterThan(0);
    for (const repo of studentRepos) {
      expect(repo).not.toHaveProperty('is_published'); // published-only listing
      for (const a of repo.assignments as Array<Record<string, unknown>>) {
        expect(a).toHaveProperty('my_submission');
        expect(a).not.toHaveProperty('grader_deadline');
      }
    }

    const denied = await readResource(otherOwner, `classmoji://${DEV_REF}/repos`);
    expect(denied.error?.code).toBe(RESOURCE_FORBIDDEN);
  });

  it('pages: OWNER/TEACHER full listing, ASSISTANT/STUDENT published listing', async () => {
    const teacherPages = await readResource(teacher, `classmoji://${DEV_REF}/pages`);
    expect(teacherPages.error).toBeUndefined();
    const fullRows = teacherPages.payload!.pages as Array<Record<string, unknown>>;
    expect(fullRows.length).toBeGreaterThan(0);
    expect(fullRows[0]).toHaveProperty('is_draft');

    for (const token of [ta, student1]) {
      const published = await readResource(token, `classmoji://${DEV_REF}/pages`);
      expect(published.error).toBeUndefined();
      for (const row of published.payload!.pages as Array<Record<string, unknown>>) {
        expect(row).not.toHaveProperty('is_draft');
        expect(row).not.toHaveProperty('is_public');
      }
    }
  });

  it('calendar: any member; non-members refused', async () => {
    const cal = await readResource(student1, `classmoji://${DEV_REF}/calendar`);
    expect(cal.error).toBeUndefined();
    expect(cal.payload).toHaveProperty('range');
    expect(Array.isArray(cal.payload!.events)).toBe(true);

    const range = await readResource(
      student1,
      `classmoji://${DEV_REF}/calendar/2026-01-01/2026-12-31`
    );
    expect(range.error).toBeUndefined();

    const denied = await readResource(otherOwner, `classmoji://${DEV_REF}/calendar`);
    expect(denied.error?.code).toBe(RESOURCE_FORBIDDEN);
  });

  it('classroom-info: member allow with sanitized settings', async () => {
    const info = await readResource(student1, `classmoji://${DEV_REF}`);
    expect(info.error).toBeUndefined();
    expect(info.payload!.id).toBe(fx.dev.id);
    expect(info.payload!.viewer_role).toBe('STUDENT');
    const text = JSON.stringify(info.payload);
    expect(text).not.toMatch(/anthropic_api_key|openai_api_key|access_token/);
  });

  it('quizzes: TEACHER gets the staff view, same as an ASSISTANT', async () => {
    const result = await readResource(teacher, `classmoji://${DEV_REF}/quizzes`);

    // Assert SUCCESS, not merely "not INSUFFICIENT_ROLE". The weaker form
    // passes on ANY other failure — including the service throwing, which is
    // exactly how a 500 hid behind this test while the feature was dead.
    //
    // Success is the correct expectation, not a guess: this suite's beforeAll
    // makes the classroom Pro (the owner's PRO subscription), and an ASSISTANT
    // reads this same resource without error. TEACHER carries the same quiz
    // rights, so anything other than success here is a regression.
    expect(result.error).toBeUndefined();
    expect(Array.isArray(result.payload!.quizzes)).toBe(true);

    // And it is the STAFF projection, not the student one — the staff-only
    // fields must be present in the row shape (the prompts are in quiz_get).
    const rows = result.payload!.quizzes as Array<Record<string, unknown>>;
    for (const row of rows) {
      expect(row).toHaveProperty('has_system_prompt');
      expect(row).toHaveProperty('excluded_paths');
      expect(row).not.toHaveProperty('system_prompt');
    }
  });
});

// ─── extension_purchase on a quiz (STUDENT only, self) ──────────────────────

describe('extension_purchase with assignment_id (quiz)', () => {
  const QUIZ_TITLE = 'MCP-S4 Extension Quiz';

  it('STUDENT only: teaching team refused at the role gate; a student buys hours on the quiz', async () => {
    // Fixture: a published QUIZ assignment with a deadline and a price, in a
    // module of the dev classroom (Pro, quizzes on). Created directly, so no
    // notification goes out.
    await prisma.quiz.deleteMany({ where: { classroom_id: fx.dev.id, name: QUIZ_TITLE } });
    const quiz = await prisma.quiz.create({
      data: {
        classroom_id: fx.dev.id,
        name: QUIZ_TITLE,
        rubric_prompt: 'MCP-S4 rubric',
        status: 'PUBLISHED',
      },
    });
    cleanup.add('extension quiz', () => prisma.quiz.deleteMany({ where: { id: quiz.id } }));
    const assignment = await prisma.assignment.create({
      data: {
        module_id: fx.releasedAssignment.module_id,
        type: 'QUIZ',
        quiz_id: quiz.id,
        title: QUIZ_TITLE,
        weight: 0,
        is_published: true,
        student_deadline: new Date(Date.now() + 7 * 24 * 3_600_000),
        tokens_per_hour: 1,
      },
    });
    cleanup.add('extension quiz assignment', () =>
      prisma.assignment.deleteMany({ where: { id: assignment.id } })
    );
    // Registered last, so it runs first: the ledger rows go before the
    // assignment (SetNull would otherwise keep them, orphaned).
    cleanup.add('extension quiz ledger rows', () =>
      prisma.tokenTransaction.deleteMany({
        where: {
          OR: [{ assignment_id: assignment.id }, { description: 'MCP-S4 quiz extension grant' }],
        },
      })
    );

    const args = { classroom: DEV_REF, assignment_id: assignment.id, hours: 2 };
    // prof-classmoji also holds STUDENT, so the role denials use single-role users.
    expectForbidden(
      await callTool(teacher, 'extension_purchase', args),
      'extension_purchase as teacher',
      'INSUFFICIENT_ROLE'
    );
    expectForbidden(
      await callTool(ta, 'extension_purchase', args),
      'extension_purchase as assistant',
      'INSUFFICIENT_ROLE'
    );

    // Give the student something to spend (deleted again in cleanup, which
    // restores the previous head of their ledger).
    const studentId = fx.users['fake-student-2'].id;
    const head = await prisma.tokenTransaction.findFirst({
      where: { classroom_id: fx.dev.id, student_id: studentId },
      orderBy: { created_at: 'desc' },
    });
    const balanceBefore = head?.balance_after ?? 0;
    await prisma.tokenTransaction.create({
      data: {
        classroom_id: fx.dev.id,
        student_id: studentId,
        amount: 5,
        type: 'GAIN',
        balance_after: balanceBefore + 5,
        description: 'MCP-S4 quiz extension grant',
        created_at: new Date(Math.max(Date.now(), (head?.created_at.getTime() ?? 0) + 1)),
      },
    });

    // The service shows quizzes only where the quiz runtime is configured in
    // the server's own env (startServer sets a placeholder TRIGGER_SECRET_KEY),
    // and the suite made the classroom Pro.
    const bought = await callTool(student2, 'extension_purchase', args);
    expect(bought.isError, JSON.stringify(bought.payload)).toBe(false);
    expect(bought.payload.assignment_id).toBe(assignment.id);
    const txn = bought.payload.transaction as {
      id: string;
      amount: number;
      hours_purchased: number;
      balance_after: number;
    };
    expect(txn).toMatchObject({ amount: -2, hours_purchased: 2, balance_after: balanceBefore + 3 });

    const row = await prisma.tokenTransaction.findUniqueOrThrow({ where: { id: txn.id } });
    expect(row).toMatchObject({
      student_id: studentId,
      assignment_id: assignment.id,
      git_repo_assignment_id: null,
      type: 'PURCHASE',
    });
    await expectAuditRow({
      userId: student2Mint.user_id,
      classroomId: fx.dev.id,
      role: 'STUDENT',
      resourceType: 'TOKEN_PURCHASE',
      action: 'CREATE',
      resourceId: txn.id,
      tool: 'extension_purchase',
      since: suiteStart,
    });
    const audit = await prisma.auditLog.findFirstOrThrow({
      where: { resource_type: 'TOKEN_PURCHASE', resource_id: txn.id },
    });
    expect((audit.data as { assignment_id?: string }).assignment_id).toBe(assignment.id);
  });
});

// ─── S2 — revocation under load, extended to a WRITE tool ───────────────────

describe('S2 revocation on the write path', () => {
  it('a revoked token is rejected on the very next WRITE call', async () => {
    const minted = await mintToken({ login: 'fake-ta' });

    const created = await callTool(minted.access_token, 'calendar_event_create', {
      classroom: DEV_REF,
      title: S4_TITLES.revocationEvent,
      // Assistants may create office hours only (calendarPolicy).
      event_type: 'OFFICE_HOURS',
      start_time: '2026-07-23T10:00:00-04:00',
      end_time: '2026-07-23T11:00:00-04:00',
    });
    expect(created.isError).toBe(false);
    const eventId = (created.payload.event as { id: string }).id;
    cleanup.add('revocation-test calendar event', () =>
      prisma.calendarEvent.deleteMany({ where: { id: eventId } })
    );

    // Revoke mid-flight: the internal token's row goes, or the app the
    // access token was issued to is disconnected (helpers.revokeToken)…
    expect(await revokeToken(minted.access_token)).toBe(1);

    // …and the SAME token is rejected on the next write immediately.
    const res = await rpcRaw(minted.access_token, 'tools/call', {
      name: 'calendar_event_delete',
      arguments: { classroom: DEV_REF, event_id: eventId },
    });
    expect(res.status).toBe(401);
    // The write must NOT have happened — immediately and after a settle beat.
    expect(await prisma.calendarEvent.count({ where: { id: eventId } })).toBe(1);
    await new Promise(r => setTimeout(r, 750));
    expect(await prisma.calendarEvent.count({ where: { id: eventId } })).toBe(1);
  });
});
