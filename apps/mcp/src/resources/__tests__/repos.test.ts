/**
 * Unit tests for the `repos` resource (the read side of list_repos).
 *
 * Pinned here: the STAFF view carries every field repo_update edits — so an
 * agent can read a repo before it writes one — while the existing `tag` (the
 * tag's name) keeps its shape and `tag_id` is added beside it. The STUDENT view
 * does not grow: none of those configuration fields reach a student.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ToolContext } from '../../mcp/registry.ts';

const findByClassroomId = vi.fn();
const findPublished = vi.fn();
const findForUser = vi.fn();
const isLaunchOnlyUser = vi.fn();

vi.mock('@classmoji/services/launch-only', () => ({
  isLaunchOnlyUser: (...a: unknown[]) => isLaunchOnlyUser(...a),
}));

vi.mock('@classmoji/database', async () =>
  (await import('../../__tests__/prismaSchemaStub.ts')).databaseModuleMock()
);

vi.mock('@classmoji/services', async () => ({
  ClassmojiService: {
    // The real student read, over the prisma stub (no released text: none).
    submissionFeedback:
      await import('../../../../../packages/services/src/classmoji/submissionFeedback.service.ts'),
    repository: {
      findByClassroomId: (...a: unknown[]) => findByClassroomId(...a),
      findPublished: (...a: unknown[]) => findPublished(...a),
    },
    gitRepoAssignment: { findForUser: (...a: unknown[]) => findForUser(...a) },
    // my_grades: no quizzes and no grade line here.
    entitlement: { quizzesVisibleOrThrow: async () => false },
    helper: { showsGradeSummary: () => false },
  },
}));

const { gradesMineResource, reposResource } = await import('../repos.ts');

const VARS = { org: 'test-org', slug: 'winter-2025' };
const URI = new URL('classmoji://test-org/winter-2025/repos');

function ctxFor(role: 'OWNER' | 'ASSISTANT' | 'STUDENT'): ToolContext {
  return {
    viewer: { userId: 'user-1', clientId: 'c', scopes: new Set(['read']) },
    classroom: {
      classroomId: 'class-1',
      role,
      status: 'ACTIVE',
      membership: { id: 'm-1', role },
      classroom: { settings: {}, git_organization: { login: 'test-org' } },
    },
  } as unknown as ToolContext;
}

const DEADLINE = new Date('2026-10-02T03:59:00.000Z');

const REPO_ROW = {
  id: 'repo-1',
  title: 'workshop',
  slug: 'workshop',
  description: 'Pairs',
  is_published: true,
  type: 'GROUP',
  template: 'org/workshop-template',
  tag_id: 'tag-1',
  tag: { id: 'tag-1', name: 'workshop-pairs' },
  team_formation_mode: 'INSTRUCTOR',
  team_formation_deadline: DEADLINE,
  max_team_size: 2,
  project_template_id: 'PVT_1',
  project_template_title: 'Board',
  assignments: [],
};

/** Every configuration field the staff view adds for repo_update. */
const STAFF_ONLY_FIELDS = [
  'template',
  'tag_id',
  'team_formation_mode',
  'team_formation_deadline',
  'max_team_size',
  'project_template_id',
  'project_template_title',
  'tag',
];

type ReposPayload = { repositories: Array<Record<string, unknown>> };

beforeEach(() => {
  findByClassroomId.mockReset();
  findPublished.mockReset();
  findForUser.mockReset();
  isLaunchOnlyUser.mockReset().mockResolvedValue(false);
});

describe('repos resource', () => {
  it('shows staff every field repo_update edits, keeping `tag` as the name', async () => {
    findByClassroomId.mockResolvedValue([REPO_ROW]);

    const payload = (await reposResource.handler(VARS, ctxFor('ASSISTANT'), URI)) as ReposPayload;

    expect(findByClassroomId).toHaveBeenCalledWith('class-1');
    expect(payload.repositories[0]).toMatchObject({
      id: 'repo-1',
      description: 'Pairs',
      template: 'org/workshop-template',
      tag: 'workshop-pairs',
      tag_id: 'tag-1',
      team_formation_mode: 'INSTRUCTOR',
      team_formation_deadline: DEADLINE,
      max_team_size: 2,
      project_template_id: 'PVT_1',
      project_template_title: 'Board',
    });
  });

  it('reports absent configuration as null for staff', async () => {
    findByClassroomId.mockResolvedValue([
      {
        ...REPO_ROW,
        type: 'INDIVIDUAL',
        tag_id: null,
        tag: null,
        team_formation_deadline: null,
        project_template_id: null,
        project_template_title: null,
      },
    ]);

    const payload = (await reposResource.handler(VARS, ctxFor('OWNER'), URI)) as ReposPayload;
    expect(payload.repositories[0]).toMatchObject({
      tag: null,
      tag_id: null,
      team_formation_deadline: null,
      project_template_id: null,
    });
  });

  it('shows staff the assignment description assignment_update edits (#968)', async () => {
    findByClassroomId.mockResolvedValue([
      {
        ...REPO_ROW,
        assignments: [
          {
            id: 'a-1',
            title: 'Final Demos',
            weight: 10,
            is_published: true,
            grades_released: false,
            tokens_per_hour: null,
            description: 'Demo in class on Tuesday.',
          },
        ],
      },
    ]);
    const staff = (await reposResource.handler(VARS, ctxFor('OWNER'), URI)) as ReposPayload;
    const [assignment] = staff.repositories[0].assignments as Array<Record<string, unknown>>;
    expect(assignment.description).toBe('Demo in class on Tuesday.');
  });

  it('never shows a student the description', async () => {
    const row = {
      ...REPO_ROW,
      assignments: [
        {
          id: 'a-1',
          title: 'Final Demos',
          weight: 10,
          is_published: true,
          grades_released: false,
          tokens_per_hour: null,
          student_deadline: DEADLINE,
          description: 'Demo in class on Tuesday.',
        },
      ],
    };
    findPublished.mockResolvedValue([row]);
    findForUser.mockResolvedValue([
      {
        id: 'sub-1',
        status: 'OPEN',
        assignment: { id: 'a-1' },
        git_repo: { repository_id: 'repo-1', name: 'workshop-team-a' },
        grades: [],
        graders: [],
      },
    ]);
    const student = (await reposResource.handler(VARS, ctxFor('STUDENT'), URI)) as ReposPayload;
    const assignments = student.repositories[0].assignments as Array<Record<string, unknown>>;
    expect(assignments).toHaveLength(1);
    expect(assignments[0]).not.toHaveProperty('description');
    expect(JSON.stringify(student)).not.toContain('Tuesday');
  });

  it('tells staff which module each assignment belongs to, and not students', async () => {
    const ASSIGNMENT = {
      id: 'a-1',
      module_id: 'mod-7',
      title: 'Part 1',
      slug: 'part-1',
      weight: 100,
      is_extra_credit: false,
      is_published: true,
      student_deadline: DEADLINE,
      grader_deadline: null,
      release_at: null,
      grades_released: false,
      tokens_per_hour: 0,
    };
    const row = { ...REPO_ROW, assignments: [ASSIGNMENT] };
    const assignmentsOf = (payload: ReposPayload) =>
      payload.repositories[0].assignments as Array<Record<string, unknown>>;

    // The value assignment_update moves, readable beside the assignment's id.
    findByClassroomId.mockResolvedValue([row]);
    const staff = (await reposResource.handler(VARS, ctxFor('OWNER'), URI)) as ReposPayload;
    expect(assignmentsOf(staff)[0]).toMatchObject({ id: 'a-1', module_id: 'mod-7' });

    findPublished.mockResolvedValue([row]);
    findForUser.mockResolvedValue([
      {
        id: 'sub-1',
        status: 'OPEN',
        assignment: { id: 'a-1' },
        git_repo: { repository_id: 'repo-1', name: 'workshop-team-a' },
        grades: [],
        graders: [],
      },
    ]);
    const student = (await reposResource.handler(VARS, ctxFor('STUDENT'), URI)) as ReposPayload;
    expect(assignmentsOf(student)).toHaveLength(1);
    expect(assignmentsOf(student)[0]).not.toHaveProperty('module_id');
  });

  it("tells staff each assignment's submission_mode and feedback_place; students not the place", async () => {
    const assignment = (id: string, submission_mode: string, feedback_place: string) => ({
      id,
      module_id: 'mod-7',
      title: id,
      slug: id,
      weight: 100,
      is_published: true,
      student_deadline: DEADLINE,
      grades_released: false,
      tokens_per_hour: null,
      submission_mode,
      feedback_place,
    });
    const row = {
      ...REPO_ROW,
      assignments: [assignment('push', 'REPO', 'IN_APP'), assignment('issue', 'ISSUE', 'ISSUE')],
    };
    findByClassroomId.mockResolvedValue([row]);
    const staff = (await reposResource.handler(VARS, ctxFor('ASSISTANT'), URI)) as ReposPayload;
    expect(
      (staff.repositories[0].assignments as Array<Record<string, unknown>>).map(a => [
        a.id,
        a.submission_mode,
        a.feedback_place,
      ])
    ).toEqual([
      ['push', 'REPO', 'IN_APP'],
      ['issue', 'ISSUE', 'ISSUE'],
    ]);

    findPublished.mockResolvedValue([row]);
    findForUser.mockResolvedValue([
      {
        id: 'sub-1',
        status: 'OPEN',
        assignment: { id: 'push', grades_released: false, feedback_place: 'IN_APP' },
        git_repo: { repository_id: 'repo-1', name: 'workshop-a' },
        grades: [],
        graders: [],
      },
    ]);
    const student = (await reposResource.handler(VARS, ctxFor('STUDENT'), URI)) as ReposPayload;
    expect(student.repositories[0].assignments).toHaveLength(2);
    expect(JSON.stringify(student)).not.toContain('feedback_place');
  });

  it("reports an assignment's own price and what an hour actually costs", async () => {
    const own = (id: string, tokens_per_hour: number | null) => ({
      id,
      module_id: 'mod-7',
      title: id,
      slug: id,
      weight: 100,
      is_extra_credit: false,
      is_published: true,
      student_deadline: DEADLINE,
      grader_deadline: null,
      release_at: null,
      grades_released: false,
      tokens_per_hour,
    });
    const row = {
      ...REPO_ROW,
      assignments: [own('follows', null), own('own-price', 5), own('off', 0)],
    };
    findByClassroomId.mockResolvedValue([row]);
    const ctx = ctxFor('OWNER');
    (ctx.classroom!.classroom as { settings: unknown }).settings = { default_tokens_per_hour: 2 };

    const payload = (await reposResource.handler(VARS, ctx, URI)) as ReposPayload;
    const prices = (payload.repositories[0].assignments as Array<Record<string, unknown>>).map(
      a => [a.id, a.tokens_per_hour, a.effective_tokens_per_hour]
    );

    expect(prices).toEqual([
      // Follows the classroom: its own value stays null, so writing it back changes nothing.
      ['follows', null, 2],
      ['own-price', 5, 5],
      // A deliberate 0 is no extensions, whatever the classroom charges.
      ['off', 0, 0],
    ]);
  });

  it('leaves the student view without any of the configuration fields', async () => {
    findPublished.mockResolvedValue([REPO_ROW]);
    findForUser.mockResolvedValue([
      {
        id: 'sub-1',
        status: 'OPEN',
        assignment: { id: 'a-1' },
        git_repo: { repository_id: 'repo-1', name: 'workshop-team-a' },
        grades: [],
        graders: [],
      },
    ]);

    const payload = (await reposResource.handler(VARS, ctxFor('STUDENT'), URI)) as ReposPayload;

    expect(payload.repositories).toHaveLength(1);
    for (const field of STAFF_ONLY_FIELDS) {
      expect(payload.repositories[0], field).not.toHaveProperty(field);
    }
  });

  it('tells a student where each assignment stands for them', async () => {
    const LATER = new Date('2999-01-01T19:00:00.000Z');
    const assignment = (id: string, releaseAt: Date | null) => ({
      id,
      title: id,
      weight: 10,
      is_published: true,
      grades_released: false,
      tokens_per_hour: null,
      release_at: releaseAt,
    });
    findPublished.mockResolvedValue([
      {
        ...REPO_ROW,
        assignments: [
          assignment('in-repo', LATER),
          assignment('scheduled', LATER),
          assignment('released', null),
        ],
      },
    ]);
    findForUser.mockResolvedValue([
      {
        id: 'sub-1',
        status: 'OPEN',
        assignment: { id: 'in-repo' },
        git_repo: { repository_id: 'repo-1', name: 'workshop-team-a' },
        grades: [],
        graders: [],
      },
    ]);

    const payload = (await reposResource.handler(VARS, ctxFor('STUDENT'), URI)) as ReposPayload;
    const rows = payload.repositories[0].assignments as Array<Record<string, unknown>>;

    expect(rows.map(a => [a.id, a.availability, a.opens_at])).toEqual([
      // Already in their repository: open, whatever its release date.
      ['in-repo', 'OPEN', null],
      ['scheduled', 'SCHEDULED', LATER],
      ['released', 'PREPARING', null],
    ]);
  });
});

describe('a learner with no git account, on a team', () => {
  const LATER = new Date('2100-01-01T00:00:00.000Z');
  const assignment = (id: string, release_at: Date | null = null) => ({
    id,
    title: id,
    slug: id,
    weight: 1,
    is_published: true,
    grades_released: true,
    feedback_place: 'ISSUE',
    release_at,
  });
  const submission = {
    id: 'gra-1',
    status: 'OPEN',
    provider_issue_number: 7,
    assignment: { ...assignment('a-mine'), feedback_place: 'ISSUE' },
    git_repo: {
      repository_id: 'repo-1',
      name: 'workshop-pair',
      repository: { title: 'workshop' },
      team: { id: 't-1', name: 'pair' },
    },
    grades: [{ id: 'g-1', emoji: 'tada' }],
    graders: [],
  };

  beforeEach(() => {
    findForUser.mockResolvedValue([submission]);
    findPublished.mockResolvedValue([
      {
        ...REPO_ROW,
        assignments: [assignment('a-mine'), assignment('a-released'), assignment('a-later', LATER)],
      },
    ]);
  });
  const student = () =>
    reposResource.handler(VARS, ctxFor('STUDENT'), URI) as Promise<ReposPayload>;

  it('list_repos: each assignment says it needs one, with no address anywhere', async () => {
    isLaunchOnlyUser.mockResolvedValue(true);
    const payload = await student();

    expect(isLaunchOnlyUser).toHaveBeenCalledWith('user-1');
    const [repo] = payload.repositories;
    const rows = repo.assignments as Array<Record<string, unknown>>;
    expect(repo.url).toBeNull();
    expect(rows.map(a => [a.id, a.availability, a.url])).toEqual([
      ['a-mine', 'NEEDS_GIT_ACCOUNT', null],
      ['a-released', 'NEEDS_GIT_ACCOUNT', null],
      ['a-later', 'SCHEDULED', null],
    ]);
    // The team's own submission is still theirs to read, without its links.
    expect(rows[0].my_submission).toMatchObject({ id: 'gra-1', issue_url: null, feedback: null });
    expect(JSON.stringify(payload)).not.toContain('http');
  });

  it('list_repos: a teammate with a git account keeps every link', async () => {
    const [repo] = (await student()).repositories;
    const [mine] = repo.assignments as Array<Record<string, unknown>>;
    expect(repo.url).toContain('/student/');
    expect(mine).toMatchObject({ availability: 'OPEN' });
    expect(mine.url).toContain('/assignments/a-mine');
    expect((mine.my_submission as { issue_url: string }).issue_url).toContain('/issues/7');
  });

  it('list_repos: staff are never asked about', async () => {
    findByClassroomId.mockResolvedValue([REPO_ROW]);
    await reposResource.handler(VARS, ctxFor('OWNER'), URI);
    expect(isLaunchOnlyUser).not.toHaveBeenCalled();
  });

  it('my_grades: the grade stays, the issue link goes', async () => {
    const read = async () =>
      (await gradesMineResource.handler(VARS, ctxFor('STUDENT'), URI)) as {
        grades: Array<Record<string, unknown>>;
      };
    expect((await read()).grades[0].issue_url).toContain('/issues/7');

    isLaunchOnlyUser.mockResolvedValue(true);
    const [grade] = (await read()).grades;
    expect(grade).toMatchObject({
      grades: [{ id: 'g-1', emoji: 'tada' }],
      issue_url: null,
      feedback: null,
    });
  });
});
