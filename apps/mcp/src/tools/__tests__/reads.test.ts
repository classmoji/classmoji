/**
 * Unit tests for the mirrored read tools (tools/reads.ts).
 *
 * Three things are pinned here:
 *   1. NO-DRIFT (the central requirement): a pure mirror tool and its resource
 *      produce byte-identical payloads (get_leaderboard vs the leaderboard
 *      resource), and list_submissions' per-submission rows are IDENTICAL to the
 *      grading-queue resource's `all` rows (shared queueRow shaping).
 *   2. list_submissions filters (repository_id / assignment_id / grader_id /
 *      status) applied in-memory over the raw rows.
 *   3. list_teaching_team aggregation: staff only, one row per user with a
 *      `roles[]` array; STUDENT rows excluded.
 *
 * `@classmoji/services` is mocked (factory idiom) so the real handler logic runs
 * against hand-built rows. Role-gating itself is enforced by the registry (not
 * the handlers) and is covered by the integration matrix, not here.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ToolError } from '../../mcp/errors.ts';
import { jsonText } from '../../mcp/jsonText.ts';
import type { ToolContext } from '../../mcp/registry.ts';

const mocks = vi.hoisted(() => ({
  findByClassroomId: vi.fn(), // gitRepoAssignment.findByClassroomId
  findEmojiByClassroomId: vi.fn(), // emojiMapping.findByClassroomId
  findAssignedByGrader: vi.fn(), // gitRepoAssignmentGrader.findAssignedByGrader
  gradingReport: vi.fn(), // gitRepoAssignmentGrader.gradingReport
  findBySlug: vi.fn(), // classroom.findBySlug
  calculateClassLeaderboard: vi.fn(), // helper.calculateClassLeaderboard
  listStaffInvites: vi.fn(), // staffInvite.listInvites
  membershipsByClassroom: vi.fn(), // classroomMembership.findByClassroomId
  tagsWithCounts: vi.fn(), // organizationTag.findByClassroomIdWithCounts
  getRecentlyViewedByUser: vi.fn(),
  auditRecord: vi.fn(async (..._a: unknown[]) => ({ written: true })), // resourceView.getRecentlyViewedByUser
  getRecentlyEditedByUser: vi.fn(), // resourceView.getRecentlyEditedByUser
}));

// `@classmoji/auth/server` imports these services from their own subpaths:
// each is the same member of the ClassmojiService fake below. Audit,
// subscription and Gitlab instance stay real: services this test runs import
// those files themselves, as they did before.
const { fromServicesFake } = await vi.hoisted(
  () => import('../../__tests__/support/servicesFake.ts')
);
vi.mock('@classmoji/services/auth-email', () => fromServicesFake('authEmail'));
vi.mock('@classmoji/services/classroom', () => fromServicesFake('classroom'));
vi.mock('@classmoji/services/classroom-membership', () => fromServicesFake('classroomMembership'));
vi.mock('@classmoji/services/github-user-token', () => fromServicesFake('githubUserToken'));
vi.mock('@classmoji/services', () => ({
  ClassmojiService: {
    gitRepoAssignment: { findByClassroomId: (...a: unknown[]) => mocks.findByClassroomId(...a) },
    emojiMapping: { findByClassroomId: (...a: unknown[]) => mocks.findEmojiByClassroomId(...a) },
    gitRepoAssignmentGrader: {
      findAssignedByGrader: (...a: unknown[]) => mocks.findAssignedByGrader(...a),
      gradingReport: (...a: unknown[]) => mocks.gradingReport(...a),
    },
    classroom: { findBySlug: (...a: unknown[]) => mocks.findBySlug(...a) },
    helper: {
      calculateClassLeaderboard: (...a: unknown[]) => mocks.calculateClassLeaderboard(...a),
    },
    classroomMembership: {
      findByClassroomId: (...a: unknown[]) => mocks.membershipsByClassroom(...a),
    },
    staffInvite: { listInvites: (...a: unknown[]) => mocks.listStaffInvites(...a) },
    organizationTag: {
      findByClassroomIdWithCounts: (...a: unknown[]) => mocks.tagsWithCounts(...a),
    },
    regradeRequest: { findLatestByGitRepoAssignmentIds: async () => new Map() },
    audit: { record: (...a: unknown[]) => mocks.auditRecord(...a) },
    resourceView: {
      // The real rule: each flag is on unless its column says false.
      resourceViewFlags: (settings?: Record<string, unknown> | null) => ({
        recentViewers: settings?.recent_viewers_enabled ?? true,
        recentlyViewed: settings?.recently_viewed_enabled ?? true,
      }),
      getRecentlyViewedByUser: (...a: unknown[]) => mocks.getRecentlyViewedByUser(...a),
      getRecentlyEditedByUser: (...a: unknown[]) => mocks.getRecentlyEditedByUser(...a),
    },
  },
}));

const {
  listSubmissionsTool,
  getLeaderboardTool,
  listTeachingTeamTool,
  gradingReportTool,
  listTeamsTool,
  listTagsTool,
  myRecentlyViewedTool,
  myRecentlyEditedTool,
} = await import('../reads.ts');
const { gradingQueueResource, leaderboardResource } = await import('../../resources/grading.ts');
const { teamsResource } = await import('../../resources/roster.ts');

const CLASSROOM = 'test-org/winter-2025';

/** ctx as the registry hands it to a role-gated handler. */
function staffCtx(role: 'OWNER' | 'ASSISTANT' = 'ASSISTANT'): ToolContext {
  return {
    viewer: { userId: 'staff-1', clientId: 'c', scopes: new Set(['read']) },
    classroom: {
      classroomId: 'class-1',
      role,
      status: 'ACTIVE',
      membership: { id: 'm-1', role },
      classroom: { slug: 'winter-2025', git_organization: { login: 'test-org' }, settings: {} },
    },
  } as unknown as ToolContext;
}

function parse(result: { content: Array<{ text: string }> }) {
  return JSON.parse(result.content[0].text);
}

/** ctx for any of the four classroom roles, e.g. a student's own session. */
function memberCtx(role: 'OWNER' | 'TEACHER' | 'ASSISTANT' | 'STUDENT'): ToolContext {
  return {
    viewer: { userId: 'user-1', clientId: 'c', scopes: new Set(['read']) },
    classroom: {
      classroomId: 'class-1',
      role,
      status: 'ACTIVE',
      membership: { id: 'm-1', role },
      classroom: { slug: 'winter-2025', git_organization: { login: 'test-org' }, settings: {} },
    },
  } as unknown as ToolContext;
}

/** Two submissions with distinct repository/assignment/grader/status. */
function seededSubmissions() {
  return [
    {
      id: 'gra-open',
      status: 'OPEN',
      assignment: { id: 'a-1', title: 'HW1', grades_released: false },
      git_repo: {
        id: 'r-1',
        repository_id: 'repo-1',
        repository: { id: 'repo-1', title: 'Lab 1' },
        student: { id: 'stu-1', login: 'stu1', name: 'Student One', image: null },
        team: null,
      },
      grades: [{ id: 'grade-1', emoji: '🟢' }],
      graders: [{ grader: { id: 'grader-x', name: 'Grader X' } }],
    },
    {
      id: 'gra-closed',
      status: 'CLOSED',
      assignment: { id: 'a-2', title: 'HW2', grades_released: true },
      git_repo: {
        id: 'r-2',
        repository_id: 'repo-2',
        repository: { id: 'repo-2', title: 'Lab 2' },
        student: null,
        team: { id: 'team-1', name: 'Team Alpha' },
      },
      grades: [],
      graders: [{ grader: { id: 'grader-y', name: 'Grader Y' } }],
    },
  ];
}

const EMOJI_SCALE = [{ emoji: '🟢', grade: 100, extra_tokens: 0, description: 'Great' }];

beforeEach(() => {
  for (const m of Object.values(mocks)) m.mockReset();
  mocks.findByClassroomId.mockResolvedValue(seededSubmissions());
  mocks.listStaffInvites.mockResolvedValue([]);
  mocks.findEmojiByClassroomId.mockResolvedValue(EMOJI_SCALE);
  mocks.findAssignedByGrader.mockResolvedValue([]);
});

describe('list_submissions', () => {
  it('returns every submission with the emoji scale and no filters', async () => {
    const payload = parse(await listSubmissionsTool.handler({ classroom: CLASSROOM }, staffCtx()));
    expect(payload.count).toBe(2);
    expect(payload.total_matched).toBe(2);
    expect(payload.truncated).toBe(false);
    expect(payload.emoji_scale).toEqual(EMOJI_SCALE);
    expect(payload.submissions.map((s: { id: string }) => s.id)).toEqual([
      'gra-open',
      'gra-closed',
    ]);
    // The returned id is the GitRepoAssignment id (what grade_add consumes).
    expect(payload.submissions[0].id).toBe('gra-open');
  });

  it('filters by repository_id, assignment_id, grader_id and status', async () => {
    const byRepo = parse(
      await listSubmissionsTool.handler(
        { classroom: CLASSROOM, repository_id: 'repo-2' },
        staffCtx()
      )
    );
    expect(byRepo.submissions.map((s: { id: string }) => s.id)).toEqual(['gra-closed']);

    const byAssignment = parse(
      await listSubmissionsTool.handler({ classroom: CLASSROOM, assignment_id: 'a-1' }, staffCtx())
    );
    expect(byAssignment.submissions.map((s: { id: string }) => s.id)).toEqual(['gra-open']);

    const byGrader = parse(
      await listSubmissionsTool.handler({ classroom: CLASSROOM, grader_id: 'grader-y' }, staffCtx())
    );
    expect(byGrader.submissions.map((s: { id: string }) => s.id)).toEqual(['gra-closed']);

    const byStatus = parse(
      await listSubmissionsTool.handler({ classroom: CLASSROOM, status: 'OPEN' }, staffCtx())
    );
    expect(byStatus.submissions.map((s: { id: string }) => s.id)).toEqual(['gra-open']);
  });

  it('honors limit and reports truncation', async () => {
    const payload = parse(
      await listSubmissionsTool.handler({ classroom: CLASSROOM, limit: 1 }, staffCtx())
    );
    expect(payload.count).toBe(1);
    expect(payload.total_matched).toBe(2);
    expect(payload.truncated).toBe(true);
  });

  it('reports extension hours and lateness measured from the extended deadline', async () => {
    const deadline = new Date('2026-03-01T00:00:00Z');
    const at = (hours: number) => new Date(deadline.getTime() + hours * 3_600_000);
    const sub = (id: string, closedAt: Date | null, hours: number[], isLateOverride = false) => ({
      id,
      status: closedAt ? 'CLOSED' : 'OPEN',
      closed_at: closedAt,
      is_late_override: isLateOverride,
      assignment: { id: 'a-1', title: 'HW1', student_deadline: deadline },
      git_repo: { id: `r-${id}`, repository: null, student: null, team: null },
      token_transactions: hours.map(h => ({ hours_purchased: h })),
      grades: [],
      graders: [],
    });
    mocks.findByClassroomId.mockResolvedValue([
      sub('covered', at(3), [3]),
      sub('late', at(5), [2, 2]),
      sub('refunded', at(3), [3, -3]),
      sub('waived', at(5), [], true),
      sub('missing', null, [1]),
    ]);

    const payload = parse(await listSubmissionsTool.handler({ classroom: CLASSROOM }, staffCtx()));
    const rows = Object.fromEntries(
      (payload.submissions as Array<{ id: string; extension_hours: number; is_late: boolean }>).map(
        r => [r.id, { extension_hours: r.extension_hours, is_late: r.is_late }]
      )
    );
    expect(rows).toEqual({
      covered: { extension_hours: 3, is_late: false },
      late: { extension_hours: 4, is_late: true },
      refunded: { extension_hours: 0, is_late: true },
      waived: { extension_hours: 0, is_late: false },
      missing: { extension_hours: 1, is_late: true },
    });
    // The transactions themselves stay out of the payload.
    expect(payload.submissions[0]).not.toHaveProperty('token_transactions');
  });

  it('NO-DRIFT: per-submission rows are identical to the grading-queue resource', async () => {
    const tool = parse(await listSubmissionsTool.handler({ classroom: CLASSROOM }, staffCtx()));
    const resource = (await gradingQueueResource.handler(
      { org: 'test-org', slug: 'winter-2025' },
      staffCtx(),
      new URL('classmoji://x')
    )) as { all: unknown[]; emoji_scale: unknown };
    // Same queueRow shaping + same emoji-scale shaping, by construction.
    expect(tool.submissions).toEqual(resource.all);
    expect(tool.emoji_scale).toEqual(resource.emoji_scale);
  });
});

describe('get_leaderboard', () => {
  beforeEach(() => {
    mocks.findBySlug.mockResolvedValue({ id: 'class-1' });
    mocks.calculateClassLeaderboard.mockResolvedValue([
      { id: 'stu-1', name: 'Student One', login: 'stu1', grade: 88, avatar_url: null },
    ]);
  });

  it('NO-DRIFT: the tool payload is byte-identical to the leaderboard resource', async () => {
    const resourcePayload = await leaderboardResource.handler(
      { org: 'test-org', slug: 'winter-2025' },
      staffCtx('OWNER'),
      new URL('classmoji://x')
    );
    const toolResult = await getLeaderboardTool.handler(
      { classroom: CLASSROOM },
      staffCtx('OWNER')
    );
    expect(toolResult.content[0].text).toBe(jsonText(resourcePayload));
    expect(parse(toolResult).count).toBe(1);
  });

  it('hands the service the bare slug only: quiz visibility and quiz grades are resolved inside it', async () => {
    // The service resolves the classroom's quiz visibility and loads its quiz
    // grade items itself, so both MCP surfaces and the owner dashboard count
    // quizzes identically without passing anything extra.
    await leaderboardResource.handler(
      { org: 'test-org', slug: 'winter-2025' },
      staffCtx('OWNER'),
      new URL('classmoji://x')
    );
    await getLeaderboardTool.handler({ classroom: CLASSROOM }, staffCtx('OWNER'));

    expect(mocks.calculateClassLeaderboard.mock.calls).toEqual([['winter-2025'], ['winter-2025']]);
  });

  it('preserves the twin-classroom guard (bare slug resolves elsewhere → refuse)', async () => {
    mocks.findBySlug.mockResolvedValue({ id: 'a-different-classroom' });
    // The handler throws; the registry (not the handler) maps it to isError, so
    // here we assert the thrown ToolError directly (mirrors content.test.ts).
    const err = await getLeaderboardTool
      .handler({ classroom: CLASSROOM }, staffCtx('OWNER'))
      .catch(e => e);
    expect(err).toBeInstanceOf(ToolError);
    expect((err as ToolError).kind).toBe('internal');
    // Guard fires BEFORE any leaderboard computation.
    expect(mocks.calculateClassLeaderboard).not.toHaveBeenCalled();
  });
});

describe('list_teaching_team', () => {
  it('returns staff only, one row per user with an aggregated roles[] array', async () => {
    mocks.membershipsByClassroom.mockResolvedValue([
      { role: 'OWNER', user: { id: 'u1', login: 'prof', name: 'Prof' } },
      { role: 'ASSISTANT', user: { id: 'u1', login: 'prof', name: 'Prof' } }, // same user, 2nd role
      { role: 'TEACHER', user: { id: 'u2', login: 'tt', name: 'Teach' } },
      { role: 'STUDENT', user: { id: 'u3', login: 'stu', name: 'Student' } }, // excluded
    ]);

    const payload = parse(await listTeachingTeamTool.handler({ classroom: CLASSROOM }, staffCtx()));
    expect(payload.count).toBe(2);

    const byId = Object.fromEntries(
      (payload.members as Array<{ id: string; roles: string[] }>).map(m => [m.id, m])
    );
    expect(byId.u1.roles).toEqual(['OWNER', 'ASSISTANT']);
    expect(byId.u2.roles).toEqual(['TEACHER']);
    expect(byId.u3).toBeUndefined(); // students are not teaching team
    // Only id/login/name/roles/grader_eligible — no PII (email/school_id) or avatar.
    expect(Object.keys(byId.u1).sort()).toEqual([
      'grader_eligible',
      'id',
      'login',
      'name',
      'roles',
    ]);
  });

  it('lists open invitations apart from the staff, with the address for an owner only', async () => {
    mocks.membershipsByClassroom.mockResolvedValue([]);
    mocks.listStaffInvites.mockResolvedValue([
      {
        id: 'inv-1',
        role: 'TEACHER',
        name: null,
        email: 'alan@invited.test',
        state: 'expired',
        sentAt: new Date('2026-12-22T00:00:00Z'),
      },
    ]);
    const open = {
      role: 'TEACHER',
      name: null,
      state: 'expired',
      sent_at: '2026-12-22T00:00:00.000Z',
    };
    const asRole = (role: string) => {
      const ctx = staffCtx();
      return { ...ctx, classroom: { ...ctx.classroom!, role } } as typeof ctx;
    };
    const read = async (role: string) =>
      parse(await listTeachingTeamTool.handler({ classroom: CLASSROOM }, asRole(role)));

    expect(await read('OWNER')).toEqual({
      count: 0,
      members: [],
      invitations: [{ ...open, email: 'alan@invited.test' }],
    });
    for (const role of ['TEACHER', 'ASSISTANT']) {
      expect((await read(role)).invitations).toEqual([open]);
    }
  });

  it('marks grader_eligible exactly as grader_assign decides it', async () => {
    const user = (id: string, login: string | null = id) => ({ id, login, name: id });
    mocks.membershipsByClassroom.mockResolvedValue([
      // An OWNER can be picked by hand whatever their flag (#1060).
      { role: 'OWNER', is_grader: false, user: user('owner') },
      { role: 'OWNER', is_grader: false, user: user('owner-ta') },
      { role: 'ASSISTANT', is_grader: true, user: user('owner-ta') },
      { role: 'ASSISTANT', is_grader: true, user: user('ta') },
      { role: 'ASSISTANT', is_grader: false, user: user('ta-plain') },
      { role: 'TEACHER', is_grader: true, user: user('teacher') },
      { role: 'TEACHER', is_grader: false, user: user('teacher-plain') },
      { role: 'ASSISTANT', is_grader: true, user: user('ta-nologin', null) },
      { role: 'OWNER', is_grader: false, user: user('owner-nologin', null) },
    ]);

    const payload = parse(await listTeachingTeamTool.handler({ classroom: CLASSROOM }, staffCtx()));
    const eligible = Object.fromEntries(
      (payload.members as Array<{ id: string; grader_eligible: boolean }>).map(m => [
        m.id,
        m.grader_eligible,
      ])
    );
    expect(eligible).toEqual({
      owner: true,
      'owner-ta': true,
      ta: true,
      'ta-plain': false,
      teacher: true,
      'teacher-plain': false,
      'ta-nologin': false,
      'owner-nologin': false,
    });
  });

  it('says who can be a grader, under the 1,500-byte client cut', () => {
    const d = listTeachingTeamTool.description;
    expect(d).toMatch(/grader_eligible/);
    expect(d).toMatch(/ASSISTANT or TEACHER/);
    expect(d).toMatch(/an OWNER/);
    expect(d).toMatch(/never drawn by grader_assign_bulk RANDOM/);
    expect(Buffer.byteLength(d, 'utf8')).toBeLessThan(1500);
  });
});

// ─── Mirror-tool description drift ───────────────────────────────────────────

/**
 * `mirrorResourceTool` copies a resource's roles and handler but keeps its OWN
 * description, so a policy change made on the resource does not propagate here.
 * On MCP the description IS the contract — a client picks and interprets the
 * tool from it — so a stale one is a real defect, not a comment nit.
 *
 * These assertions are deliberately about MEANING rather than exact wording, so
 * the description can be reworded without churn but cannot go back to promising
 * a capability the handler does not provide.
 */
describe('list_teams — the description matches the handler policy', () => {
  it('does not claim students can browse teams they are not in', () => {
    const description = listTeamsTool.description.toLowerCase();

    // The withdrawn promise: browsing by team visibility.
    expect(description).not.toContain('visible teams');
    expect(description).not.toContain('is_visible');
  });

  it('states the tier the handler actually implements', () => {
    const description = listTeamsTool.description.toLowerCase();

    expect(description).toContain('students');
    expect(description).toContain('belong to');
  });

  it('mirrors the resource it wraps: same roles, same handler', () => {
    // The description is the one thing NOT copied, which is why it needs a guard.
    expect(listTeamsTool.roles).toEqual(teamsResource.roles);
    expect(listTeamsTool.scope).toBe(teamsResource.scope);
    expect(listTeamsTool.description).not.toBe(teamsResource.description);
  });
});

describe('list_tags', () => {
  it('returns every tag with its id, name and counts, scoped to the ctx classroom', async () => {
    mocks.tagsWithCounts.mockResolvedValue([
      { id: 'tag-1', name: 'workshop-pairs', _count: { teams: 13, repositories: 1 } },
      { id: 'tag-2', name: 'unused', _count: { teams: 0, repositories: 0 } },
    ]);

    const payload = parse(await listTagsTool.handler({ classroom: CLASSROOM }, staffCtx()));

    expect(mocks.tagsWithCounts).toHaveBeenCalledWith('class-1');
    expect(payload).toEqual({
      count: 2,
      tags: [
        { id: 'tag-1', name: 'workshop-pairs', team_count: 13, repository_count: 1 },
        { id: 'tag-2', name: 'unused', team_count: 0, repository_count: 0 },
      ],
    });
  });

  it('is a teaching-team read — students have no tool that takes a tag id', () => {
    expect(listTagsTool.roles).toEqual(['OWNER', 'TEACHER', 'ASSISTANT']);
    expect(listTagsTool.roles).not.toContain('STUDENT');
    expect(listTagsTool.scope).toBe('read');
  });

  it('keeps its description under the 1,500-byte client cut', () => {
    expect(new TextEncoder().encode(listTagsTool.description).length).toBeLessThan(1500);
  });
});

describe('grading_report', () => {
  const GRADER_ID = '33333333-3333-4333-8333-333333333333';
  const ASSIGNMENT_ID = '44444444-4444-4444-8444-444444444444';

  function reportRows() {
    return [
      {
        grader: { id: 'g-1', login: 'ta-ann', name: 'Ann' },
        assignment: { id: 'a-1', title: 'HW1', repository_title: 'Lab 1' },
        assigned_count: 5,
        graded_count: 3,
        grade_distribution: { '🟢': 2, '🟡': 1 },
        last_graded_at: new Date('2026-08-20T15:04:05.000Z'),
      },
      {
        grader: { id: 'g-1', login: 'ta-ann', name: 'Ann' },
        assignment: { id: 'a-2', title: 'HW2', repository_title: 'Lab 2' },
        assigned_count: 0, // graded without ever being formally assigned
        graded_count: 1,
        grade_distribution: { '🟢': 1 },
        last_graded_at: null,
      },
      {
        grader: { id: 'g-2', login: 'ta-bob', name: 'Bob' },
        assignment: { id: 'a-1', title: 'HW1', repository_title: 'Lab 1' },
        assigned_count: 4,
        graded_count: 4,
        grade_distribution: { '🔴': 4 },
        last_graded_at: new Date('2026-08-21T09:00:00.000Z'),
      },
    ];
  }

  it('summarizes the rows and serializes last_graded_at to ISO', async () => {
    mocks.gradingReport.mockResolvedValue(reportRows());

    const payload = parse(
      await gradingReportTool.handler({ classroom: CLASSROOM }, staffCtx('OWNER'))
    );
    expect(payload.total_rows).toBe(3);
    expect(payload.graders).toBe(2); // DISTINCT graders, not row count

    expect(payload.rows[0]).toMatchObject({
      assigned_count: 5,
      graded_count: 3,
      grade_distribution: { '🟢': 2, '🟡': 1 },
      last_graded_at: '2026-08-20T15:04:05.000Z',
    });
    // A grader who graded without being assigned is kept, with assigned_count 0.
    expect(payload.rows[1]).toMatchObject({ assigned_count: 0, graded_count: 1 });
    expect(payload.rows[1].last_graded_at).toBeNull();

    // classroomId comes from ctx; absent filters are passed as explicit nulls.
    expect(mocks.gradingReport).toHaveBeenCalledWith({
      classroomId: 'class-1',
      assignmentId: null,
      graderId: null,
    });
  });

  it('passes the assignment_id / grader_id filters straight through', async () => {
    mocks.gradingReport.mockResolvedValue([]);

    await gradingReportTool.handler(
      { classroom: CLASSROOM, assignment_id: ASSIGNMENT_ID, grader_id: GRADER_ID },
      staffCtx('OWNER')
    );

    expect(mocks.gradingReport).toHaveBeenCalledWith({
      classroomId: 'class-1',
      assignmentId: ASSIGNMENT_ID,
      graderId: GRADER_ID,
    });
  });

  it('returns an empty report (not an error) when nothing matches the filters', async () => {
    mocks.gradingReport.mockResolvedValue([]);

    const payload = parse(
      await gradingReportTool.handler(
        { classroom: CLASSROOM, grader_id: GRADER_ID },
        staffCtx('OWNER')
      )
    );
    expect(payload).toEqual({ total_rows: 0, graders: 0, rows: [] });
  });

  it('is gated to OWNER/TEACHER — assistants must not read peers grading stats', () => {
    expect(gradingReportTool.roles).toEqual(['OWNER', 'TEACHER']);
    expect(gradingReportTool.scope).toBe('read');
  });
});

describe('my_recently_viewed', () => {
  function seededItems() {
    return [
      {
        kind: 'page' as const,
        id: 'page-1',
        title: 'Syllabus',
        href: '/student/winter-2025/pages/syllabus',
        external: false,
        viewedAt: '2026-12-01T00:00:00.000Z',
        assignmentType: null,
      },
      {
        kind: 'assignment' as const,
        id: 'a-1',
        title: 'HW1',
        href: '/student/winter-2025/assignments/a-1',
        external: false,
        viewedAt: '2026-11-30T00:00:00.000Z',
        assignmentType: 'REPO' as const,
      },
    ];
  }

  beforeEach(() => {
    mocks.getRecentlyViewedByUser.mockReset();
    mocks.getRecentlyViewedByUser.mockResolvedValue(seededItems());
  });

  it('answers an empty list, reading nothing, where the owner turned Recently Viewed off', async () => {
    const ctx = memberCtx('STUDENT');
    (ctx.classroom as unknown as { classroom: { settings: unknown } }).classroom.settings = {
      recently_viewed_enabled: false,
    };
    const result = parse(
      (await myRecentlyViewedTool.handler({ classroom: CLASSROOM }, ctx)) as never
    );
    expect(result).toEqual({ count: 0, items: [], recently_viewed_enabled: false });
    expect(mocks.getRecentlyViewedByUser).not.toHaveBeenCalled();
  });

  it('writes a VIEW row under View as, and none for the caller’s own read', async () => {
    mocks.auditRecord.mockClear();
    await myRecentlyViewedTool.handler({ classroom: CLASSROOM }, memberCtx('STUDENT'));
    expect(mocks.auditRecord).not.toHaveBeenCalled();

    const ctx = memberCtx('STUDENT');
    (ctx.viewer as unknown as { impersonatedBy: string }).impersonatedBy = 'admin-1';
    await myRecentlyViewedTool.handler({ classroom: CLASSROOM }, ctx);
    expect(mocks.auditRecord).toHaveBeenCalledTimes(1);
    expect(mocks.auditRecord).toHaveBeenCalledWith(
      expect.objectContaining({
        user_id: 'user-1',
        classroom_id: 'class-1',
        resource_type: 'DASHBOARD',
        action: 'VIEW',
        data: expect.objectContaining({ tool: 'my_recently_viewed', count: 2 }),
      })
    );
  });

  it('derives rolePrefix and includeDrafts from ctx, and defaults the limit', async () => {
    await myRecentlyViewedTool.handler({ classroom: CLASSROOM }, memberCtx('STUDENT'));

    expect(mocks.getRecentlyViewedByUser).toHaveBeenCalledWith({
      userId: 'user-1',
      classroomId: 'class-1',
      rolePrefix: 'student',
      classSlug: 'winter-2025',
      pagesUrl: expect.any(String),
      slidesUrl: expect.any(String),
      includeDrafts: false,
      limit: 6,
    });
  });

  it.each([
    ['OWNER', 'admin'],
    ['TEACHER', 'teacher'],
    ['ASSISTANT', 'assistant'],
    ['STUDENT', 'student'],
  ] as const)(
    'maps %s to rolePrefix %s, with drafts included for staff only',
    async (role, prefix) => {
      await myRecentlyViewedTool.handler({ classroom: CLASSROOM }, memberCtx(role));

      expect(mocks.getRecentlyViewedByUser).toHaveBeenCalledWith(
        expect.objectContaining({ rolePrefix: prefix, includeDrafts: role !== 'STUDENT' })
      );
    }
  );

  it('passes an explicit limit through, capped by the schema at 20', async () => {
    await myRecentlyViewedTool.handler({ classroom: CLASSROOM, limit: 3 }, memberCtx('STUDENT'));

    expect(mocks.getRecentlyViewedByUser).toHaveBeenCalledWith(
      expect.objectContaining({ limit: 3 })
    );
  });

  it('passes on a row with no link, and why', async () => {
    mocks.getRecentlyViewedByUser.mockResolvedValue([
      {
        kind: 'assignment',
        id: 'a-1',
        title: 'HW1',
        href: null,
        external: false,
        viewedAt: new Date('2026-11-30T00:00:00.000Z'),
        assignmentType: 'REPO',
        needsGitAccount: true,
      },
    ]);
    const payload = parse(
      await myRecentlyViewedTool.handler({ classroom: CLASSROOM }, memberCtx('STUDENT'))
    ) as { items: unknown[] };
    expect(payload.items[0]).toMatchObject({ href: null, needs_git_account: true });
  });

  it('shapes each row from the service item, dropping no field and adding none', async () => {
    const payload = parse(
      await myRecentlyViewedTool.handler({ classroom: CLASSROOM }, memberCtx('STUDENT'))
    );

    expect(payload).toEqual({
      count: 2,
      items: [
        {
          kind: 'page',
          id: 'page-1',
          title: 'Syllabus',
          href: '/student/winter-2025/pages/syllabus',
          external: false,
          viewed_at: '2026-12-01T00:00:00.000Z',
          assignment_type: null,
        },
        {
          kind: 'assignment',
          id: 'a-1',
          title: 'HW1',
          href: '/student/winter-2025/assignments/a-1',
          external: false,
          viewed_at: '2026-11-30T00:00:00.000Z',
          assignment_type: 'REPO',
        },
      ],
    });
  });

  it('returns an empty list (not an error) when the caller has no history', async () => {
    mocks.getRecentlyViewedByUser.mockResolvedValue([]);

    const payload = parse(
      await myRecentlyViewedTool.handler({ classroom: CLASSROOM }, memberCtx('STUDENT'))
    );
    expect(payload).toEqual({ count: 0, items: [] });
  });

  it("is open to every classroom role and is not audited — only ever the caller's own history", () => {
    expect(myRecentlyViewedTool.roles).toEqual(['OWNER', 'TEACHER', 'ASSISTANT', 'STUDENT']);
    expect(myRecentlyViewedTool.scope).toBe('read');
  });
});

describe('my_recently_edited', () => {
  function seededItems() {
    return [
      {
        kind: 'page' as const,
        id: 'page-1',
        title: 'Syllabus',
        href: '/admin/winter-2025/pages/syllabus',
        external: false,
        editedAt: '2026-12-01T00:00:00.000Z',
        assignmentType: null,
      },
      {
        kind: 'assignment' as const,
        id: 'a-1',
        title: 'HW1',
        href: '/admin/winter-2025/assignments/a-1',
        external: false,
        editedAt: '2026-11-30T00:00:00.000Z',
        assignmentType: 'REPO' as const,
      },
    ];
  }

  beforeEach(() => {
    mocks.getRecentlyEditedByUser.mockReset();
    mocks.getRecentlyEditedByUser.mockResolvedValue(seededItems());
  });

  it('answers an empty list, reading nothing, where the owner turned Recently Viewed off', async () => {
    const ctx = memberCtx('OWNER');
    (ctx.classroom as unknown as { classroom: { settings: unknown } }).classroom.settings = {
      recently_viewed_enabled: false,
    };
    const result = parse(
      (await myRecentlyEditedTool.handler({ classroom: CLASSROOM }, ctx)) as never
    );
    expect(result).toEqual({ count: 0, items: [], recently_viewed_enabled: false });
    expect(mocks.getRecentlyEditedByUser).not.toHaveBeenCalled();
  });

  it('derives rolePrefix from ctx, and defaults the limit — no includeDrafts argument at all', async () => {
    await myRecentlyEditedTool.handler({ classroom: CLASSROOM }, memberCtx('OWNER'));

    expect(mocks.getRecentlyEditedByUser).toHaveBeenCalledWith({
      userId: 'user-1',
      classroomId: 'class-1',
      rolePrefix: 'admin',
      classSlug: 'winter-2025',
      pagesUrl: expect.any(String),
      slidesUrl: expect.any(String),
      limit: 6,
    });
  });

  it('passes an explicit limit through, capped by the schema at 20', async () => {
    await myRecentlyEditedTool.handler({ classroom: CLASSROOM, limit: 3 }, memberCtx('OWNER'));

    expect(mocks.getRecentlyEditedByUser).toHaveBeenCalledWith(
      expect.objectContaining({ limit: 3 })
    );
  });

  it('shapes each row from the service item, dropping no field and adding none', async () => {
    const payload = parse(
      await myRecentlyEditedTool.handler({ classroom: CLASSROOM }, memberCtx('OWNER'))
    );

    expect(payload).toEqual({
      count: 2,
      items: [
        {
          kind: 'page',
          id: 'page-1',
          title: 'Syllabus',
          href: '/admin/winter-2025/pages/syllabus',
          external: false,
          edited_at: '2026-12-01T00:00:00.000Z',
          assignment_type: null,
        },
        {
          kind: 'assignment',
          id: 'a-1',
          title: 'HW1',
          href: '/admin/winter-2025/assignments/a-1',
          external: false,
          edited_at: '2026-11-30T00:00:00.000Z',
          assignment_type: 'REPO',
        },
      ],
    });
  });

  it('returns an empty list (not an error) when the caller has no edit history', async () => {
    mocks.getRecentlyEditedByUser.mockResolvedValue([]);

    const payload = parse(
      await myRecentlyEditedTool.handler({ classroom: CLASSROOM }, memberCtx('OWNER'))
    );
    expect(payload).toEqual({ count: 0, items: [] });
  });

  it('is owner only, matching the dashboard card, and is not audited', () => {
    expect(myRecentlyEditedTool.roles).toEqual(['OWNER']);
    expect(myRecentlyEditedTool.scope).toBe('read');
  });
});
