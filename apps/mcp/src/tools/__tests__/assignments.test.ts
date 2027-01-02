/**
 * Unit tests for assignment_create / assignment_delete / assignment_update
 * (Phase: assignment lifecycle). All fire ZERO external effects (pure DB — no
 * GitHub, no Trigger.dev, no email), so only the service boundary is mocked.
 *
 * The security-critical assertions: create re-verifies BOTH the module and the
 * repository's classroom (S1) and NEVER trusts a request classroom_id; delete re-verifies
 * the assignment's own classroom; both refuse cross-classroom targets with the
 * uniform scopedNotFound. update resolves the assignment through its MODULE
 * (any type, quiz and form included) and, for a move, the target module too,
 * before anything is written.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import type { ToolContext } from '../../mcp/registry.ts';

const mocks = vi.hoisted(() => ({
  moduleFindById: vi.fn(),
  repositoryFindById: vi.fn(),
  assignmentFindById: vi.fn(),
  assignmentCreate: vi.fn(),
  assignmentCreateInClassroom: vi.fn(),
  assignmentDeleteById: vi.fn(),
  assignmentUpdate: vi.fn(),
  assignmentPrevious: vi.fn(),
  updateOptions: vi.fn(),
  recordGradesReleased: vi.fn(),
  assignmentMoveToModuleEnd: vi.fn(),
  pinInstructionsPage: vi.fn(),
  quizzesVisible: vi.fn(),
  membershipFindByClassroomAndUser: vi.fn(),
  auditCreate: vi.fn(),
  openInRepos: vi.fn(),
}));

// Only assignment_delete's count of a file upload assignment's submissions
// reads the database here.
vi.mock('@classmoji/database', async () =>
  (await import('../../__tests__/prismaSchemaStub.ts')).databaseModuleMock()
);

vi.mock('@classmoji/services', () => ({
  ClassmojiService: {
    module: { findById: (...a: unknown[]) => mocks.moduleFindById(...a) },
    repository: { findById: (...a: unknown[]) => mocks.repositoryFindById(...a) },
    assignment: {
      findById: (...a: unknown[]) => mocks.assignmentFindById(...a),
      create: (...a: unknown[]) => mocks.assignmentCreate(...a),
      createInClassroom: (...a: unknown[]) => mocks.assignmentCreateInClassroom(...a),
      TeamAssignmentError: class TeamAssignmentError extends Error {},
      deleteById: (...a: unknown[]) => mocks.assignmentDeleteById(...a),
      update: (...a: unknown[]) => mocks.assignmentUpdate(...a),
      // `previous`: the values the write replaced (assignmentPrevious; by
      // default the row as BEFORE below), `updated`: assignmentUpdate's echo.
      updateWithPrevious: async (
        id: string,
        data: Record<string, unknown>,
        options?: Record<string, unknown>
      ) => {
        mocks.updateOptions(options);
        return {
          previous: await mocks.assignmentPrevious(id, data),
          updated: await mocks.assignmentUpdate(id, data),
        };
      },
      recordGradesReleased: (...a: unknown[]) => mocks.recordGradesReleased(...a),
      moveToModuleEnd: (...a: unknown[]) => mocks.assignmentMoveToModuleEnd(...a),
      pinInstructionsPage: (...a: unknown[]) => mocks.pinInstructionsPage(...a),
    },
    entitlement: { quizzesVisible: (...a: unknown[]) => mocks.quizzesVisible(...a) },
    classroomMembership: {
      findByClassroomAndUser: (...a: unknown[]) => mocks.membershipFindByClassroomAndUser(...a),
    },
    audit: {
      create: (...a: unknown[]) => mocks.auditCreate(...a),
      record: (row: unknown) =>
        import('../../__tests__/support/auditRecord.ts').then(m =>
          m.recordThrough(r => mocks.auditCreate(r))(row)
        ),
    },
  },
}));

// The one release operation the web shares (tested in packages/tasks); here
// only whether and how the tools call it, and what they report.
vi.mock('@classmoji/tasks/assignment-release', () => ({
  openAssignmentInExistingRepos: (...a: unknown[]) => mocks.openInRepos(...a),
}));

const { assignmentCreateTool, assignmentDeleteTool, assignmentUpdateTool } =
  await import('../assignments.ts');
const { ClassmojiService } = await import('@classmoji/services');
const { prismaCallsFor, resetPrismaStub, setPrismaRows } =
  await import('../../__tests__/prismaSchemaStub.ts');

const CTX: ToolContext = {
  viewer: { userId: 'owner-1', clientId: 'c', scopes: new Set(['read', 'write']) },
  classroom: {
    classroomId: 'class-1',
    role: 'OWNER',
    status: 'ACTIVE',
    membership: { id: 'm-1', role: 'OWNER' },
    classroom: { slug: 'cs52', settings: {} },
  },
} as unknown as ToolContext;

/** The owner's assignment page for `asg-1`. */
const ASG_URL = 'http://localhost:3000/admin/cs52/assignments/asg-1';

// A TEACHER whose gate resolved as TEACHER; holdsRole(['OWNER']) then asks
// classroomMembership, which the tests answer per case.
const TEACHER_CTX: ToolContext = {
  ...CTX,
  viewer: { userId: 'teacher-1', clientId: 'c', scopes: new Set(['read', 'write']) },
  classroom: {
    ...(CTX.classroom as object),
    role: 'TEACHER',
    membership: { id: 'm-2', role: 'TEACHER' },
  },
} as unknown as ToolContext;

function parse(result: { content: Array<{ text: string }> }) {
  return JSON.parse(result.content[0].text);
}

/** The stored values an update replaces, unless a case says otherwise. */
const BEFORE = {
  title: 'Lab 3',
  is_published: false,
  student_deadline: new Date('2026-07-20T23:59:00-04:00'),
  weight: 50,
  grades_released: false,
  grader_deadline: null,
  release_at: null,
  closes_at: null,
  tokens_per_hour: null,
};

beforeEach(() => {
  for (const m of Object.values(mocks)) m.mockReset();
  mocks.assignmentPrevious.mockResolvedValue(BEFORE);
  mocks.recordGradesReleased.mockResolvedValue({ changed: true, audit: { written: 1, missed: 0 } });
  mocks.auditCreate.mockResolvedValue(undefined);
  mocks.openInRepos.mockResolvedValue({ queued: 0, sessionId: 's-1', reason: 'none_missing' });
  mocks.moduleFindById.mockResolvedValue({ id: 'mod-1', classroom_id: 'class-1' });
});

describe('assignment_create', () => {
  const ARGS = {
    classroom: 'org/winter-2025',
    module_id: 'mod-1',
    repository_id: 'repo-1',
    title: 'Lab 3',
    weight: 50,
    student_deadline: '2026-07-20T23:59:00-04:00',
  };

  it('creates in a verified module through a verified repository and audits CREATE', async () => {
    mocks.repositoryFindById.mockResolvedValue({ id: 'repo-1', classroom_id: 'class-1' });
    mocks.assignmentCreate.mockResolvedValue({
      id: 'asg-new',
      title: 'Lab 3',
      module_id: 'mod-1',
      type: 'REPO',
      repository_id: 'repo-1',
      weight: 50,
      is_extra_credit: false,
      is_published: false,
      student_deadline: new Date('2026-07-20T23:59:00-04:00'),
    });

    const payload = parse(await assignmentCreateTool.handler(ARGS, CTX));
    expect(payload.success).toBe(true);
    expect(payload.assignment.id).toBe('asg-new');

    // repository_id and module_id passed to create are the VERIFIED ids, and
    // the assignment is a REPO assignment.
    const data = mocks.assignmentCreate.mock.calls[0][0] as {
      repository_id: string;
      module_id: string;
      type: string;
      title: string;
    };
    expect(data.repository_id).toBe('repo-1');
    expect(data.module_id).toBe('mod-1');
    expect(data.type).toBe('REPO');
    // A push is the submission unless the caller asks for issues.
    expect((data as { submission_mode?: string }).submission_mode).toBe('REPO');
    expect(data.title).toBe('Lab 3');
    expect(mocks.auditCreate).toHaveBeenCalledTimes(1);
    expect((mocks.auditCreate.mock.calls[0][0] as { action: string }).action).toBe('CREATE');
  });

  it('passes an explicit ISSUE submission mode through', async () => {
    mocks.repositoryFindById.mockResolvedValue({ id: 'repo-1', classroom_id: 'class-1' });
    mocks.assignmentCreate.mockResolvedValue({
      id: 'asg-2',
      title: 'Lab 3',
      submission_mode: 'ISSUE',
    });

    const payload = parse(
      await assignmentCreateTool.handler({ ...ARGS, submission_mode: 'ISSUE' }, CTX)
    );
    expect(payload.assignment.submission_mode).toBe('ISSUE');
    expect(
      (mocks.assignmentCreate.mock.calls[0][0] as { submission_mode?: string }).submission_mode
    ).toBe('ISSUE');
  });

  it('refuses a module that belongs to another classroom (S1)', async () => {
    mocks.moduleFindById.mockResolvedValue({ id: 'mod-1', classroom_id: 'OTHER-class' });
    mocks.repositoryFindById.mockResolvedValue({ id: 'repo-1', classroom_id: 'class-1' });
    await expect(assignmentCreateTool.handler(ARGS, CTX)).rejects.toMatchObject({
      kind: 'not_found',
    });
    expect(mocks.assignmentCreate).not.toHaveBeenCalled();
    expect(mocks.auditCreate).not.toHaveBeenCalled();
  });

  it('refuses a parent container in another classroom (S1) and never creates', async () => {
    mocks.repositoryFindById.mockResolvedValue({ id: 'repo-1', classroom_id: 'OTHER-class' });

    await expect(assignmentCreateTool.handler(ARGS, CTX)).rejects.toMatchObject({
      kind: 'not_found',
    });
    expect(mocks.assignmentCreate).not.toHaveBeenCalled();
  });

  it('refuses an unknown parent container (S1)', async () => {
    mocks.repositoryFindById.mockResolvedValue(null);
    await expect(assignmentCreateTool.handler(ARGS, CTX)).rejects.toMatchObject({
      kind: 'not_found',
    });
    expect(mocks.assignmentCreate).not.toHaveBeenCalled();
  });

  it('maps a duplicate-title P2002 to invalid_params', async () => {
    mocks.repositoryFindById.mockResolvedValue({ id: 'repo-1', classroom_id: 'class-1' });
    mocks.assignmentCreate.mockRejectedValue(Object.assign(new Error('unique'), { code: 'P2002' }));

    await expect(assignmentCreateTool.handler(ARGS, CTX)).rejects.toMatchObject({
      kind: 'invalid_params',
    });
    expect(mocks.auditCreate).not.toHaveBeenCalled();
  });
});

describe('assignment_create: a file upload assignment (type SUBMISSION)', () => {
  const ARGS = {
    classroom: 'org/winter-2025',
    module_id: 'mod-1',
    type: 'SUBMISSION' as const,
    title: 'Essay 1',
    team_tag_id: 'tag-1',
  };
  const CREATED = {
    id: 'asg-up',
    title: 'Essay 1',
    module_id: 'mod-1',
    type: 'SUBMISSION',
    team_tag_id: 'tag-1',
    weight: 100,
    is_extra_credit: false,
    is_published: false,
    student_deadline: null,
  };

  it('creates through the classroom-scoped service, with no repository, and audits it', async () => {
    mocks.assignmentCreateInClassroom.mockResolvedValue(CREATED);

    const payload = parse(await assignmentCreateTool.handler(ARGS, CTX));
    expect(payload.assignment).toMatchObject({
      id: 'asg-up',
      type: 'SUBMISSION',
      team_tag_id: 'tag-1',
      url: 'http://localhost:3000/admin/cs52/handins/asg-up',
    });
    // The classroom is the context's; the service checks the tag against it.
    expect(mocks.assignmentCreateInClassroom).toHaveBeenCalledWith('class-1', {
      module_id: 'mod-1',
      type: 'SUBMISSION',
      team_tag_id: 'tag-1',
      title: 'Essay 1',
    });
    expect(mocks.assignmentCreate).not.toHaveBeenCalled();
    expect(mocks.repositoryFindById).not.toHaveBeenCalled();
    expect(mocks.auditCreate.mock.calls[0][0]).toMatchObject({
      action: 'CREATE',
      resource_id: 'asg-up',
      data: { tool: 'assignment_create', type: 'SUBMISSION', team_tag_id: 'tag-1' },
    });
  });

  it('refuses a module of another classroom before anything is created (S1)', async () => {
    mocks.moduleFindById.mockResolvedValue({ id: 'mod-1', classroom_id: 'OTHER-class' });
    await expect(assignmentCreateTool.handler(ARGS, CTX)).rejects.toMatchObject({
      kind: 'not_found',
    });
    expect(mocks.assignmentCreateInClassroom).not.toHaveBeenCalled();
  });

  it('answers a team set that is not the classroom’s as invalid, and writes no row', async () => {
    mocks.assignmentCreateInClassroom.mockRejectedValue(
      new ClassmojiService.assignment.TeamAssignmentError('not_classroom_tag' as never)
    );
    await expect(assignmentCreateTool.handler(ARGS, CTX)).rejects.toMatchObject({
      kind: 'invalid_params',
    });
    expect(mocks.auditCreate).not.toHaveBeenCalled();
  });

  it('refuses the repository fields on it, and team_tag_id on a REPO assignment', async () => {
    for (const extra of [
      { repository_id: 'repo-1' },
      { submission_mode: 'ISSUE' as const },
      { feedback_place: 'IN_APP' as const },
    ]) {
      await expect(assignmentCreateTool.handler({ ...ARGS, ...extra }, CTX)).rejects.toMatchObject({
        kind: 'invalid_params',
      });
    }
    await expect(
      assignmentCreateTool.handler({ ...ARGS, type: 'REPO', repository_id: 'repo-1' }, CTX)
    ).rejects.toMatchObject({ kind: 'invalid_params' });
    // A REPO assignment still needs its repository.
    await expect(
      assignmentCreateTool.handler(
        { classroom: 'org/winter-2025', module_id: 'mod-1', title: 'Lab' },
        CTX
      )
    ).rejects.toMatchObject({ kind: 'invalid_params' });
    expect(mocks.assignmentCreateInClassroom).not.toHaveBeenCalled();
    expect(mocks.assignmentCreate).not.toHaveBeenCalled();
  });
});

describe('assignment_delete', () => {
  const ARGS = { classroom: 'org/winter-2025', assignment_id: 'asg-1' };

  it('deletes a file upload assignment (no repository) and counts its submissions', async () => {
    resetPrismaStub();
    setPrismaRows({ assignmentSubmission: { count: 2 } });
    mocks.assignmentFindById.mockResolvedValue({
      id: 'asg-1',
      title: 'Essay 1',
      type: 'SUBMISSION',
      module: { classroom_id: 'class-1' },
      repository: null,
    });

    const payload = parse(await assignmentDeleteTool.handler(ARGS, CTX));
    expect(payload.success).toBe(true);
    expect(payload.submissions_deleted).toBe(2);
    expect(mocks.assignmentDeleteById).toHaveBeenCalledWith('asg-1');
    // Counted inside the classroom.
    expect(prismaCallsFor('assignmentSubmission', 'count')[0]).toMatchObject({
      args: { where: { assignment_id: 'asg-1', classroom_id: 'class-1' } },
    });
  });

  it('answers a file upload assignment of another classroom as missing', async () => {
    mocks.assignmentFindById.mockResolvedValue({
      id: 'asg-1',
      title: 'Essay 1',
      type: 'SUBMISSION',
      module: { classroom_id: 'OTHER-class' },
      repository: null,
    });
    await expect(assignmentDeleteTool.handler(ARGS, CTX)).rejects.toMatchObject({
      kind: 'not_found',
    });
    expect(mocks.assignmentDeleteById).not.toHaveBeenCalled();
  });

  it('deletes an in-classroom assignment and audits DELETE with a blast count', async () => {
    mocks.assignmentFindById.mockResolvedValue({
      id: 'asg-1',
      title: 'Lab 3',
      repository: { classroom_id: 'class-1' },
      git_repo_assignments: [{ id: 's1' }, { id: 's2' }, { id: 's3' }],
    });

    const payload = parse(await assignmentDeleteTool.handler(ARGS, CTX));
    expect(payload.success).toBe(true);
    expect(payload.submissions_deleted).toBe(3);
    expect(mocks.assignmentDeleteById).toHaveBeenCalledWith('asg-1');
    const audit = mocks.auditCreate.mock.calls[0][0] as {
      action: string;
      data: { submissions_deleted: number };
    };
    expect(audit.action).toBe('DELETE');
    expect(audit.data.submissions_deleted).toBe(3);
  });

  it('refuses an assignment in another classroom (S1) and never deletes', async () => {
    mocks.assignmentFindById.mockResolvedValue({
      id: 'asg-1',
      title: 'Lab 3',
      repository: { classroom_id: 'OTHER-class' },
      git_repo_assignments: [],
    });

    await expect(assignmentDeleteTool.handler(ARGS, CTX)).rejects.toMatchObject({
      kind: 'not_found',
    });
    expect(mocks.assignmentDeleteById).not.toHaveBeenCalled();
  });
});

describe('assignment_update: grader_deadline and release_at', () => {
  const ARGS = { classroom: 'org/winter-2025', assignment_id: 'asg-1' };
  const GRADER = '2026-07-27T23:59:00-04:00';
  const RELEASE = '2026-07-06T09:00:00-04:00';

  beforeEach(() => {
    mocks.assignmentFindById.mockResolvedValue({
      id: 'asg-1',
      title: 'Lab 3',
      type: 'REPO',
      module_id: 'mod-1',
      module: { id: 'mod-1', title: 'Week 1', classroom_id: 'class-1' },
      repository: { classroom_id: 'class-1' },
    });
    // Echo the write back the way Prisma would.
    mocks.assignmentUpdate.mockImplementation(
      async (id: string, data: Record<string, unknown>) => ({
        id,
        title: 'Lab 3',
        student_deadline: new Date('2026-07-20T23:59:00-04:00'),
        weight: 50,
        grades_released: false,
        grader_deadline: null,
        release_at: null,
        ...data,
      })
    );
    // Not an OWNER unless a case says so.
    mocks.membershipFindByClassroomAndUser.mockResolvedValue(null);
  });

  it.each([
    ['grader_deadline', GRADER],
    ['release_at', RELEASE],
  ] as const)('OWNER sets %s through the notifying update path', async (field, value) => {
    const payload = parse(await assignmentUpdateTool.handler({ ...ARGS, [field]: value }, CTX));

    // The same service call the other fields use (notifyAfterUpdate runs there),
    // with an explicit Date and nothing else from the request.
    expect(mocks.assignmentUpdate).toHaveBeenCalledTimes(1);
    expect(mocks.assignmentUpdate).toHaveBeenCalledWith('asg-1', { [field]: new Date(value) });
    expect(payload.success).toBe(true);
    expect(payload.assignment[field]).toBe(new Date(value).toISOString());

    const audit = mocks.auditCreate.mock.calls[0][0] as {
      resource_type: string;
      resource_id: string;
      action: string;
      data: { tool: string; fields: string[] };
    };
    expect(audit).toMatchObject({
      resource_type: 'ASSIGNMENT',
      resource_id: 'asg-1',
      action: 'UPDATE',
      data: {
        tool: 'assignment_update',
        fields: [field],
        values: { [field]: new Date(value).toISOString() },
      },
    });
  });

  it('sets both together, audits both fields, and returns the full shape', async () => {
    const payload = parse(
      await assignmentUpdateTool.handler(
        { ...ARGS, grader_deadline: GRADER, release_at: RELEASE },
        CTX
      )
    );

    expect(mocks.assignmentUpdate).toHaveBeenCalledWith('asg-1', {
      grader_deadline: new Date(GRADER),
      release_at: new Date(RELEASE),
    });
    expect(payload).toEqual({
      success: true,
      assignment: {
        id: 'asg-1',
        title: 'Lab 3',
        url: ASG_URL,
        module_id: 'mod-1',
        module_title: 'Week 1',
        student_deadline: new Date('2026-07-20T23:59:00-04:00').toISOString(),
        weight: 50,
        grades_released: false,
        grader_deadline: new Date(GRADER).toISOString(),
        release_at: new Date(RELEASE).toISOString(),
      },
      // release_at moved on a repo assignment: the release into student repos ran.
      opened_in_repos: 0,
      release_note: 'No existing student repository is missing it.',
    });
    const audit = mocks.auditCreate.mock.calls[0][0] as { data: unknown };
    expect(audit.data).toEqual({
      tool: 'assignment_update',
      via: 'mcp',
      client_id: 'c',
      fields: ['grader_deadline', 'release_at'],
      values: {
        grader_deadline: new Date(GRADER).toISOString(),
        release_at: new Date(RELEASE).toISOString(),
      },
      value: expect.any(String),
      // The values the write replaced.
      previous: { grader_deadline: null, release_at: null },
      opened_in_repos: 0,
    });
    // `value`: a digest of what was written.
    const data = audit.data as { values: unknown; value: string };
    expect(data.value).toBe(JSON.stringify(data.values));
  });

  it('clears both dates with null, as the web edit form does', async () => {
    mocks.assignmentPrevious.mockResolvedValue({
      ...BEFORE,
      grader_deadline: new Date(GRADER),
      release_at: new Date(RELEASE),
    });
    const payload = parse(
      await assignmentUpdateTool.handler({ ...ARGS, grader_deadline: null, release_at: null }, CTX)
    );

    expect(mocks.assignmentUpdate).toHaveBeenCalledWith('asg-1', {
      grader_deadline: null,
      release_at: null,
    });
    expect(payload.assignment.grader_deadline).toBeNull();
    expect(payload.assignment.release_at).toBeNull();
    const audit = mocks.auditCreate.mock.calls[0][0] as { data: unknown };
    expect(audit.data).toEqual({
      tool: 'assignment_update',
      via: 'mcp',
      client_id: 'c',
      fields: ['grader_deadline', 'release_at'],
      values: { grader_deadline: null, release_at: null },
      value: expect.any(String),
      previous: {
        grader_deadline: new Date(GRADER).toISOString(),
        release_at: new Date(RELEASE).toISOString(),
      },
      opened_in_repos: 0,
    });
  });

  it('records only the fields whose stored value changed, and no row when none did', async () => {
    // The deadline is the one already stored; the weight is new.
    await assignmentUpdateTool.handler(
      { ...ARGS, student_deadline: '2026-07-20T23:59:00-04:00', weight: 40 },
      CTX
    );
    expect(mocks.auditCreate).toHaveBeenCalledTimes(1);
    expect(mocks.auditCreate.mock.calls[0][0].data).toMatchObject({
      fields: ['weight'],
      values: { weight: 40 },
      previous: { weight: 50 },
    });

    mocks.auditCreate.mockClear();
    // Every value the same as stored: the write runs, the answer is the same,
    // no row.
    const payload = parse(
      await assignmentUpdateTool.handler(
        { ...ARGS, student_deadline: '2026-07-20T23:59:00-04:00', weight: 50, title: 'Lab 3' },
        CTX
      )
    );
    expect(mocks.assignmentUpdate).toHaveBeenLastCalledWith('asg-1', {
      title: 'Lab 3',
      student_deadline: new Date('2026-07-20T23:59:00-04:00'),
      weight: 50,
    });
    expect(payload.success).toBe(true);
    expect(payload.assignment).toMatchObject({ title: 'Lab 3', weight: 50 });
    expect(mocks.auditCreate).not.toHaveBeenCalled();
  });

  it('records the new value of every changed field, not only the dates', async () => {
    await assignmentUpdateTool.handler(
      {
        ...ARGS,
        student_deadline: '2026-07-21T23:59:00-04:00',
        weight: 40,
        grades_released: true,
        release_at: RELEASE,
      },
      CTX
    );
    const audit = mocks.auditCreate.mock.calls[0][0] as { data: unknown };
    expect(audit.data).toEqual({
      tool: 'assignment_update',
      via: 'mcp',
      client_id: 'c',
      fields: ['student_deadline', 'weight', 'release_at'],
      values: {
        student_deadline: new Date('2026-07-21T23:59:00-04:00').toISOString(),
        weight: 40,
        release_at: new Date(RELEASE).toISOString(),
      },
      value: expect.any(String),
      previous: {
        student_deadline: new Date('2026-07-20T23:59:00-04:00').toISOString(),
        weight: 50,
        release_at: null,
      },
      opened_in_repos: 0,
    });
    // One write for every field, grades_released included: never half applied.
    expect(mocks.assignmentUpdate).toHaveBeenCalledExactlyOnceWith('asg-1', {
      student_deadline: new Date('2026-07-21T23:59:00-04:00'),
      weight: 40,
      grades_released: true,
      release_at: new Date(RELEASE),
    });
    // grades_released's row: the release service's builder, from that write's
    // previous and updated values (the web's row), after the write.
    expect(mocks.recordGradesReleased).toHaveBeenCalledExactlyOnceWith({
      assignmentId: 'asg-1',
      classroomId: 'class-1',
      previous: BEFORE,
      updated: expect.objectContaining({ id: 'asg-1', grades_released: true }),
      emailStudents: true,
      actor: {
        userId: 'owner-1',
        role: 'OWNER',
        tool: 'assignment_update',
        impersonatedBy: null,
        clientId: 'c',
        via: 'mcp',
      },
    });
    expect(mocks.recordGradesReleased.mock.invocationCallOrder[0]).toBeGreaterThan(
      mocks.assignmentUpdate.mock.invocationCallOrder[0]
    );
  });

  it('grades_released alone: one write, the release row only, no tool row; its miss is audit_incomplete', async () => {
    mocks.recordGradesReleased.mockResolvedValue({
      changed: true,
      audit: { written: 0, missed: 1 },
    });
    const ctx = { ...CTX } as ToolContext;

    const payload = parse(
      await assignmentUpdateTool.handler({ ...ARGS, grades_released: true }, ctx)
    );

    expect(mocks.assignmentUpdate).toHaveBeenCalledExactlyOnceWith('asg-1', {
      grades_released: true,
    });
    expect(mocks.recordGradesReleased).toHaveBeenCalledTimes(1);
    expect(mocks.auditCreate).not.toHaveBeenCalled();
    expect(payload.assignment.grades_released).toBe(true);
    expect(ctx.auditIncomplete).toBe(true);
  });

  it.each([
    ['grader_deadline', GRADER],
    ['release_at', RELEASE],
    ['grader_deadline', null],
    ['release_at', null],
  ] as const)(
    'refuses a TEACHER setting %s (%s): the web route is OWNER only',
    async (field, value) => {
      await expect(
        assignmentUpdateTool.handler({ ...ARGS, [field]: value }, TEACHER_CTX)
      ).rejects.toMatchObject({ kind: 'forbidden' });

      expect(mocks.membershipFindByClassroomAndUser).toHaveBeenCalledWith('class-1', 'teacher-1', [
        'OWNER',
      ]);
      expect(mocks.assignmentUpdate).not.toHaveBeenCalled();
      expect(mocks.auditCreate).not.toHaveBeenCalled();
    }
  );

  it('refuses a mixed TEACHER update without applying the teacher-tier field', async () => {
    await expect(
      assignmentUpdateTool.handler(
        { ...ARGS, student_deadline: '2026-07-21T23:59:00-04:00', release_at: RELEASE },
        TEACHER_CTX
      )
    ).rejects.toMatchObject({ kind: 'forbidden', message: expect.stringMatching(/release_at/) });
    expect(mocks.assignmentUpdate).not.toHaveBeenCalled();
  });

  it('lets a TEACHER who also holds OWNER set the dates', async () => {
    mocks.membershipFindByClassroomAndUser.mockResolvedValue({ id: 'm-3', role: 'OWNER' });
    await assignmentUpdateTool.handler({ ...ARGS, release_at: RELEASE }, TEACHER_CTX);
    expect(mocks.assignmentUpdate).toHaveBeenCalledWith('asg-1', { release_at: new Date(RELEASE) });
  });

  it('refuses an assignment in another classroom before any write', async () => {
    mocks.assignmentFindById.mockResolvedValue({
      id: 'asg-1',
      title: 'Lab 3',
      type: 'REPO',
      module_id: 'mod-9',
      module: { id: 'mod-9', title: 'Elsewhere', classroom_id: 'OTHER-class' },
      repository: { classroom_id: 'OTHER-class' },
    });
    await expect(
      assignmentUpdateTool.handler({ ...ARGS, release_at: RELEASE }, CTX)
    ).rejects.toMatchObject({ kind: 'not_found' });
    expect(mocks.assignmentUpdate).not.toHaveBeenCalled();
  });

  it('names the new fields when nothing is provided', async () => {
    await expect(assignmentUpdateTool.handler(ARGS, CTX)).rejects.toMatchObject({
      kind: 'invalid_params',
      message: expect.stringMatching(/grader_deadline, release_at/),
    });
  });

  it('accepts an offset datetime or null and rejects anything else in the schema', () => {
    const schema = z.object(assignmentUpdateTool.inputSchema);
    const base = { classroom: 'org/w26', assignment_id: '00000000-0000-4000-8000-000000000001' };
    for (const field of ['grader_deadline', 'release_at']) {
      expect(schema.safeParse({ ...base, [field]: GRADER }).success).toBe(true);
      expect(schema.safeParse({ ...base, [field]: '2026-07-27T23:59:00Z' }).success).toBe(true);
      expect(schema.safeParse({ ...base, [field]: null }).success).toBe(true);
      expect(schema.safeParse({ ...base, [field]: 'next friday' }).success).toBe(false);
      expect(schema.safeParse({ ...base, [field]: '2026-07-27' }).success).toBe(false);
      expect(schema.safeParse({ ...base, [field]: 1785196740000 }).success).toBe(false);
    }
  });

  it('keeps the description under the 1,500-byte connector limit', () => {
    expect(new TextEncoder().encode(assignmentUpdateTool.description).length).toBeLessThan(1500);
  });
});

describe('assignment_update: module_id (moving an assignment to another module)', () => {
  const ARGS = { classroom: 'org/winter-2025', assignment_id: 'asg-1' };
  const NOW = {
    id: 'asg-1',
    title: 'Lab 3',
    type: 'REPO',
    module_id: 'mod-1',
    module: { id: 'mod-1', title: 'Week 1', classroom_id: 'class-1' },
    repository: { classroom_id: 'class-1' },
    student_deadline: new Date('2026-07-20T23:59:00-04:00'),
    weight: 50,
    grades_released: false,
    grader_deadline: null,
    release_at: null,
  };
  const TARGET = { id: 'mod-2', title: 'Week 2', classroom_id: 'class-1' };
  const auditData = (call = 0) =>
    (mocks.auditCreate.mock.calls[call][0] as { data: Record<string, unknown> }).data;

  beforeEach(() => {
    mocks.assignmentFindById.mockResolvedValue(NOW);
    mocks.moduleFindById.mockResolvedValue(TARGET);
    mocks.assignmentMoveToModuleEnd.mockResolvedValue({ moved: true, fromModuleId: 'mod-1' });
    mocks.assignmentUpdate.mockImplementation(
      async (id: string, data: Record<string, unknown>) => ({ ...NOW, id, ...data })
    );
    mocks.quizzesVisible.mockResolvedValue(true);
    mocks.membershipFindByClassroomAndUser.mockResolvedValue(null);
  });

  it('moves through assignment.moveToModuleEnd, scoped to the authorized classroom', async () => {
    const payload = parse(await assignmentUpdateTool.handler({ ...ARGS, module_id: 'mod-2' }, CTX));

    // The transactional move service with the AUTHORIZED classroom id. Never a
    // bare column write: that would leave `position` stale in both modules.
    expect(mocks.moduleFindById).toHaveBeenCalledWith('mod-2');
    expect(mocks.assignmentMoveToModuleEnd).toHaveBeenCalledTimes(1);
    expect(mocks.assignmentMoveToModuleEnd).toHaveBeenCalledWith('asg-1', 'mod-2', 'class-1');
    expect(mocks.assignmentUpdate).not.toHaveBeenCalled();

    expect(payload).toEqual({
      success: true,
      assignment: {
        id: 'asg-1',
        title: 'Lab 3',
        url: ASG_URL,
        module_id: 'mod-2',
        module_title: 'Week 2',
        student_deadline: NOW.student_deadline.toISOString(),
        weight: 50,
        grades_released: false,
        grader_deadline: null,
        release_at: null,
      },
      moved_from_module_id: 'mod-1',
    });
  });

  it('audits the move with where it came from and where it went', async () => {
    await assignmentUpdateTool.handler({ ...ARGS, module_id: 'mod-2' }, CTX);

    expect(mocks.auditCreate).toHaveBeenCalledTimes(1);
    expect(mocks.auditCreate.mock.calls[0][0]).toMatchObject({
      resource_type: 'ASSIGNMENT',
      resource_id: 'asg-1',
      action: 'UPDATE',
      data: {
        tool: 'assignment_update',
        fields: ['module_id'],
        values: { module_id: 'mod-2' },
        from_module_id: 'mod-1',
        // Both ends of the move.
        value: JSON.stringify({ module_id: 'mod-2', from_module_id: 'mod-1' }),
      },
    });
  });

  it('moves and edits in one call, auditing each write as soon as it lands', async () => {
    const payload = parse(
      await assignmentUpdateTool.handler({ ...ARGS, module_id: 'mod-2', weight: 40 }, CTX)
    );

    // module_id never reaches the column write.
    expect(mocks.assignmentUpdate).toHaveBeenCalledWith('asg-1', { weight: 40 });
    expect(payload.assignment).toMatchObject({ module_id: 'mod-2', weight: 40 });

    // move → its audit row → field update → its audit row.
    const order = (mock: { mock: { invocationCallOrder: number[] } }, call = 0) =>
      mock.mock.invocationCallOrder[call];
    expect(order(mocks.assignmentMoveToModuleEnd)).toBeLessThan(order(mocks.auditCreate, 0));
    expect(order(mocks.auditCreate, 0)).toBeLessThan(order(mocks.assignmentUpdate));
    expect(order(mocks.assignmentUpdate)).toBeLessThan(order(mocks.auditCreate, 1));
    expect(auditData(0)).toMatchObject({ fields: ['module_id'], from_module_id: 'mod-1' });
    expect(auditData(1)).toEqual({
      tool: 'assignment_update',
      via: 'mcp',
      client_id: 'c',
      fields: ['weight'],
      values: { weight: 40 },
      value: JSON.stringify({ weight: 40 }),
      previous: { weight: 50 },
    });
  });

  it('leaves the move on record when the field edit after it fails', async () => {
    mocks.assignmentUpdate.mockRejectedValue(new Error('connection lost'));

    await expect(
      assignmentUpdateTool.handler({ ...ARGS, module_id: 'mod-2', weight: 40 }, CTX)
    ).rejects.toThrow('connection lost');

    // The move committed, so its row is already written: a retry (which finds
    // the assignment in mod-2 and moves nothing) leaves no unaudited change.
    expect(mocks.auditCreate).toHaveBeenCalledTimes(1);
    expect(auditData(0)).toMatchObject({ fields: ['module_id'], from_module_id: 'mod-1' });
  });

  it.each([
    ['in another classroom', { ...TARGET, classroom_id: 'OTHER-class' }],
    ['that does not exist', null],
  ])('refuses a target module %s (S1) before any write', async (_label, module) => {
    mocks.moduleFindById.mockResolvedValue(module);

    const error = await assignmentUpdateTool
      .handler({ ...ARGS, module_id: 'mod-2', weight: 40 }, CTX)
      .catch(e => e);

    // The same uniform refusal either way, naming nothing about the module.
    expect(error).toMatchObject({
      kind: 'not_found',
      message: 'Module not found in this classroom',
    });
    expect(mocks.assignmentMoveToModuleEnd).not.toHaveBeenCalled();
    expect(mocks.assignmentUpdate).not.toHaveBeenCalled();
    expect(mocks.auditCreate).not.toHaveBeenCalled();
  });

  it('refuses a TEACHER: moving is the OWNER-only Modules page action', async () => {
    await expect(
      assignmentUpdateTool.handler({ ...ARGS, module_id: 'mod-2' }, TEACHER_CTX)
    ).rejects.toMatchObject({ kind: 'forbidden', message: expect.stringMatching(/module_id/) });

    // The assignment is read (its type decides the tier); the target module
    // is not, and nothing is written.
    expect(mocks.moduleFindById).not.toHaveBeenCalled();
    expect(mocks.assignmentMoveToModuleEnd).not.toHaveBeenCalled();
    expect(mocks.auditCreate).not.toHaveBeenCalled();
  });

  it('refuses a TEACHER naming even the module it is already in', async () => {
    await expect(
      assignmentUpdateTool.handler({ ...ARGS, module_id: 'mod-1' }, TEACHER_CTX)
    ).rejects.toMatchObject({ kind: 'forbidden' });
  });

  it('refuses a TEACHER’s mixed call without applying the teacher-tier field', async () => {
    await expect(
      assignmentUpdateTool.handler(
        { ...ARGS, student_deadline: '2026-07-21T23:59:00-04:00', module_id: 'mod-2' },
        TEACHER_CTX
      )
    ).rejects.toMatchObject({ kind: 'forbidden' });
    expect(mocks.assignmentMoveToModuleEnd).not.toHaveBeenCalled();
    expect(mocks.assignmentUpdate).not.toHaveBeenCalled();
  });

  it('treats the module it is already in as no move: nothing written, nothing audited', async () => {
    const payload = parse(await assignmentUpdateTool.handler({ ...ARGS, module_id: 'mod-1' }, CTX));

    // A retried move is a success, and its position in the module is left alone.
    expect(payload.success).toBe(true);
    expect(payload.assignment).toMatchObject({ module_id: 'mod-1', module_title: 'Week 1' });
    expect(payload).not.toHaveProperty('moved_from_module_id');
    expect(mocks.moduleFindById).not.toHaveBeenCalled();
    expect(mocks.assignmentMoveToModuleEnd).not.toHaveBeenCalled();
    expect(mocks.assignmentUpdate).not.toHaveBeenCalled();
    expect(mocks.auditCreate).not.toHaveBeenCalled();
  });

  it('audits only what changed when the module is the current one and a field is not', async () => {
    await assignmentUpdateTool.handler({ ...ARGS, module_id: 'mod-1', weight: 40 }, CTX);

    expect(mocks.assignmentMoveToModuleEnd).not.toHaveBeenCalled();
    expect(mocks.assignmentUpdate).toHaveBeenCalledWith('asg-1', { weight: 40 });
    expect(mocks.auditCreate).toHaveBeenCalledTimes(1);
    expect(auditData()).toMatchObject({ fields: ['weight'], values: { weight: 40 } });
    expect(auditData()).not.toHaveProperty('from_module_id');
  });

  it('records nothing when another request moved it there first', async () => {
    mocks.assignmentMoveToModuleEnd.mockResolvedValue({ moved: false, fromModuleId: 'mod-1' });

    const payload = parse(await assignmentUpdateTool.handler({ ...ARGS, module_id: 'mod-2' }, CTX));

    expect(payload.assignment.module_id).toBe('mod-2');
    expect(payload).not.toHaveProperty('moved_from_module_id');
    expect(mocks.auditCreate).not.toHaveBeenCalled();
  });

  it('moves a FORM assignment, which has no repository to resolve it through', async () => {
    mocks.assignmentFindById.mockResolvedValue({ ...NOW, type: 'FORM', repository: null });

    const payload = parse(await assignmentUpdateTool.handler({ ...ARGS, module_id: 'mod-2' }, CTX));

    expect(payload.assignment.module_id).toBe('mod-2');
    expect(mocks.assignmentMoveToModuleEnd).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['OWNER', CTX],
    ['TEACHER', TEACHER_CTX],
  ] as const)(
    'refuses to move a QUIZ assignment for the %s and points at quiz_update',
    async (_role, ctx) => {
      mocks.assignmentFindById.mockResolvedValue({ ...NOW, type: 'QUIZ', repository: null });

      const error = await assignmentUpdateTool
        .handler({ ...ARGS, module_id: 'mod-2' }, ctx)
        .catch(e => e);

      expect(error).toMatchObject({ kind: 'invalid_params' });
      expect(error.message).toMatch(/quiz_update module_id/);
      expect(mocks.assignmentMoveToModuleEnd).not.toHaveBeenCalled();
      expect(mocks.assignmentUpdate).not.toHaveBeenCalled();
      expect(mocks.auditCreate).not.toHaveBeenCalled();
    }
  );

  it.each(['QUIZ', 'FORM'])(
    'refuses a %s assignment whose MODULE is in another classroom (its only scope chain)',
    async type => {
      // No repository to fall back on: the module check is the whole boundary.
      mocks.assignmentFindById.mockResolvedValue({
        ...NOW,
        type,
        repository: null,
        module_id: 'mod-9',
        module: { id: 'mod-9', title: 'Elsewhere', classroom_id: 'OTHER-class' },
      });

      for (const args of [{ module_id: 'mod-2' }, { weight: 40 }]) {
        await expect(assignmentUpdateTool.handler({ ...ARGS, ...args }, CTX)).rejects.toMatchObject(
          {
            kind: 'not_found',
            message: 'Assignment not found in this classroom',
          }
        );
      }
      expect(mocks.assignmentMoveToModuleEnd).not.toHaveBeenCalled();
      expect(mocks.assignmentUpdate).not.toHaveBeenCalled();
      expect(mocks.auditCreate).not.toHaveBeenCalled();
    }
  );

  it('does not name a quiz assignment where the classroom shows no quizzes', async () => {
    mocks.assignmentFindById.mockResolvedValue({ ...NOW, type: 'QUIZ', repository: null });
    mocks.quizzesVisible.mockResolvedValue(false);

    const error = await assignmentUpdateTool
      .handler({ ...ARGS, module_id: 'mod-2' }, CTX)
      .catch(e => e);

    // Indistinguishable from an id that does not exist: list_modules lists no
    // quiz row there, so no tool may confirm one.
    expect(error).toMatchObject({
      kind: 'not_found',
      message: 'Assignment not found in this classroom',
    });
    expect(mocks.quizzesVisible).toHaveBeenCalledWith('class-1');
    expect(mocks.assignmentMoveToModuleEnd).not.toHaveBeenCalled();
    expect(mocks.auditCreate).not.toHaveBeenCalled();
  });

  it('asks about quizzes for a QUIZ assignment only', async () => {
    await assignmentUpdateTool.handler({ ...ARGS, module_id: 'mod-2' }, CTX);
    expect(mocks.quizzesVisible).not.toHaveBeenCalled();
  });

  it('refuses an assignment whose repository is in another classroom than its module', async () => {
    mocks.assignmentFindById.mockResolvedValue({
      ...NOW,
      repository: { classroom_id: 'OTHER-class' },
    });

    await expect(
      assignmentUpdateTool.handler({ ...ARGS, module_id: 'mod-2' }, CTX)
    ).rejects.toMatchObject({ kind: 'not_found' });
    expect(mocks.assignmentMoveToModuleEnd).not.toHaveBeenCalled();
  });

  it.each([
    ['Module not found in classroom', 'not_found', 'Module not found in this classroom'],
    ['Assignment not found in classroom', 'not_found', 'Assignment not found in this classroom'],
  ])(
    'translates the service’s own re-check (%s) into the uniform refusal',
    async (thrown, kind, message) => {
      // Deleted between the handler's check and the transaction's.
      mocks.assignmentMoveToModuleEnd.mockRejectedValue(new Error(thrown));

      await expect(
        assignmentUpdateTool.handler({ ...ARGS, module_id: 'mod-2', weight: 40 }, CTX)
      ).rejects.toMatchObject({ kind, message });
      expect(mocks.assignmentUpdate).not.toHaveBeenCalled();
      expect(mocks.auditCreate).not.toHaveBeenCalled();
    }
  );

  it('reports the same assignment moved elsewhere at the same instant as a retry', async () => {
    // The service throws this BEFORE writing anything, so there is nothing to
    // audit and a retry sees the real state.
    mocks.assignmentMoveToModuleEnd.mockRejectedValue(new Error('Assignment moved concurrently'));

    const error = await assignmentUpdateTool
      .handler({ ...ARGS, module_id: 'mod-2', weight: 40 }, CTX)
      .catch(e => e);

    expect(error).toMatchObject({ kind: 'internal', message: expect.stringMatching(/retry/) });
    expect(mocks.assignmentUpdate).not.toHaveBeenCalled();
    expect(mocks.auditCreate).not.toHaveBeenCalled();
  });

  it('does not swallow an unexpected move failure', async () => {
    mocks.assignmentMoveToModuleEnd.mockRejectedValue(new Error('connection lost'));

    await expect(
      assignmentUpdateTool.handler({ ...ARGS, module_id: 'mod-2' }, CTX)
    ).rejects.toThrow('connection lost');
    expect(mocks.auditCreate).not.toHaveBeenCalled();
  });

  it('declares module_id as an optional uuid and names it when nothing is provided', async () => {
    const schema = z.object(assignmentUpdateTool.inputSchema);
    const base = { classroom: 'org/w26', assignment_id: '00000000-0000-4000-8000-000000000001' };
    expect(schema.safeParse(base).success).toBe(true);
    expect(
      schema.safeParse({ ...base, module_id: '00000000-0000-4000-8000-000000000002' }).success
    ).toBe(true);
    expect(schema.safeParse({ ...base, module_id: 'week-2' }).success).toBe(false);
    // An assignment always has a module: there is no clearing it.
    expect(schema.safeParse({ ...base, module_id: null }).success).toBe(false);

    await expect(assignmentUpdateTool.handler(ARGS, CTX)).rejects.toMatchObject({
      kind: 'invalid_params',
      message: expect.stringMatching(/module_id/),
    });
  });

  it('says in the description that module_id is how an assignment is placed in a module', () => {
    expect(assignmentUpdateTool.description).toMatch(/module_id MOVES the assignment/);
    expect(assignmentUpdateTool.description).toMatch(/list_modules/);
  });
});

describe('assignment_update: email_students (a release without the email)', () => {
  const ARGS = { classroom: 'org/winter-2025', assignment_id: 'asg-1' };

  beforeEach(() => {
    mocks.assignmentFindById.mockResolvedValue({
      id: 'asg-1',
      title: 'Lab 3',
      type: 'REPO',
      module_id: 'mod-1',
      module: { id: 'mod-1', title: 'Week 1', classroom_id: 'class-1' },
      repository: { classroom_id: 'class-1' },
    });
    mocks.assignmentUpdate.mockImplementation(
      async (id: string, data: Record<string, unknown>) => ({
        id,
        ...BEFORE,
        ...data,
      })
    );
    mocks.membershipFindByClassroomAndUser.mockResolvedValue(null);
  });

  it('without it, a release emails as before', async () => {
    await assignmentUpdateTool.handler({ ...ARGS, grades_released: true }, CTX);

    expect(mocks.updateOptions).toHaveBeenCalledWith({ emailGradedStudents: true });
    expect(mocks.recordGradesReleased).toHaveBeenCalledWith(
      expect.objectContaining({ emailStudents: true })
    );
  });

  it.each([
    ['OWNER', CTX],
    ['TEACHER', TEACHER_CTX],
  ] as const)(
    '%s releases without the email: the same one write, the row says so',
    async (_r, ctx) => {
      const payload = parse(
        await assignmentUpdateTool.handler(
          { ...ARGS, grades_released: true, email_students: false },
          ctx
        )
      );

      expect(payload.assignment.grades_released).toBe(true);
      // Not a column: the write is grades_released alone.
      expect(mocks.assignmentUpdate).toHaveBeenCalledExactlyOnceWith('asg-1', {
        grades_released: true,
      });
      expect(mocks.updateOptions).toHaveBeenCalledWith({ emailGradedStudents: false });
      expect(mocks.recordGradesReleased).toHaveBeenCalledWith(
        expect.objectContaining({ emailStudents: false })
      );
      expect(mocks.auditCreate).not.toHaveBeenCalled();
    }
  );

  it.each([
    ['alone', { email_students: false }],
    ['with grades_released false', { grades_released: false, email_students: false }],
    [
      'true with a deadline only',
      { student_deadline: '2026-07-21T23:59:00-04:00', email_students: true },
    ],
  ])('refuses email_students %s, before reading or writing anything', async (_case, args) => {
    await expect(assignmentUpdateTool.handler({ ...ARGS, ...args }, CTX)).rejects.toMatchObject({
      kind: 'invalid_params',
      message: 'email_students applies to a grades release: pass it with grades_released true',
    });
    expect(mocks.assignmentFindById).not.toHaveBeenCalled();
    expect(mocks.assignmentUpdate).not.toHaveBeenCalled();
  });

  it('a TEACHER on a form assignment is refused as grades_released is', async () => {
    mocks.assignmentFindById.mockResolvedValue({
      id: 'asg-1',
      title: 'Survey',
      type: 'FORM',
      form_id: 'f-1',
      module_id: 'mod-1',
      module: { id: 'mod-1', title: 'Week 1', classroom_id: 'class-1' },
      repository: null,
    });

    await expect(
      assignmentUpdateTool.handler(
        { ...ARGS, grades_released: true, email_students: false },
        TEACHER_CTX
      )
    ).rejects.toMatchObject({ kind: 'forbidden' });
    expect(mocks.assignmentUpdate).not.toHaveBeenCalled();
  });

  it('is refused on a quiz as grades_released is', async () => {
    mocks.assignmentFindById.mockResolvedValue({
      id: 'asg-1',
      title: 'Quiz 1',
      type: 'QUIZ',
      quiz_id: 'q-1',
      module_id: 'mod-1',
      module: { id: 'mod-1', title: 'Week 1', classroom_id: 'class-1' },
      repository: null,
    });
    mocks.quizzesVisible.mockResolvedValue(true);

    await expect(
      assignmentUpdateTool.handler({ ...ARGS, grades_released: true, email_students: false }, CTX)
    ).rejects.toMatchObject({ kind: 'invalid_params' });
    expect(mocks.assignmentUpdate).not.toHaveBeenCalled();
  });

  it('the schema takes it as a boolean only', () => {
    const schema = z.object(assignmentUpdateTool.inputSchema);
    expect(schema.safeParse({ ...ARGS, grades_released: true, email_students: 'no' }).success).toBe(
      false
    );
  });
});

describe('assignment_update: grades_released on a quiz or form assignment', () => {
  const ARGS = { classroom: 'org/winter-2025', assignment_id: 'asg-q', grades_released: true };
  const QUIZ_ASSIGNMENT = {
    id: 'asg-q',
    title: 'Quiz 1',
    type: 'QUIZ',
    module_id: 'mod-1',
    module: { id: 'mod-1', title: 'Week 1', classroom_id: 'class-1' },
    repository: null,
    student_deadline: null,
    weight: 100,
    grades_released: false,
    grader_deadline: null,
    release_at: null,
  };

  beforeEach(() => {
    mocks.assignmentFindById.mockResolvedValue(QUIZ_ASSIGNMENT);
    mocks.quizzesVisible.mockResolvedValue(true);
    mocks.membershipFindByClassroomAndUser.mockResolvedValue(null);
    mocks.assignmentUpdate.mockImplementation(
      async (id: string, data: Record<string, unknown>) => ({ ...QUIZ_ASSIGNMENT, id, ...data })
    );
  });

  it('refuses it on a QUIZ assignment for every role: a quiz shows its score at once', async () => {
    for (const ctx of [CTX, TEACHER_CTX]) {
      await expect(assignmentUpdateTool.handler(ARGS, ctx)).rejects.toMatchObject({
        kind: 'invalid_params',
        message:
          'A quiz shows its score as soon as an attempt completes: grades_released does not apply',
      });
    }
    expect(mocks.assignmentUpdate).not.toHaveBeenCalled();
    expect(mocks.auditCreate).not.toHaveBeenCalled();
  });

  it('refuses a TEACHER on a FORM assignment: the web’s teacher route only reaches repository assignments', async () => {
    mocks.assignmentFindById.mockResolvedValue({ ...QUIZ_ASSIGNMENT, type: 'FORM' });
    await expect(assignmentUpdateTool.handler(ARGS, TEACHER_CTX)).rejects.toMatchObject({
      kind: 'forbidden',
      message: 'Only the classroom owner can update grades_released on a form assignment',
    });
    expect(mocks.assignmentUpdate).not.toHaveBeenCalled();
  });

  it('still lets a TEACHER flip it on a REPO assignment', async () => {
    mocks.assignmentFindById.mockResolvedValue({
      ...QUIZ_ASSIGNMENT,
      type: 'REPO',
      repository: { classroom_id: 'class-1' },
    });
    const payload = parse(await assignmentUpdateTool.handler(ARGS, TEACHER_CTX));
    expect(payload.assignment.grades_released).toBe(true);
  });

  it('lets the OWNER set it on a FORM assignment, as the owner’s web edit form does', async () => {
    mocks.assignmentFindById.mockResolvedValue({ ...QUIZ_ASSIGNMENT, type: 'FORM' });
    const payload = parse(await assignmentUpdateTool.handler(ARGS, CTX));
    expect(payload.assignment.grades_released).toBe(true);
    expect(mocks.assignmentUpdate).toHaveBeenCalledExactlyOnceWith('asg-q', {
      grades_released: true,
    });
    expect(mocks.recordGradesReleased).toHaveBeenCalledWith(
      expect.objectContaining({
        assignmentId: 'asg-q',
        classroomId: 'class-1',
        updated: expect.objectContaining({ grades_released: true }),
      })
    );
  });

  it('lets a TEACHER move a quiz assignment’s deadline, as the web calendar does', async () => {
    const payload = parse(
      await assignmentUpdateTool.handler(
        {
          classroom: ARGS.classroom,
          assignment_id: 'asg-q',
          student_deadline: '2026-07-21T23:59:00-04:00',
        },
        TEACHER_CTX
      )
    );
    expect(payload.assignment.student_deadline).toBe(
      new Date('2026-07-21T23:59:00-04:00').toISOString()
    );
  });
});

describe('assignment_update: the teacher tier depends on the assignment type', () => {
  const ARGS = { classroom: 'org/winter-2025', assignment_id: 'asg-1' };
  const RELEASE = '2026-07-06T09:00:00-04:00';
  const ROW = {
    id: 'asg-1',
    title: 'Row',
    module_id: 'mod-1',
    module: { id: 'mod-1', title: 'Week 1', classroom_id: 'class-1' },
    student_deadline: null,
    weight: 100,
    grades_released: false,
    grader_deadline: null,
    release_at: null,
  };
  const QUIZ_ROW = { ...ROW, type: 'QUIZ', repository: null };
  const REPO_ROW = { ...ROW, type: 'REPO', repository: { classroom_id: 'class-1' } };
  const FORM_ROW = { ...ROW, type: 'FORM', repository: null };

  beforeEach(() => {
    mocks.quizzesVisible.mockResolvedValue(true);
    mocks.moduleFindById.mockResolvedValue({
      id: 'mod-2',
      title: 'Week 2',
      classroom_id: 'class-1',
    });
    mocks.assignmentMoveToModuleEnd.mockResolvedValue({ moved: true, fromModuleId: 'mod-1' });
    // Not an OWNER unless a case says so.
    mocks.membershipFindByClassroomAndUser.mockResolvedValue(null);
    mocks.assignmentUpdate.mockImplementation(
      async (id: string, data: Record<string, unknown>) => ({ ...ROW, id, ...data })
    );
  });

  it.each([
    ['weight', 40, 40],
    ['weight', 0, 0],
    ['release_at', RELEASE, new Date(RELEASE)],
    ['release_at', null, null],
    ['closes_at', '2026-07-28T23:59:00-04:00', new Date('2026-07-28T23:59:00-04:00')],
    ['closes_at', null, null],
    ['tokens_per_hour', 3, 3],
  ] as const)('lets a TEACHER set %s (%s) on a QUIZ assignment', async (field, value, written) => {
    mocks.assignmentFindById.mockResolvedValue(QUIZ_ROW);
    // Dates stored, so clearing one is a change.
    mocks.assignmentPrevious.mockResolvedValue({
      ...BEFORE,
      release_at: new Date('2026-07-01T09:00:00-04:00'),
      closes_at: new Date('2026-07-30T23:59:00-04:00'),
    });

    const payload = parse(
      await assignmentUpdateTool.handler({ ...ARGS, [field]: value }, TEACHER_CTX)
    );

    expect(payload.success).toBe(true);
    expect(mocks.assignmentUpdate).toHaveBeenCalledWith('asg-1', { [field]: written });
    expect(mocks.auditCreate).toHaveBeenCalledTimes(1);
  });

  it('lets a TEACHER set a QUIZ assignment’s deadline, weight and opening together', async () => {
    mocks.assignmentFindById.mockResolvedValue(QUIZ_ROW);

    await assignmentUpdateTool.handler(
      { ...ARGS, student_deadline: '2026-07-21T23:59:00-04:00', weight: 15, release_at: RELEASE },
      TEACHER_CTX
    );
    expect(mocks.assignmentUpdate).toHaveBeenCalledWith('asg-1', {
      student_deadline: new Date('2026-07-21T23:59:00-04:00'),
      weight: 15,
      release_at: new Date(RELEASE),
    });
  });

  it.each([
    ['REPO', REPO_ROW],
    ['FORM', FORM_ROW],
  ] as const)(
    'refuses a TEACHER weight, release_at and tokens_per_hour on a %s assignment',
    async (_type, row) => {
      mocks.assignmentFindById.mockResolvedValue(row);

      for (const args of [{ weight: 40 }, { release_at: RELEASE }, { tokens_per_hour: 2 }]) {
        await expect(
          assignmentUpdateTool.handler({ ...ARGS, ...args }, TEACHER_CTX)
        ).rejects.toMatchObject({
          kind: 'forbidden',
          code: 'INSUFFICIENT_ROLE',
          message: `Only the classroom owner can update: ${Object.keys(args)[0]}`,
        });
      }
      expect(mocks.assignmentUpdate).not.toHaveBeenCalled();
      expect(mocks.auditCreate).not.toHaveBeenCalled();
    }
  );

  it.each([
    ['REPO', REPO_ROW],
    ['FORM', FORM_ROW],
  ] as const)('keeps module_id OWNER only on a %s assignment', async (_type, row) => {
    mocks.assignmentFindById.mockResolvedValue(row);

    await expect(
      assignmentUpdateTool.handler({ ...ARGS, module_id: 'mod-2', weight: 40 }, TEACHER_CTX)
    ).rejects.toMatchObject({ kind: 'forbidden', message: expect.stringMatching(/module_id/) });
    expect(mocks.assignmentMoveToModuleEnd).not.toHaveBeenCalled();
    expect(mocks.assignmentUpdate).not.toHaveBeenCalled();
  });

  it('sends a TEACHER moving a QUIZ assignment to quiz_update, which a teacher may use', async () => {
    mocks.assignmentFindById.mockResolvedValue(QUIZ_ROW);

    await expect(
      assignmentUpdateTool.handler({ ...ARGS, module_id: 'mod-2', weight: 40 }, TEACHER_CTX)
    ).rejects.toMatchObject({
      kind: 'invalid_params',
      message: expect.stringMatching(/quiz_update module_id/),
    });
    expect(mocks.assignmentMoveToModuleEnd).not.toHaveBeenCalled();
    expect(mocks.assignmentUpdate).not.toHaveBeenCalled();
  });

  it('keeps grader_deadline OWNER only on a QUIZ assignment', async () => {
    mocks.assignmentFindById.mockResolvedValue(QUIZ_ROW);

    await expect(
      assignmentUpdateTool.handler(
        { ...ARGS, grader_deadline: '2026-07-27T23:59:00-04:00' },
        TEACHER_CTX
      )
    ).rejects.toMatchObject({
      kind: 'forbidden',
      message: expect.stringMatching(/grader_deadline/),
    });
    expect(mocks.assignmentUpdate).not.toHaveBeenCalled();
  });

  it('refuses a TEACHER on an assignment that is not in this classroom with not_found', async () => {
    mocks.assignmentFindById.mockResolvedValue({
      ...QUIZ_ROW,
      module: { id: 'mod-9', title: 'Elsewhere', classroom_id: 'OTHER-class' },
    });

    await expect(
      assignmentUpdateTool.handler({ ...ARGS, weight: 40 }, TEACHER_CTX)
    ).rejects.toMatchObject({ kind: 'not_found' });
    expect(mocks.assignmentUpdate).not.toHaveBeenCalled();
  });

  it('accepts a weight of 0 on update and create, and refuses a negative one', () => {
    const update = z.object(assignmentUpdateTool.inputSchema);
    const create = z.object(assignmentCreateTool.inputSchema);
    const updateBase = {
      classroom: 'org/w26',
      assignment_id: '00000000-0000-4000-8000-000000000001',
    };
    const createBase = {
      classroom: 'org/w26',
      module_id: '00000000-0000-4000-8000-000000000002',
      repository_id: '00000000-0000-4000-8000-000000000003',
      title: 'Check-in',
    };
    expect(update.safeParse({ ...updateBase, weight: 0 }).success).toBe(true);
    expect(update.safeParse({ ...updateBase, weight: -1 }).success).toBe(false);
    expect(create.safeParse({ ...createBase, weight: 0 }).success).toBe(true);
    expect(create.safeParse({ ...createBase, weight: -1 }).success).toBe(false);
  });

  it('creates an assignment with a weight of 0 and keeps it 0', async () => {
    mocks.moduleFindById.mockResolvedValue({ id: 'mod-1', classroom_id: 'class-1' });
    mocks.repositoryFindById.mockResolvedValue({ id: 'repo-1', classroom_id: 'class-1' });
    mocks.assignmentCreate.mockImplementation(async (data: Record<string, unknown>) => ({
      id: 'asg-0',
      ...data,
    }));

    const payload = parse(
      await assignmentCreateTool.handler(
        {
          classroom: 'org/w26',
          module_id: 'mod-1',
          repository_id: 'repo-1',
          title: 'Check-in',
          weight: 0,
        },
        CTX
      )
    );
    expect((mocks.assignmentCreate.mock.calls[0][0] as { weight: number }).weight).toBe(0);
    expect(payload.assignment.weight).toBe(0);
  });

  it.each([
    ['REPO', REPO_ROW, 'closes_at is for quiz assignments: repos ignore a close date'],
    [
      'FORM',
      FORM_ROW,
      'closes_at is for quiz assignments: a form closes with form_update closes_at',
    ],
  ] as const)(
    'refuses closes_at on a %s assignment, for the owner too',
    async (_type, row, message) => {
      mocks.assignmentFindById.mockResolvedValue(row);

      await expect(
        assignmentUpdateTool.handler({ ...ARGS, closes_at: '2026-07-28T23:59:00-04:00' }, CTX)
      ).rejects.toMatchObject({ kind: 'invalid_params', message });
      expect(mocks.assignmentUpdate).not.toHaveBeenCalled();
    }
  );

  it('lets the OWNER set tokens_per_hour on a REPO assignment and returns it', async () => {
    mocks.assignmentFindById.mockResolvedValue(REPO_ROW);

    const payload = parse(await assignmentUpdateTool.handler({ ...ARGS, tokens_per_hour: 2 }, CTX));
    expect(mocks.assignmentUpdate).toHaveBeenCalledWith('asg-1', { tokens_per_hour: 2 });
    expect(payload.assignment.tokens_per_hour).toBe(2);
    // A REPO row has no close date to report.
    expect(payload.assignment).not.toHaveProperty('closes_at');
  });

  it("lets the OWNER clear tokens_per_hour so the assignment follows the classroom's price", async () => {
    mocks.assignmentFindById.mockResolvedValue({ ...REPO_ROW, tokens_per_hour: 4 });

    const payload = parse(
      await assignmentUpdateTool.handler({ ...ARGS, tokens_per_hour: null }, CTX)
    );
    expect(mocks.assignmentUpdate).toHaveBeenCalledWith('asg-1', { tokens_per_hour: null });
    expect(payload.assignment.tokens_per_hour).toBeNull();
  });

  it('accepts null for tokens_per_hour in the update schema, and still refuses a negative', () => {
    const schema = z.object(assignmentUpdateTool.inputSchema);
    const args = {
      classroom: 'org/winter-2025',
      assignment_id: '11111111-1111-4111-8111-111111111111',
    };
    expect(schema.safeParse({ ...args, tokens_per_hour: null }).success).toBe(true);
    expect(schema.safeParse({ ...args, tokens_per_hour: 0 }).success).toBe(true);
    expect(schema.safeParse({ ...args, tokens_per_hour: -1 }).success).toBe(false);
  });

  it('returns a QUIZ assignment’s close date', async () => {
    mocks.assignmentFindById.mockResolvedValue(QUIZ_ROW);

    const payload = parse(
      await assignmentUpdateTool.handler(
        { ...ARGS, closes_at: '2026-07-28T23:59:00-04:00' },
        TEACHER_CTX
      )
    );
    expect(payload.assignment.closes_at).toBe(new Date('2026-07-28T23:59:00-04:00').toISOString());
  });

  it('says in the description what a teacher may set on a quiz assignment', () => {
    expect(assignmentUpdateTool.description).toContain(
      'on a quiz assignment student_deadline, weight, release_at, closes_at, tokens_per_hour and is_published'
    );
    expect(new TextEncoder().encode(assignmentUpdateTool.description).length).toBeLessThan(1500);
  });
});

describe('assignment_update: title and is_published', () => {
  const ARGS = { classroom: 'org/winter-2025', assignment_id: 'asg-1' };

  const loaded = (type: 'REPO' | 'QUIZ') => ({
    id: 'asg-1',
    title: 'Lab 3',
    type,
    is_published: false,
    module_id: 'mod-1',
    module: { id: 'mod-1', title: 'Week 1', classroom_id: 'class-1' },
    repository: { classroom_id: 'class-1' },
  });

  beforeEach(() => {
    mocks.assignmentFindById.mockResolvedValue(loaded('REPO'));
    mocks.assignmentUpdate.mockImplementation(
      async (id: string, data: Record<string, unknown>) => ({
        id,
        title: 'Lab 3',
        is_published: false,
        student_deadline: null,
        weight: 50,
        grades_released: false,
        grader_deadline: null,
        release_at: null,
        ...data,
      })
    );
    mocks.membershipFindByClassroomAndUser.mockResolvedValue(null);
  });

  it('OWNER renames and publishes through the notifying update path, and audits both', async () => {
    const payload = parse(
      await assignmentUpdateTool.handler({ ...ARGS, title: 'Lab 3a', is_published: true }, CTX)
    );

    expect(mocks.assignmentUpdate).toHaveBeenCalledWith('asg-1', {
      title: 'Lab 3a',
      is_published: true,
    });
    expect(payload.assignment).toMatchObject({ title: 'Lab 3a', is_published: true });
    expect(mocks.auditCreate.mock.calls[0][0]).toMatchObject({
      action: 'UPDATE',
      data: {
        tool: 'assignment_update',
        fields: ['title', 'is_published'],
        values: { title: 'Lab 3a', is_published: true },
      },
    });
  });

  it('unpublishes with is_published false', async () => {
    await assignmentUpdateTool.handler({ ...ARGS, is_published: false }, CTX);
    expect(mocks.assignmentUpdate).toHaveBeenCalledWith('asg-1', { is_published: false });
  });

  it.each([
    ['title', { title: 'Lab 3a' }],
    ['is_published', { is_published: true }],
  ])('refuses a TEACHER setting %s on a repo assignment', async (_field, args) => {
    await expect(
      assignmentUpdateTool.handler({ ...ARGS, ...args }, TEACHER_CTX)
    ).rejects.toMatchObject({ kind: 'forbidden' });
    expect(mocks.assignmentUpdate).not.toHaveBeenCalled();
  });

  it('lets a TEACHER publish a quiz assignment, as the quiz schedule is theirs', async () => {
    mocks.assignmentFindById.mockResolvedValue(loaded('QUIZ'));
    mocks.quizzesVisible.mockResolvedValue(true);

    await assignmentUpdateTool.handler({ ...ARGS, is_published: true }, TEACHER_CTX);

    expect(mocks.assignmentUpdate).toHaveBeenCalledWith('asg-1', { is_published: true });
  });

  it('refuses a TEACHER renaming a quiz assignment', async () => {
    mocks.assignmentFindById.mockResolvedValue(loaded('QUIZ'));
    mocks.quizzesVisible.mockResolvedValue(true);

    await expect(
      assignmentUpdateTool.handler({ ...ARGS, title: 'Quiz 2' }, TEACHER_CTX)
    ).rejects.toMatchObject({ kind: 'forbidden' });
  });

  it('maps a duplicate title to invalid_params and records nothing', async () => {
    mocks.assignmentUpdate.mockRejectedValue(Object.assign(new Error('unique'), { code: 'P2002' }));

    await expect(
      assignmentUpdateTool.handler({ ...ARGS, title: 'Lab 4' }, CTX)
    ).rejects.toMatchObject({ kind: 'invalid_params' });
    expect(mocks.auditCreate).not.toHaveBeenCalled();
  });

  it('does not hide a failure that has nothing to do with the title', async () => {
    mocks.assignmentUpdate.mockRejectedValue(Object.assign(new Error('unique'), { code: 'P2002' }));

    await expect(
      assignmentUpdateTool.handler({ ...ARGS, is_published: true }, CTX)
    ).rejects.toMatchObject({ code: 'P2002' });
  });

  it('refuses a blank title before it reaches the handler', () => {
    const title = assignmentUpdateTool.inputSchema.title as import('zod').ZodTypeAny;
    expect(title.safeParse('   ').success).toBe(false);
    expect(title.safeParse(' Lab 3a ').data).toBe('Lab 3a');
  });
});

describe('assignment_update: description (the issue body) (#968)', () => {
  const ARGS = { classroom: 'org/winter-2025', assignment_id: 'asg-1' };

  beforeEach(() => {
    mocks.assignmentFindById.mockResolvedValue({
      id: 'asg-1',
      title: 'Final Demos',
      type: 'REPO',
      is_published: true,
      description: 'Assignment here: https://notion.so/old-term',
      module_id: 'mod-1',
      module: { id: 'mod-1', title: 'Week 10', classroom_id: 'class-1' },
      repository: { classroom_id: 'class-1' },
    });
    mocks.assignmentUpdate.mockImplementation(
      async (id: string, data: Record<string, unknown>) => ({
        id,
        title: 'Final Demos',
        is_published: true,
        student_deadline: null,
        weight: 10,
        grades_released: false,
        grader_deadline: null,
        release_at: null,
        tokens_per_hour: null,
        description: 'Assignment here: https://notion.so/old-term',
        ...data,
      })
    );
    mocks.membershipFindByClassroomAndUser.mockResolvedValue(null);
    // The values the write replaced, read under the row's lock.
    mocks.assignmentPrevious.mockResolvedValue({
      ...BEFORE,
      description: 'Assignment here: https://notion.so/old-term',
    });
  });

  it('OWNER replaces it, gets it back, and the audit row records only lengths', async () => {
    const text = 'Demo your project in class on Tuesday.';
    const payload = parse(await assignmentUpdateTool.handler({ ...ARGS, description: text }, CTX));

    expect(mocks.assignmentUpdate).toHaveBeenCalledWith('asg-1', { description: text });
    expect(payload.assignment.description).toBe(text);
    expect(mocks.auditCreate).toHaveBeenCalledTimes(1);
    const audit = mocks.auditCreate.mock.calls[0][0] as { data: Record<string, unknown> };
    expect(audit.data).toMatchObject({
      tool: 'assignment_update',
      fields: ['description'],
      values: { description_length: text.length },
      previous: { description_length: 'Assignment here: https://notion.so/old-term'.length },
    });
    // Neither text, the new one nor the one it replaced.
    expect(JSON.stringify(audit)).not.toContain('Tuesday');
    expect(JSON.stringify(audit)).not.toContain('notion.so');
  });

  it('writes no row when the text is the same', async () => {
    await assignmentUpdateTool.handler(
      { ...ARGS, description: 'Assignment here: https://notion.so/old-term' },
      CTX
    );
    expect(mocks.auditCreate).not.toHaveBeenCalled();
  });

  it('records a clear as length 0, beside the length it replaced', async () => {
    await assignmentUpdateTool.handler({ ...ARGS, description: '' }, CTX);
    const audit = mocks.auditCreate.mock.calls[0][0] as { data: Record<string, unknown> };
    expect(audit.data).toMatchObject({
      fields: ['description'],
      values: { description_length: 0 },
      previous: { description_length: 'Assignment here: https://notion.so/old-term'.length },
    });
  });

  it('records the description beside another field, each its own way', async () => {
    await assignmentUpdateTool.handler({ ...ARGS, title: 'Demos', description: 'New' }, CTX);
    const audit = mocks.auditCreate.mock.calls[0][0] as { data: Record<string, unknown> };
    expect(audit.data).toMatchObject({
      fields: ['title', 'description'],
      values: { title: 'Demos', description_length: 3 },
    });
    expect(audit.data.values).not.toHaveProperty('description');
    expect(audit.data.previous).not.toHaveProperty('description');
  });

  it('clears it with an empty string', async () => {
    await assignmentUpdateTool.handler({ ...ARGS, description: '' }, CTX);
    expect(mocks.assignmentUpdate).toHaveBeenCalledWith('asg-1', { description: '' });
  });

  it('does not open issues again: an edit to a published assignment releases nothing', async () => {
    await assignmentUpdateTool.handler({ ...ARGS, description: 'New text' }, CTX);
    expect(mocks.openInRepos).not.toHaveBeenCalled();
  });

  it("refuses a TEACHER, as the web edit form is the owner's", async () => {
    await expect(
      assignmentUpdateTool.handler({ ...ARGS, description: 'x' }, TEACHER_CTX)
    ).rejects.toMatchObject({ kind: 'forbidden' });
    expect(mocks.assignmentUpdate).not.toHaveBeenCalled();
  });

  it('caps it at 10,000 characters, as assignment_create does', () => {
    const schema = assignmentUpdateTool.inputSchema.description as z.ZodTypeAny;
    expect(schema.safeParse('a'.repeat(10000)).success).toBe(true);
    expect(schema.safeParse('a'.repeat(10001)).success).toBe(false);
  });

  it('says that open issues keep their old body', () => {
    const field = assignmentUpdateTool.inputSchema.description as z.ZodTypeAny;
    expect(field.description).toMatch(/never ones already open/);
    expect(field.description).toMatch(/REPO mode opens no issue/);
  });
});

describe('assignment_create and assignment_delete descriptions', () => {
  it('keep under the 1,500-byte connector limit', () => {
    for (const tool of [assignmentCreateTool, assignmentDeleteTool]) {
      expect(new TextEncoder().encode(tool.description).length, tool.name).toBeLessThan(1500);
    }
  });

  it('says a quiz assignment is not deleted here', () => {
    expect(assignmentDeleteTool.description).toContain('A quiz assignment is refused');
  });
});

describe('assignment_delete and a quiz assignment', () => {
  const QUIZ_ASSIGNMENT = {
    id: 'asg-q',
    title: 'Quiz 1',
    type: 'QUIZ',
    module: { id: 'mod-1', title: 'Week 1', classroom_id: 'class-1' },
    repository: null,
    git_repo_assignments: [],
  };
  const ARGS = { classroom: 'org/winter-2025', assignment_id: 'asg-q' };

  it('refuses it by name: it goes with its quiz, or moves with it', async () => {
    mocks.assignmentFindById.mockResolvedValue(QUIZ_ASSIGNMENT);
    mocks.quizzesVisible.mockResolvedValue(true);

    await expect(assignmentDeleteTool.handler(ARGS, CTX)).rejects.toMatchObject({
      kind: 'invalid_params',
      message:
        'A quiz’s assignment goes with the quiz: delete the quiz (quiz_delete), or move it to ' +
        'another module (quiz_update module_id).',
    });
    expect(mocks.assignmentDeleteById).not.toHaveBeenCalled();
    expect(mocks.auditCreate).not.toHaveBeenCalled();
  });

  it('answers not_found where the classroom shows no quizzes, or the row is elsewhere', async () => {
    mocks.assignmentFindById.mockResolvedValue(QUIZ_ASSIGNMENT);
    mocks.quizzesVisible.mockResolvedValue(false);
    await expect(assignmentDeleteTool.handler(ARGS, CTX)).rejects.toMatchObject({
      kind: 'not_found',
    });

    mocks.assignmentFindById.mockResolvedValue({
      ...QUIZ_ASSIGNMENT,
      module: { id: 'mod-9', title: 'Elsewhere', classroom_id: 'OTHER-class' },
    });
    mocks.quizzesVisible.mockResolvedValue(true);
    await expect(assignmentDeleteTool.handler(ARGS, CTX)).rejects.toMatchObject({
      kind: 'not_found',
    });
    expect(mocks.assignmentDeleteById).not.toHaveBeenCalled();
  });
});

describe('publishing puts a repo assignment into the existing student repos (#385)', () => {
  const UPDATE = { classroom: 'org/winter-2025', assignment_id: 'asg-1' };
  const CREATE = {
    classroom: 'org/winter-2025',
    module_id: 'mod-1',
    repository_id: 'repo-1',
    title: 'Lab 3',
  };

  const loaded = (type: 'REPO' | 'QUIZ' | 'FORM', isPublished = false) => ({
    id: 'asg-1',
    title: 'Lab 3',
    type,
    is_published: isPublished,
    module_id: 'mod-1',
    module: { id: 'mod-1', title: 'Week 1', classroom_id: 'class-1' },
    repository: { classroom_id: 'class-1' },
  });

  beforeEach(() => {
    mocks.assignmentFindById.mockResolvedValue(loaded('REPO'));
    mocks.assignmentUpdate.mockImplementation(
      async (id: string, data: Record<string, unknown>) => ({
        id,
        title: 'Lab 3',
        is_published: false,
        student_deadline: null,
        weight: 50,
        grades_released: false,
        grader_deadline: null,
        release_at: null,
        ...data,
      })
    );
    mocks.repositoryFindById.mockResolvedValue({ id: 'repo-1', classroom_id: 'class-1' });
    mocks.assignmentCreate.mockImplementation(async (data: Record<string, unknown>) => ({
      id: 'asg-new',
      title: 'Lab 3',
      module_id: 'mod-1',
      type: 'REPO',
      repository_id: 'repo-1',
      weight: 100,
      is_extra_credit: false,
      is_published: false,
      student_deadline: null,
      ...data,
    }));
    mocks.membershipFindByClassroomAndUser.mockResolvedValue(null);
  });

  const auditData = () =>
    (mocks.auditCreate.mock.calls[0][0] as { data: Record<string, unknown> }).data;

  it('assignment_create published: runs it in the authorized classroom and returns the count', async () => {
    mocks.openInRepos.mockResolvedValue({ queued: 38, sessionId: 's-1' });

    const payload = parse(
      await assignmentCreateTool.handler(
        { ...CREATE, is_published: true, submission_mode: 'ISSUE' },
        CTX
      )
    );

    expect(mocks.openInRepos).toHaveBeenCalledTimes(1);
    expect(mocks.openInRepos).toHaveBeenCalledWith({
      classroomId: 'class-1',
      assignmentId: 'asg-new',
    });
    // After the write: the row exists before anything is queued for it.
    expect(mocks.assignmentCreate.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.openInRepos.mock.invocationCallOrder[0]
    );
    expect(payload.opened_in_repos).toBe(38);
    expect(payload.release_note).toBeUndefined();
    expect(auditData()).toMatchObject({ tool: 'assignment_create', opened_in_repos: 38 });
  });

  it('assignment_create as a draft: does not run it and reports nothing about repos', async () => {
    const payload = parse(await assignmentCreateTool.handler(CREATE, CTX));

    expect(mocks.openInRepos).not.toHaveBeenCalled();
    expect(payload).not.toHaveProperty('opened_in_repos');
    expect(auditData()).not.toHaveProperty('opened_in_repos');
  });

  it('assignment_create into an unpublished repository: says to use repo_publish', async () => {
    mocks.openInRepos.mockResolvedValue({
      queued: 0,
      sessionId: 's-1',
      reason: 'repo_unpublished',
    });

    const payload = parse(
      await assignmentCreateTool.handler({ ...CREATE, is_published: true }, CTX)
    );

    expect(payload.opened_in_repos).toBe(0);
    expect(payload.release_note).toMatch(/repo_publish/);
    expect(payload.assignment.is_published).toBe(true);
  });

  it('assignment_create: a trigger failure is reported, not thrown, after the write landed', async () => {
    mocks.openInRepos.mockRejectedValue(new Error('trigger down'));
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});

    const payload = parse(
      await assignmentCreateTool.handler({ ...CREATE, is_published: true }, CTX)
    );

    expect(payload.success).toBe(true);
    expect(payload.opened_in_repos).toBe(0);
    expect(payload.release_note).toMatch(/could not be added/);
    expect(payload.release_note).toMatch(/repo_sync/);
    expect(auditData()).toMatchObject({ opened_in_repos: 0, open_in_repos_failed: true });
    error.mockRestore();
  });

  it('assignment_update false→true: runs it and returns the count', async () => {
    mocks.openInRepos.mockResolvedValue({ queued: 7, sessionId: 's-1' });

    const payload = parse(
      await assignmentUpdateTool.handler({ ...UPDATE, is_published: true }, CTX)
    );

    expect(mocks.openInRepos).toHaveBeenCalledWith({
      classroomId: 'class-1',
      assignmentId: 'asg-1',
    });
    expect(mocks.assignmentUpdate.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.openInRepos.mock.invocationCallOrder[0]
    );
    expect(payload.opened_in_repos).toBe(7);
    expect(payload.assignment.is_published).toBe(true);
    expect(auditData()).toMatchObject({ tool: 'assignment_update', opened_in_repos: 7 });
  });

  it('assignment_update moving release_at to the past on a draft: runs it, and the draft reads published', async () => {
    mocks.openInRepos.mockResolvedValue({ queued: 3, sessionId: 's-1' });

    const payload = parse(
      await assignmentUpdateTool.handler(
        { ...UPDATE, release_at: '2026-01-01T09:00:00-05:00' },
        CTX
      )
    );

    expect(mocks.openInRepos).toHaveBeenCalledTimes(1);
    expect(payload.opened_in_repos).toBe(3);
    // The helper publishes a released draft it put out (as Sync does).
    expect(payload.assignment.is_published).toBe(true);
  });

  it('assignment_update with a future release_at: explains when it goes out', async () => {
    mocks.openInRepos.mockResolvedValue({ queued: 0, sessionId: 's-1', reason: 'not_released' });

    const draft = parse(
      await assignmentUpdateTool.handler(
        { ...UPDATE, release_at: '2030-01-01T09:00:00-05:00' },
        CTX
      )
    );
    expect(draft.opened_in_repos).toBe(0);
    expect(draft.release_note).toMatch(/released within the hour/);

    const published = parse(
      await assignmentUpdateTool.handler(
        { ...UPDATE, is_published: true, release_at: '2030-01-01T09:00:00-05:00' },
        CTX
      )
    );
    // A published one opens on its own at release_at: nothing to call again.
    expect(published.release_note).toMatch(/opens within the hour of release_at/);
    expect(published.release_note).not.toMatch(/is_published true/);
  });

  it('assignment_update clearing release_at on a draft: says it is an undated draft', async () => {
    mocks.openInRepos.mockResolvedValue({ queued: 0, sessionId: 's-1', reason: 'not_released' });

    const payload = parse(await assignmentUpdateTool.handler({ ...UPDATE, release_at: null }, CTX));

    expect(payload.release_note).toMatch(/undated draft/);
    expect(payload.release_note).not.toMatch(/released that day/);
  });

  it('assignment_update releasing a draft: the audit row records the publish', async () => {
    mocks.openInRepos.mockResolvedValue({ queued: 3, sessionId: 's-1' });

    await assignmentUpdateTool.handler({ ...UPDATE, release_at: '2026-01-01T09:00:00-05:00' }, CTX);

    expect(auditData()).toMatchObject({
      fields: expect.arrayContaining(['release_at', 'is_published']),
      values: expect.objectContaining({ is_published: true }),
      opened_in_repos: 3,
    });
  });

  it.each([
    ['is_published', { is_published: true }],
    ['release_at', { release_at: '2026-01-01T09:00:00-05:00' }],
  ])('a TEACHER sending %s on a repo assignment never reaches it', async (_field, args) => {
    await expect(
      assignmentUpdateTool.handler({ ...UPDATE, ...args }, TEACHER_CTX)
    ).rejects.toMatchObject({ kind: 'forbidden' });
    expect(mocks.openInRepos).not.toHaveBeenCalled();
  });

  it('both tools are open-world: they can open issues on the git host', () => {
    expect(assignmentCreateTool.annotations).toMatchObject({ openWorld: true });
    expect(assignmentUpdateTool.annotations).toMatchObject({ openWorld: true });
  });

  it.each([
    ['weight', { weight: 40 }],
    ['student_deadline', { student_deadline: '2026-07-21T23:59:00-04:00' }],
    ['title', { title: 'Lab 3a' }],
    ['grades_released', { grades_released: true }],
  ])('assignment_update of %s alone does not run it', async (_field, args) => {
    const payload = parse(await assignmentUpdateTool.handler({ ...UPDATE, ...args }, CTX));

    expect(mocks.openInRepos).not.toHaveBeenCalled();
    expect(payload).not.toHaveProperty('opened_in_repos');
    for (const [row] of mocks.auditCreate.mock.calls) {
      expect((row as { data: object }).data).not.toHaveProperty('opened_in_repos');
    }
  });

  it('assignment_update unpublishing never runs it, even with a past release_at', async () => {
    await assignmentUpdateTool.handler(
      { ...UPDATE, is_published: false, release_at: '2026-01-01T09:00:00-05:00' },
      CTX
    );
    expect(mocks.openInRepos).not.toHaveBeenCalled();
  });

  it('assignment_update on a quiz assignment does not run it', async () => {
    mocks.assignmentFindById.mockResolvedValue({ ...loaded('QUIZ'), quiz_id: 'q-1' });
    mocks.quizzesVisible.mockResolvedValue(true);

    const payload = parse(
      await assignmentUpdateTool.handler({ ...UPDATE, is_published: true }, CTX)
    );

    expect(mocks.openInRepos).not.toHaveBeenCalled();
    expect(payload).not.toHaveProperty('opened_in_repos');
  });

  it('assignment_update into an unpublished repository: note points at repo_publish', async () => {
    mocks.openInRepos.mockResolvedValue({
      queued: 0,
      sessionId: 's-1',
      reason: 'repo_unpublished',
    });

    const payload = parse(
      await assignmentUpdateTool.handler({ ...UPDATE, is_published: true }, CTX)
    );

    expect(payload.opened_in_repos).toBe(0);
    expect(payload.release_note).toMatch(/repo_publish/);
  });

  it('assignment_update description no longer says publishing opens no issues', () => {
    expect(assignmentUpdateTool.description).not.toMatch(/opens no issues/);
    expect(assignmentCreateTool.description).not.toMatch(/does NOT provision anything/);
    expect(new TextEncoder().encode(assignmentUpdateTool.description).length).toBeLessThan(1500);
  });
});

describe('feedback_place (where a repo assignment’s feedback reaches the student)', () => {
  const CREATE_ARGS = {
    classroom: 'org/winter-2025',
    module_id: 'mod-1',
    repository_id: 'repo-1',
    title: 'Lab 3',
  };
  const UPDATE_ARGS = { classroom: 'org/winter-2025', assignment_id: 'asg-1' };
  const ROW = {
    id: 'asg-1',
    title: 'Lab 3',
    module_id: 'mod-1',
    module: { id: 'mod-1', title: 'Week 1', classroom_id: 'class-1' },
    student_deadline: null,
    weight: 100,
    grades_released: false,
    grader_deadline: null,
    release_at: null,
    tokens_per_hour: null,
  };
  const REPO_PUSH = {
    ...ROW,
    type: 'REPO',
    submission_mode: 'REPO',
    feedback_place: 'IN_APP',
    repository: { classroom_id: 'class-1' },
  };
  const REPO_ISSUE = { ...REPO_PUSH, submission_mode: 'ISSUE' };
  const QUIZ_ROW = { ...ROW, type: 'QUIZ', feedback_place: 'IN_APP', repository: null };
  const FORM_ROW = { ...ROW, type: 'FORM', feedback_place: 'IN_APP', repository: null };

  /** The ASSIGNMENT rows the tool wrote. */
  const assignmentRows = () =>
    mocks.auditCreate.mock.calls
      .map(([r]) => r as { resource_type: string; action: string; data: Record<string, unknown> })
      .filter(r => r.resource_type === 'ASSIGNMENT');

  beforeEach(() => {
    mocks.repositoryFindById.mockResolvedValue({ id: 'repo-1', classroom_id: 'class-1' });
    mocks.assignmentCreate.mockImplementation(async (data: Record<string, unknown>) => ({
      id: 'asg-new',
      is_published: false,
      feedback_place: 'IN_APP',
      ...data,
    }));
    mocks.quizzesVisible.mockResolvedValue(true);
    mocks.membershipFindByClassroomAndUser.mockResolvedValue(null);
    mocks.assignmentPrevious.mockResolvedValue({ ...BEFORE, feedback_place: 'IN_APP' });
    mocks.assignmentUpdate.mockImplementation(
      async (id: string, data: Record<string, unknown>) => ({ ...REPO_ISSUE, id, ...data })
    );
  });

  it('assignment_create saves the place, records it and answers it', async () => {
    const payload = parse(
      await assignmentCreateTool.handler(
        { ...CREATE_ARGS, submission_mode: 'ISSUE', feedback_place: 'ISSUE' },
        CTX
      )
    );
    expect(mocks.assignmentCreate.mock.calls[0][0]).toMatchObject({
      submission_mode: 'ISSUE',
      feedback_place: 'ISSUE',
    });
    expect(payload.assignment).toMatchObject({ submission_mode: 'ISSUE', feedback_place: 'ISSUE' });
    expect(assignmentRows()[0]).toMatchObject({
      action: 'CREATE',
      data: { tool: 'assignment_create', feedback_place: 'ISSUE' },
    });
  });

  it('assignment_create leaves the place to the column default when none is sent', async () => {
    const payload = parse(await assignmentCreateTool.handler(CREATE_ARGS, CTX));
    expect(mocks.assignmentCreate.mock.calls[0][0]).not.toHaveProperty('feedback_place');
    expect(payload.assignment.feedback_place).toBe('IN_APP');
    expect(assignmentRows()[0].data.feedback_place).toBe('IN_APP');
  });

  it('assignment_create refuses ISSUE on a push assignment (its own default), before anything is read', async () => {
    for (const args of [
      { ...CREATE_ARGS, feedback_place: 'ISSUE' },
      { ...CREATE_ARGS, submission_mode: 'REPO', feedback_place: 'ISSUE' },
    ]) {
      await expect(assignmentCreateTool.handler(args as never, CTX)).rejects.toMatchObject({
        kind: 'invalid_params',
        message: expect.stringMatching(/feedback_place ISSUE needs submission_mode ISSUE/),
      });
    }
    expect(mocks.moduleFindById).not.toHaveBeenCalled();
    expect(mocks.assignmentCreate).not.toHaveBeenCalled();
    expect(mocks.auditCreate).not.toHaveBeenCalled();
  });

  it("assignment_create maps the service's FeedbackPlaceError to invalid_params", async () => {
    mocks.assignmentCreate.mockRejectedValue(
      Object.assign(new Error('Feedback place refused'), {
        name: 'FeedbackPlaceError',
        reason: 'issue_needs_issue_mode',
      })
    );
    await expect(
      assignmentCreateTool.handler(
        { ...CREATE_ARGS, submission_mode: 'ISSUE', feedback_place: 'ISSUE' },
        CTX
      )
    ).rejects.toMatchObject({ kind: 'invalid_params' });
    expect(mocks.auditCreate).not.toHaveBeenCalled();
  });

  it('both tools offer IN_APP and ISSUE only, never PULL_REQUEST', () => {
    for (const tool of [assignmentCreateTool, assignmentUpdateTool]) {
      const field = (tool.inputSchema as Record<string, z.ZodTypeAny>).feedback_place;
      expect(field.safeParse(undefined).success, tool.name).toBe(true);
      expect(field.safeParse('IN_APP').success, tool.name).toBe(true);
      expect(field.safeParse('ISSUE').success, tool.name).toBe(true);
      expect(field.safeParse('PULL_REQUEST').success, tool.name).toBe(false);
    }
  });

  it('assignment_update: the OWNER sets it; the row records it with its old value', async () => {
    mocks.assignmentFindById.mockResolvedValue(REPO_ISSUE);
    const payload = parse(
      await assignmentUpdateTool.handler({ ...UPDATE_ARGS, feedback_place: 'ISSUE' }, CTX)
    );
    expect(mocks.assignmentUpdate).toHaveBeenCalledWith('asg-1', { feedback_place: 'ISSUE' });
    expect(payload.assignment.feedback_place).toBe('ISSUE');
    const [row] = assignmentRows();
    expect(row.data).toMatchObject({
      tool: 'assignment_update',
      fields: ['feedback_place'],
      values: { feedback_place: 'ISSUE' },
      previous: { feedback_place: 'IN_APP' },
    });
  });

  it('assignment_update: the same place again records nothing', async () => {
    mocks.assignmentFindById.mockResolvedValue(REPO_ISSUE);
    await assignmentUpdateTool.handler({ ...UPDATE_ARGS, feedback_place: 'IN_APP' }, CTX);
    expect(assignmentRows()).toHaveLength(0);
  });

  it('assignment_update records a place the service reset itself', async () => {
    // The row's mode moved off ISSUE in the same write (web or service): the
    // place came back IN_APP although this call did not send it.
    mocks.assignmentFindById.mockResolvedValue(REPO_ISSUE);
    mocks.assignmentPrevious.mockResolvedValue({ ...BEFORE, feedback_place: 'ISSUE' });
    mocks.assignmentUpdate.mockImplementation(
      async (id: string, data: Record<string, unknown>) => ({
        ...REPO_PUSH,
        id,
        ...data,
        feedback_place: 'IN_APP',
      })
    );
    await assignmentUpdateTool.handler({ ...UPDATE_ARGS, weight: 40 }, CTX);
    const [row] = assignmentRows();
    expect(row.data).toMatchObject({
      fields: expect.arrayContaining(['weight', 'feedback_place']),
      values: { weight: 40, feedback_place: 'IN_APP' },
      previous: { weight: 50, feedback_place: 'ISSUE' },
    });
  });

  it('assignment_update refuses ISSUE on a push-mode assignment, nothing written', async () => {
    mocks.assignmentFindById.mockResolvedValue(REPO_PUSH);
    await expect(
      assignmentUpdateTool.handler({ ...UPDATE_ARGS, feedback_place: 'ISSUE' }, CTX)
    ).rejects.toMatchObject({
      kind: 'invalid_params',
      message: expect.stringMatching(/feedback_place ISSUE needs submission_mode ISSUE/),
    });
    expect(mocks.assignmentUpdate).not.toHaveBeenCalled();
    expect(mocks.auditCreate).not.toHaveBeenCalled();
  });

  it.each([
    ['QUIZ', QUIZ_ROW],
    ['FORM', FORM_ROW],
  ])(
    'assignment_update refuses it on a %s assignment for every role, before the role check',
    async (_t, row) => {
      mocks.assignmentFindById.mockResolvedValue(row);
      for (const c of [CTX, TEACHER_CTX]) {
        await expect(
          assignmentUpdateTool.handler({ ...UPDATE_ARGS, feedback_place: 'IN_APP' }, c)
        ).rejects.toMatchObject({
          kind: 'invalid_params',
          message: expect.stringMatching(/feedback_place is for repo assignments/),
        });
      }
      // Refused before the role was asked about.
      expect(mocks.membershipFindByClassroomAndUser).not.toHaveBeenCalled();
      expect(mocks.assignmentUpdate).not.toHaveBeenCalled();
    }
  );

  it('assignment_update refuses a TEACHER: the place is the owner’s, whatever the mode', async () => {
    for (const row of [REPO_ISSUE, REPO_PUSH]) {
      mocks.assignmentFindById.mockResolvedValue(row);
      await expect(
        assignmentUpdateTool.handler({ ...UPDATE_ARGS, feedback_place: 'ISSUE' }, TEACHER_CTX)
      ).rejects.toMatchObject({
        kind: 'forbidden',
        message: expect.stringMatching(/Only the classroom owner can update: feedback_place/),
      });
    }
    expect(mocks.assignmentUpdate).not.toHaveBeenCalled();
  });

  it("assignment_update maps the service's FeedbackPlaceError (a race) to invalid_params", async () => {
    mocks.assignmentFindById.mockResolvedValue(REPO_ISSUE);
    mocks.assignmentUpdate.mockRejectedValue(
      Object.assign(new Error('Feedback place refused'), {
        name: 'FeedbackPlaceError',
        reason: 'issue_needs_issue_mode',
      })
    );
    await expect(
      assignmentUpdateTool.handler({ ...UPDATE_ARGS, feedback_place: 'ISSUE' }, CTX)
    ).rejects.toMatchObject({ kind: 'invalid_params' });
    expect(mocks.auditCreate).not.toHaveBeenCalled();
  });

  it('assignment_update names it when nothing is provided, and in its description', async () => {
    mocks.assignmentFindById.mockResolvedValue(REPO_ISSUE);
    await expect(assignmentUpdateTool.handler(UPDATE_ARGS, CTX)).rejects.toMatchObject({
      message: expect.stringMatching(/feedback_place/),
    });
    expect(assignmentUpdateTool.description).toContain('feedback_place');
    expect(assignmentCreateTool.description).toContain('feedback_place');
    expect(new TextEncoder().encode(assignmentUpdateTool.description).length).toBeLessThan(1500);
    expect(new TextEncoder().encode(assignmentCreateTool.description).length).toBeLessThan(1500);
  });
});

describe('instructions_page_id (which linked page is the instructions page students see)', () => {
  const UPDATE_ARGS = { classroom: 'org/winter-2025', assignment_id: 'asg-1' };
  const ROW = {
    id: 'asg-1',
    title: 'Lab 3',
    module_id: 'mod-1',
    module: { id: 'mod-1', title: 'Week 1', classroom_id: 'class-1' },
    student_deadline: null,
    weight: 100,
    grades_released: false,
    grader_deadline: null,
    release_at: null,
    tokens_per_hour: null,
  };
  const REPO_ROW = {
    ...ROW,
    type: 'REPO',
    submission_mode: 'ISSUE',
    feedback_place: 'IN_APP',
    repository: { classroom_id: 'class-1' },
  };
  const QUIZ_ROW = { ...ROW, type: 'QUIZ', feedback_place: 'IN_APP', repository: null };
  const SUBMISSION_ROW = {
    ...ROW,
    type: 'SUBMISSION',
    submission_mode: 'ISSUE',
    feedback_place: 'IN_APP',
    repository: null,
  };

  /** The ASSIGNMENT rows the tool wrote. */
  const assignmentRows = () =>
    mocks.auditCreate.mock.calls
      .map(([r]) => r as { resource_type: string; action: string; data: Record<string, unknown> })
      .filter(r => r.resource_type === 'ASSIGNMENT');

  it('pins it (owner, repo assignment) and records the row', async () => {
    mocks.assignmentFindById.mockResolvedValue(REPO_ROW);

    const payload = parse(
      await assignmentUpdateTool.handler({ ...UPDATE_ARGS, instructions_page_id: 'page-b' }, CTX)
    );

    expect(payload.success).toBe(true);
    expect(mocks.pinInstructionsPage).toHaveBeenCalledWith('asg-1', 'page-b');
    expect(assignmentRows()[0]).toMatchObject({
      action: 'UPDATE',
      data: { tool: 'assignment_update', fields: ['instructions_page_id'] },
    });
    // Not a column write: the generic update path is never asked to touch it.
    expect(mocks.assignmentUpdate).not.toHaveBeenCalled();
  });

  it('clears it with null', async () => {
    mocks.assignmentFindById.mockResolvedValue(REPO_ROW);

    await assignmentUpdateTool.handler({ ...UPDATE_ARGS, instructions_page_id: null }, CTX);

    expect(mocks.pinInstructionsPage).toHaveBeenCalledWith('asg-1', null);
  });

  it('pins it (owner, hand-in/SUBMISSION assignment) too', async () => {
    mocks.assignmentFindById.mockResolvedValue(SUBMISSION_ROW);

    const payload = parse(
      await assignmentUpdateTool.handler({ ...UPDATE_ARGS, instructions_page_id: 'page-b' }, CTX)
    );

    expect(payload.success).toBe(true);
    expect(mocks.pinInstructionsPage).toHaveBeenCalledWith('asg-1', 'page-b');
  });

  it('refuses it on a quiz assignment, before pinning', async () => {
    mocks.assignmentFindById.mockResolvedValue(QUIZ_ROW);
    mocks.quizzesVisible.mockResolvedValue(true);

    await expect(
      assignmentUpdateTool.handler({ ...UPDATE_ARGS, instructions_page_id: 'page-b' }, CTX)
    ).rejects.toMatchObject({
      kind: 'invalid_params',
      message: expect.stringMatching(/instructions_page_id is for repo and hand-in/),
    });
    expect(mocks.pinInstructionsPage).not.toHaveBeenCalled();
  });

  it('refuses a TEACHER: the pin is the owner’s', async () => {
    mocks.assignmentFindById.mockResolvedValue(REPO_ROW);

    await expect(
      assignmentUpdateTool.handler({ ...UPDATE_ARGS, instructions_page_id: 'page-b' }, TEACHER_CTX)
    ).rejects.toMatchObject({
      kind: 'forbidden',
      message: expect.stringMatching(/Only the classroom owner can update: instructions_page_id/),
    });
    expect(mocks.pinInstructionsPage).not.toHaveBeenCalled();
  });

  it("maps the service's validation Error (not one of the assignment's linked pages) to invalid_params", async () => {
    mocks.assignmentFindById.mockResolvedValue(REPO_ROW);
    mocks.pinInstructionsPage.mockRejectedValue(
      new Error("The instructions page must be one of the assignment's linked pages")
    );

    await expect(
      assignmentUpdateTool.handler({ ...UPDATE_ARGS, instructions_page_id: 'page-x' }, CTX)
    ).rejects.toMatchObject({
      kind: 'invalid_params',
      message: expect.stringMatching(/must be one of the assignment's linked pages/),
    });
    expect(mocks.auditCreate).not.toHaveBeenCalled();
  });
});
