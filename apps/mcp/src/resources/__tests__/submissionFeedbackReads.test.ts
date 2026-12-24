/**
 * Submission feedback on the MCP reads.
 *
 *   - Staff: get_submission (and the `submission` resource it mirrors) carries
 *     feedback_place, feedback_url and the text with its author and time; the
 *     lists (list_submissions, the grading-queue resource) carry only
 *     `feedback_set`, from ONE batched read per list.
 *   - Students: list_repos' my_submission.feedback and my_grades' feedback,
 *     built only by `studentFeedbackView`; my_grades also lists a released
 *     submission that has feedback and no grade.
 *
 * `submissionFeedback` is the REAL service over the schema-validating Prisma
 * stub; its few queries are answered from an in-memory table that honours the
 * scoping they ask for (classroom, viewer, release, place, ownership), and the
 * tests also pin the scope each query was SENT with, which is what the MCP
 * owns: the classroom from the registry context and the viewer from the
 * token, never an argument.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ToolContext } from '../../mcp/registry.ts';

const mocks = vi.hoisted(() => ({
  findByClassroomId: vi.fn(),
  findAssignedByGrader: vi.fn(),
  findForUser: vi.fn(),
  findPublished: vi.fn(),
  reportError: vi.fn(),
}));

vi.mock('@classmoji/utils/error-report', () => ({
  reportError: (...a: unknown[]) => mocks.reportError(...a),
}));

vi.mock('@classmoji/database', async () =>
  (await import('../../__tests__/prismaSchemaStub.ts')).databaseModuleMock()
);
// `@classmoji/auth/server` imports these services from their own subpaths.
const { fromServicesFake } = await vi.hoisted(
  () => import('../../__tests__/support/servicesFake.ts')
);
vi.mock('@classmoji/services/auth-email', () => fromServicesFake('authEmail'));
vi.mock('@classmoji/services/classroom', () => fromServicesFake('classroom'));
vi.mock('@classmoji/services/classroom-membership', () => fromServicesFake('classroomMembership'));
vi.mock('@classmoji/services/github-user-token', () => fromServicesFake('githubUserToken'));
vi.mock('@classmoji/services', async () => ({
  AssignGradersError: class extends Error {},
  HelperService: {},
  ClassmojiService: {
    submissionFeedback:
      await import('../../../../../packages/services/src/classmoji/submissionFeedback.service.ts'),
    gitRepoAssignment: {
      findByClassroomId: (...a: unknown[]) => mocks.findByClassroomId(...a),
      findForUser: (...a: unknown[]) => mocks.findForUser(...a),
    },
    gitRepoAssignmentGrader: {
      findAssignedByGrader: (...a: unknown[]) => mocks.findAssignedByGrader(...a),
    },
    emojiMapping: { findByClassroomId: async () => [] },
    repository: { findPublished: (...a: unknown[]) => mocks.findPublished(...a) },
    entitlement: { quizzesVisibleOrThrow: async () => false },
    helper: { showsGradeSummary: () => false },
    regradeRequest: {
      findLatestByGitRepoAssignmentId: async () => null,
      findLatestByGitRepoAssignmentIds: async () => new Map(),
    },
  },
}));
vi.mock('@trigger.dev/sdk', () => ({ tasks: {}, runs: {} }));

const { getSubmissionTool, listSubmissionsTool, listReposTool, myGradesTool } =
  await import('../../tools/reads.ts');
const { gradingQueueResource, submissionResource } = await import('../grading.ts');
const { prismaCallsFor, resetPrismaStub, setPrismaRows } =
  await import('../../__tests__/prismaSchemaStub.ts');

// ─── The world ───────────────────────────────────────────────────────────────

const STUDENT_A = 'stu-a';
const STUDENT_B = 'stu-b';
/** On team-1 with STUDENT_B. */
const STUDENT_C = 'stu-c';
const STUDENT_Y = 'stu-y';
/** An assistant of X who is also enrolled in X. */
const TA_STUDENT = 'ta-stu';

type Place = 'IN_APP' | 'ISSUE' | 'PULL_REQUEST';

interface Sub {
  id: string;
  classroom_id: string;
  student_id: string | null;
  team_id: string | null;
  place: Place;
  released: boolean;
  graded: boolean;
  issue_number: number | null;
}

const SUBS: Sub[] = [
  // Unreleased, with a text and a grade.
  sub('sub-a', 'class-x', STUDENT_A, null, 'IN_APP', false, true),
  sub('sub-b', 'class-x', STUDENT_B, null, 'IN_APP', true, true),
  // Released, its feedback on the issue; a text left from before the place moved.
  { ...sub('sub-issue', 'class-x', STUDENT_A, null, 'ISSUE', true, false), issue_number: 7 },
  // Released, In Classmoji, no text and no grade.
  sub('sub-notext', 'class-x', STUDENT_A, null, 'IN_APP', true, false),
  sub('sub-ta-own', 'class-x', TA_STUDENT, null, 'IN_APP', false, false),
  sub('sub-ta-rel', 'class-x', TA_STUDENT, null, 'IN_APP', true, false),
  // A team submission, released, feedback and no grade.
  sub('sub-team', 'class-x', null, 'team-1', 'IN_APP', true, false),
  // Pull request place (not offered yet): nothing beyond the place.
  sub('sub-pr', 'class-x', STUDENT_B, null, 'PULL_REQUEST', true, false),
  sub('sub-y', 'class-y', STUDENT_Y, null, 'IN_APP', true, true),
];
const TEAM_MEMBERS = [
  { team_id: 'team-1', user_id: STUDENT_B },
  { team_id: 'team-1', user_id: STUDENT_C },
];
const UPDATED = new Date('2026-12-01T10:00:00Z');
const TEXTS: Record<string, { body: string; author: { id: string; name: string } | null }> = {
  'sub-a': { body: 'A text', author: { id: 'teacher-x', name: 'Grace' } },
  'sub-b': { body: 'B text', author: { id: 'teacher-x', name: 'Grace' } },
  'sub-issue': { body: 'stale text', author: { id: 'teacher-x', name: 'Grace' } },
  'sub-ta-own': { body: 'own text', author: { id: 'teacher-x', name: 'Grace' } },
  'sub-ta-rel': { body: 'own released', author: null },
  'sub-team': { body: 'team text', author: { id: 'ta-x', name: 'Alan' } },
  'sub-pr': { body: 'pr text', author: { id: 'teacher-x', name: 'Grace' } },
  'sub-y': { body: 'Y text', author: { id: 'teacher-y', name: 'Yan' } },
};
const ALL_TEXTS = Object.values(TEXTS).map(t => t.body);

function sub(
  id: string,
  classroomId: string,
  studentId: string | null,
  teamId: string | null,
  place: Place,
  released: boolean,
  graded: boolean
): Sub {
  return {
    id,
    classroom_id: classroomId,
    student_id: studentId,
    team_id: teamId,
    place,
    released,
    graded,
    issue_number: null,
  };
}

function bySubId(id: string): Sub {
  const found = SUBS.find(s => s.id === id);
  if (!found) throw new Error(`no fixture ${id}`);
  return found;
}

/** A submission row as the services' includes return it (`assignment: true`). */
function row(s: Sub) {
  return {
    id: s.id,
    status: 'CLOSED',
    closed_at: new Date('2026-11-20T12:00:00Z'),
    is_late_override: false,
    provider_issue_number: s.issue_number,
    token_transactions: [],
    assignment: {
      id: `asg-${s.id}`,
      title: `Lab ${s.id}`,
      submission_mode: s.place === 'ISSUE' ? 'ISSUE' : 'REPO',
      student_deadline: new Date('2026-11-21T04:59:00Z'),
      grades_released: s.released,
      feedback_place: s.place,
      weight: 10,
      is_extra_credit: false,
      module: { title: 'Week 1' },
    },
    git_repo: {
      id: `repo-${s.id}`,
      name: `hw-${s.id}`,
      repository_id: 'repo-1',
      repository: { id: 'repo-1', title: 'Labs' },
      student: s.student_id ? { id: s.student_id, name: s.student_id, accounts: [] } : null,
      team: s.team_id ? { id: s.team_id, name: 'Rockets', memberships: [] } : null,
    },
    grades: s.graded ? [{ id: `g-${s.id}`, emoji: 'rocket', grader: null }] : [],
    graders: [],
    analytics_snapshot: null,
    regrade_requests: [],
  };
}

type Where = Record<string, unknown>;
const inList = (value: unknown): string[] =>
  Array.isArray((value as { in?: unknown })?.in) ? (value as { in: string[] }).in : [];

const isMember = (userId: string, s: Sub) =>
  s.student_id === userId ||
  (!!s.team_id && TEAM_MEMBERS.some(m => m.team_id === s.team_id && m.user_id === userId));

beforeEach(() => {
  for (const m of Object.values(mocks)) m.mockReset();
  resetPrismaStub();
  mocks.findByClassroomId.mockImplementation(async (classroomId: string) =>
    SUBS.filter(s => s.classroom_id === classroomId).map(row)
  );
  mocks.findAssignedByGrader.mockResolvedValue([]);
  mocks.findForUser.mockImplementation(
    async (where: { git_repo: { classroom_id: string; OR: Array<Where> } }) => {
      const userId = String(where.git_repo.OR[0].student_id);
      return SUBS.filter(
        s => s.classroom_id === where.git_repo.classroom_id && isMember(userId, s)
      ).map(row);
    }
  );
  mocks.findPublished.mockResolvedValue([
    {
      id: 'repo-1',
      title: 'Labs',
      slug: 'labs',
      is_published: true,
      type: 'INDIVIDUAL',
      assignments: SUBS.filter(s => s.classroom_id === 'class-x').map(s => ({
        ...row(s).assignment,
        slug: null,
        is_published: true,
        tokens_per_hour: null,
        release_at: null,
      })),
    },
  ]);
  seedRows();
});

/** The in-memory answers to the queries the reads make (reset clears them). */
function seedRows() {
  setPrismaRows({
    // The submission resource's own read, scoped to the classroom in its query.
    gitRepoAssignment: {
      findFirst: (args: { where: { id: string; git_repo: { classroom_id: string } } }) => {
        const s = SUBS.find(
          r => r.id === args.where.id && r.classroom_id === args.where.git_repo.classroom_id
        );
        return s ? row(s) : null;
      },
      // The staff reads' scope (scopedSubmissions).
      findMany: (args: { where: { id: unknown; git_repo: { classroom_id: string } } }) =>
        SUBS.filter(
          s =>
            inList(args.where.id).includes(s.id) &&
            s.classroom_id === args.where.git_repo.classroom_id
        ).map(s => ({
          id: s.id,
          assignment: { grades_released: s.released, feedback_place: s.place },
          git_repo: { student_id: s.student_id, team_id: s.team_id },
        })),
    },
    teamMembership: {
      findMany: (args: { where: { user_id: string; team_id: unknown } }) =>
        TEAM_MEMBERS.filter(
          m => m.user_id === args.where.user_id && inList(args.where.team_id).includes(m.team_id)
        ),
    },
    submissionFeedback: {
      findMany: (args: {
        where: {
          git_repo_assignment_id: unknown;
          git_repo_assignment?: {
            assignment: { grades_released: boolean; feedback_place: string };
            git_repo: { OR: Array<Where> };
          };
        };
      }) => {
        const ids = inList(args.where.git_repo_assignment_id);
        const scope = args.where.git_repo_assignment;
        return SUBS.filter(s => ids.includes(s.id) && TEXTS[s.id])
          .filter(s => {
            if (!scope) return true;
            const userId = String(scope.git_repo.OR[0].student_id);
            return (
              s.released === scope.assignment.grades_released &&
              s.place === scope.assignment.feedback_place &&
              isMember(userId, s)
            );
          })
          .map(s => ({
            git_repo_assignment_id: s.id,
            body: TEXTS[s.id].body,
            created_at: UPDATED,
            updated_at: UPDATED,
            author: TEXTS[s.id].author,
          }));
      },
    },
    autogradingResult: { findFirst: () => null },
  });
}

function ctx(
  userId: string,
  role: 'OWNER' | 'TEACHER' | 'ASSISTANT' | 'STUDENT',
  classroomId = 'class-x'
) {
  return {
    viewer: { userId, clientId: 'c', scopes: new Set(['read']) },
    classroom: {
      classroomId,
      role,
      status: 'ACTIVE',
      membership: { id: `m-${userId}`, role },
      classroom: {
        slug: classroomId === 'class-x' ? 'w26' : 'y26',
        git_organization: { login: 'cs-org', provider: 'GITHUB' },
        settings: {},
      },
    },
  } as unknown as ToolContext;
}

const TEACHER = ctx('teacher-x', 'TEACHER');
const TA_ENROLLED = ctx(TA_STUDENT, 'ASSISTANT');
const parse = (result: { content: Array<{ text: string }> }) => JSON.parse(result.content[0].text);

async function getSubmission(c: ToolContext, id: string) {
  return parse(await getSubmissionTool.handler({ classroom: 'cs-org/w26', submission_id: id }, c));
}

/** Every text that is not `allowed` is absent from `payload`. */
function expectNoTextBut(payload: unknown, allowed: string[] = []) {
  const json = JSON.stringify(payload);
  for (const text of ALL_TEXTS) {
    if (!allowed.includes(text)) expect(json, text).not.toContain(text);
  }
}

// ─── Staff: one submission ───────────────────────────────────────────────────

describe('get_submission — feedback', () => {
  it('returns the text, its author and time on an In Classmoji place', async () => {
    const payload = await getSubmission(TEACHER, 'sub-b');
    expect(payload).toMatchObject({
      feedback_place: 'IN_APP',
      feedback_url: null,
      feedback_set: true,
      feedback: {
        text: 'B text',
        author: { id: 'teacher-x', name: 'Grace' },
        updated_at: UPDATED.toISOString(),
      },
    });
    // The staff read is scoped to the call's classroom, for the token's viewer.
    expect(prismaCallsFor('gitRepoAssignment', 'findMany')[0].args).toMatchObject({
      where: { id: { in: ['sub-b'] }, git_repo: { classroom_id: 'class-x' } },
    });
  });

  it('returns the issue link and never a text left from an earlier place', async () => {
    const payload = await getSubmission(TEACHER, 'sub-issue');
    expect(payload).toMatchObject({
      feedback_place: 'ISSUE',
      feedback_url: 'https://github.com/cs-org/hw-sub-issue/issues/7',
      feedback_set: false,
      feedback: null,
    });
    // Not even read.
    expect(prismaCallsFor('submissionFeedback')).toHaveLength(0);
    expectNoTextBut(payload);
  });

  it('a pull request place carries the place only', async () => {
    const payload = await getSubmission(TEACHER, 'sub-pr');
    expect(payload).toMatchObject({
      feedback_place: 'PULL_REQUEST',
      feedback_url: null,
      feedback_set: false,
      feedback: null,
    });
    expect(prismaCallsFor('submissionFeedback')).toHaveLength(0);
    expectNoTextBut(payload);
  });

  it("withholds a staff member's own submission until its grades are released", async () => {
    const own = await getSubmission(TA_ENROLLED, 'sub-ta-own');
    expect(own).toMatchObject({ feedback_place: 'IN_APP', feedback_set: false, feedback: null });
    expectNoTextBut(own);
    // The text was not even read for it.
    expect(prismaCallsFor('submissionFeedback', 'findMany')).toHaveLength(0);

    const released = await getSubmission(TA_ENROLLED, 'sub-ta-rel');
    expect(released).toMatchObject({
      feedback_set: true,
      feedback: { text: 'own released', author: null },
    });
    // Another staff member reads the unreleased one.
    expect((await getSubmission(TEACHER, 'sub-ta-own')).feedback).toMatchObject({
      text: 'own text',
    });
  });

  it("classroom X vs Y: another classroom's submission is not found, and nothing is read", async () => {
    await expect(getSubmission(TEACHER, 'sub-y')).rejects.toMatchObject({ kind: 'not_found' });
    expect(prismaCallsFor('submissionFeedback')).toHaveLength(0);
    expect(prismaCallsFor('gitRepoAssignment', 'findMany')).toHaveLength(0);
  });

  it('the resource and its mirror tool carry the same feedback', async () => {
    const tool = await getSubmission(TEACHER, 'sub-b');
    const resource = await submissionResource.handler(
      { org: 'cs-org', slug: 'w26', submissionId: 'sub-b' },
      TEACHER,
      new URL('classmoji://cs-org/w26/submissions/sub-b')
    );
    expect(JSON.parse(JSON.stringify(resource))).toEqual(tool);
  });
});

// ─── Staff: lists ────────────────────────────────────────────────────────────

describe('list_submissions and the grading queue — feedback_set', () => {
  it('marks the rows with a readable In Classmoji text, from one batched read, never a text', async () => {
    const payload = parse(await listSubmissionsTool.handler({ classroom: 'cs-org/w26' }, TEACHER));
    const set = Object.fromEntries(
      (payload.submissions as Array<{ id: string; feedback_set: boolean }>).map(s => [
        s.id,
        s.feedback_set,
      ])
    );
    expect(set).toEqual({
      'sub-a': true,
      'sub-b': true,
      'sub-issue': false, // a stale text under another place counts for nothing
      'sub-notext': false,
      'sub-ta-own': true, // another staff member's own: readable by this viewer
      'sub-ta-rel': true,
      'sub-team': true,
      'sub-pr': false,
    });
    expectNoTextBut(payload);

    // One scope read and one feedback read for the whole list, asking only
    // for the In Classmoji rows, in the call's classroom.
    const scope = prismaCallsFor('gitRepoAssignment', 'findMany');
    expect(scope).toHaveLength(1);
    expect(scope[0].args).toMatchObject({ where: { git_repo: { classroom_id: 'class-x' } } });
    expect((scope[0].args as { where: { id: { in: string[] } } }).where.id.in.sort()).toEqual([
      'sub-a',
      'sub-b',
      'sub-notext',
      'sub-ta-own',
      'sub-ta-rel',
      'sub-team',
    ]);
    const reads = prismaCallsFor('submissionFeedback', 'findMany');
    expect(reads).toHaveLength(1);
    // The marker reads ids only.
    expect(reads[0].args).toMatchObject({ select: { git_repo_assignment_id: true } });
    expect((reads[0].args as { select: Record<string, unknown> }).select.body).toBeUndefined();
  });

  it("withholds a staff member's own unreleased submission from their marker", async () => {
    const payload = parse(
      await listSubmissionsTool.handler({ classroom: 'cs-org/w26' }, TA_ENROLLED)
    );
    const set = Object.fromEntries(
      (payload.submissions as Array<{ id: string; feedback_set: boolean }>).map(s => [
        s.id,
        s.feedback_set,
      ])
    );
    expect(set['sub-ta-own']).toBe(false);
    expect(set['sub-ta-rel']).toBe(true);
    expect(set['sub-b']).toBe(true);
  });

  it('asks only for the page it returns', async () => {
    parse(await listSubmissionsTool.handler({ classroom: 'cs-org/w26', limit: 2 }, TEACHER));
    const scope = prismaCallsFor('gitRepoAssignment', 'findMany');
    expect((scope[0].args as { where: { id: { in: string[] } } }).where.id.in).toEqual([
      'sub-a',
      'sub-b',
    ]);
  });

  it('makes no read when no row keeps its feedback in Classmoji', async () => {
    mocks.findByClassroomId.mockResolvedValue([row(bySubId('sub-issue'))]);
    const payload = parse(await listSubmissionsTool.handler({ classroom: 'cs-org/w26' }, TEACHER));
    expect(payload.submissions[0].feedback_set).toBe(false);
    expect(prismaCallsFor('submissionFeedback')).toHaveLength(0);
    expect(prismaCallsFor('gitRepoAssignment', 'findMany')).toHaveLength(0);
  });

  it('classroom X vs Y: a row of another classroom is never marked (the read is scoped)', async () => {
    // A list that (wrongly) held Y's row: the scoped read drops it.
    mocks.findByClassroomId.mockResolvedValue([row(bySubId('sub-b')), row(bySubId('sub-y'))]);
    const payload = parse(await listSubmissionsTool.handler({ classroom: 'cs-org/w26' }, TEACHER));
    expect(
      (payload.submissions as Array<{ id: string; feedback_set: boolean }>).map(s => [
        s.id,
        s.feedback_set,
      ])
    ).toEqual([
      ['sub-b', true],
      ['sub-y', false],
    ]);
  });

  it('the grading queue marks both of its lists from one read, the same rows list_submissions gives', async () => {
    mocks.findAssignedByGrader.mockResolvedValue([
      { git_repo_assignment: row(bySubId('sub-b')) },
      { git_repo_assignment: row(bySubId('sub-issue')) },
    ]);
    const queue = (await gradingQueueResource.handler(
      { org: 'cs-org', slug: 'w26' },
      TEACHER,
      new URL('classmoji://cs-org/w26/grading-queue')
    )) as {
      assigned_to_me: Array<{ id: string; feedback_set: boolean }>;
      all: Array<{ id: string; feedback_set: boolean }>;
    };
    expect(queue.assigned_to_me.map(s => [s.id, s.feedback_set])).toEqual([
      ['sub-b', true],
      ['sub-issue', false],
    ]);
    expect(prismaCallsFor('submissionFeedback', 'findMany')).toHaveLength(1);
    expectNoTextBut(queue);

    resetPrismaStub();
    seedRows();
    const listed = parse(await listSubmissionsTool.handler({ classroom: 'cs-org/w26' }, TEACHER));
    expect(JSON.parse(JSON.stringify(queue.all))).toEqual(listed.submissions);
  });
});

// ─── Students ────────────────────────────────────────────────────────────────

describe('student reads — feedback', () => {
  const STUDENT = (id: string) => ctx(id, 'STUDENT');

  async function reposFor(userId: string) {
    const payload = parse(
      await listReposTool.handler({ classroom: 'cs-org/w26' }, STUDENT(userId))
    ) as {
      repositories: Array<{
        assignments: Array<{ id: string; my_submission: { id: string; feedback: unknown } | null }>;
      }>;
    };
    return Object.fromEntries(
      payload.repositories
        .flatMap(r => r.assignments)
        .flatMap(a => (a.my_submission ? [a.my_submission] : []))
        .map(m => [m.id, m.feedback])
    );
  }

  async function gradesFor(userId: string) {
    return parse(await myGradesTool.handler({ classroom: 'cs-org/w26' }, STUDENT(userId))) as {
      count: number;
      grades: Array<{ id: string; grades: unknown[]; feedback: unknown }>;
    };
  }

  it('list_repos: nothing before release; then the text, or the issue link', async () => {
    const mine = await reposFor(STUDENT_A);
    expect(mine).toEqual({
      'sub-a': null, // unreleased, though a text exists
      'sub-issue': { place: 'ISSUE', url: 'https://github.com/cs-org/hw-sub-issue/issues/7' },
      'sub-notext': null, // released, no text
    });

    const b = await reposFor(STUDENT_B);
    expect(b['sub-b']).toEqual({
      place: 'IN_APP',
      text: 'B text',
      author_name: 'Grace',
      updated_at: UPDATED.toISOString(),
    });
    expect(b['sub-team']).toMatchObject({ place: 'IN_APP', text: 'team text' });
    // A pull request place shows nothing yet.
    expect(b['sub-pr']).toBeNull();
  });

  it("the read asks for the caller's own released In Classmoji texts only", async () => {
    await reposFor(STUDENT_A);
    const reads = prismaCallsFor('submissionFeedback', 'findMany');
    expect(reads).toHaveLength(1);
    expect(reads[0].args).toMatchObject({
      where: {
        // Only the released In Classmoji submission is asked for.
        git_repo_assignment_id: { in: ['sub-notext'] },
        git_repo_assignment: {
          assignment: { grades_released: true, feedback_place: 'IN_APP' },
          git_repo: {
            OR: [
              { student_id: STUDENT_A },
              { team: { memberships: { some: { user_id: STUDENT_A } } } },
            ],
          },
        },
      },
    });
    // The caller's submissions come from this classroom only.
    expect(mocks.findForUser.mock.calls[0][0]).toMatchObject({
      git_repo: { classroom_id: 'class-x' },
    });
  });

  it("another student's feedback never appears, even if their submission were handed in", async () => {
    // A faulty caller list holding B's submission for A: the read's own
    // ownership rule keeps B's text out.
    mocks.findForUser.mockResolvedValue([row(bySubId('sub-a')), row(bySubId('sub-b'))]);
    const payload = await gradesFor(STUDENT_A);
    expect(payload.grades.find(g => g.id === 'sub-b')?.feedback).toBeNull();
    expectNoTextBut(payload);
  });

  it("a team member reads the team submission's feedback", async () => {
    const c = await reposFor(STUDENT_C);
    expect(c).toEqual({
      'sub-team': {
        place: 'IN_APP',
        text: 'team text',
        author_name: 'Alan',
        updated_at: UPDATED.toISOString(),
      },
    });
  });

  it('my_grades lists released submissions with a grade or an in-app text, and nothing unreleased', async () => {
    const b = await gradesFor(STUDENT_B);
    expect(b.grades.map(g => [g.id, g.grades.length > 0, g.feedback])).toEqual([
      ['sub-b', true, expect.objectContaining({ place: 'IN_APP', text: 'B text' })],
      // An in-app text and no grade: listed now.
      ['sub-team', false, expect.objectContaining({ place: 'IN_APP', text: 'team text' })],
    ]);
    expect(b.count).toBe(2);
    expectNoTextBut(b, ['B text', 'team text']);
  });

  it('my_grades does not list a released, ungraded submission whose feedback is on the issue', async () => {
    const a = await gradesFor(STUDENT_A);
    // sub-a is graded but unreleased; sub-notext is released with neither;
    // sub-issue is released and ungraded, with only an issue link.
    expect(a).toMatchObject({ count: 0, grades: [] });
    expectNoTextBut(a);
    // list_repos still gives that link.
    expect((await reposFor(STUDENT_A))['sub-issue']).toEqual({
      place: 'ISSUE',
      url: 'https://github.com/cs-org/hw-sub-issue/issues/7',
    });
  });

  it('my_grades carries the issue link on an entry listed for its grade', async () => {
    mocks.findForUser.mockResolvedValue([row({ ...bySubId('sub-issue'), graded: true })]);
    const a = await gradesFor(STUDENT_A);
    expect(a.grades.map(g => [g.id, g.feedback])).toEqual([
      ['sub-issue', { place: 'ISSUE', url: 'https://github.com/cs-org/hw-sub-issue/issues/7' }],
    ]);
  });

  it('a failed text read is reported, and both reads answer without in-app feedback', async () => {
    setPrismaRows({
      submissionFeedback: {
        findMany: () => {
          throw new Error('database away');
        },
      },
    });
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const repos = await reposFor(STUDENT_B);
    const grades = await gradesFor(STUDENT_B);
    spy.mockRestore();

    // The rows are there, without the texts; the issue-free sub-pr stays null.
    expect(repos).toMatchObject({ 'sub-b': null, 'sub-team': null, 'sub-pr': null });
    // Listed for its grade only; the feedback-only team row is not.
    expect(grades.grades.map(g => [g.id, g.feedback])).toEqual([['sub-b', null]]);
    expect(mocks.reportError).toHaveBeenCalledTimes(2);
    expect(mocks.reportError).toHaveBeenCalledWith(expect.any(Error), {
      surface: 'mcp.student_feedback.read',
      tags: { classroom_id: 'class-x' },
    });
  });

  it('classroom X vs Y: a student of Y reads only Y', async () => {
    const payload = parse(
      await myGradesTool.handler({ classroom: 'cs-org/y26' }, ctx(STUDENT_Y, 'STUDENT', 'class-y'))
    ) as { grades: Array<{ id: string; feedback: unknown }> };
    expect(mocks.findForUser.mock.calls[0][0]).toMatchObject({
      git_repo: { classroom_id: 'class-y' },
    });
    expect(payload.grades.map(g => g.id)).toEqual(['sub-y']);
    expectNoTextBut(payload, ['Y text']);
  });
});
