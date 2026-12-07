/**
 * Unit tests for the assignment page's grader actions
 * (admin.$class.assignments_.$id, re-exported under /teacher and /assistant).
 *
 * Only the ids in the body are used: they go to the classroom-scoped helper
 * together with the authorized classroom and this page's assignment, and the
 * helper's refusals come back in the route's error shape. The role gate (owner
 * or teacher) is unchanged. The helper records each change for the actor the
 * route builds from its gate (user, role, the admin viewing as them) and the
 * route's tool name; the route writes no audit row of its own.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  requireClassroomTeachingTeam: vi.fn(),
  assertClassroomMutationAllowed: vi.fn(),
  addGraderInClassroom: vi.fn(),
  removeGraderInClassroom: vi.fn(),
  requestImpersonator: vi.fn(),
  auditRecord: vi.fn(),
  refusalRecord: vi.fn(),
}));

// The refusal row (`@classmoji/auth/refusal-audit`) writes through this.
vi.mock('@classmoji/services/audit', async importOriginal => ({
  ...(await importOriginal<typeof import('@classmoji/services/audit')>()),
  record: (...a: unknown[]) => mocks.refusalRecord(...a),
}));

vi.mock('@classmoji/auth/request-impersonator', () => ({
  requestImpersonator: (...a: unknown[]) => mocks.requestImpersonator(...a),
}));

vi.mock('~/utils/routeAuth.server', () => ({
  requireClassroomTeachingTeam: (...a: unknown[]) => mocks.requireClassroomTeachingTeam(...a),
  assertClassroomMutationAllowed: (...a: unknown[]) => mocks.assertClassroomMutationAllowed(...a),
}));

vi.mock('@classmoji/services', () => ({
  ClassmojiService: { audit: { record: (...a: unknown[]) => mocks.auditRecord(...a) } },
  HelperService: {
    addGraderInClassroom: (...a: unknown[]) => mocks.addGraderInClassroom(...a),
    removeGraderInClassroom: (...a: unknown[]) => mocks.removeGraderInClassroom(...a),
  },
}));

// The action is what is under test; the view layer only needs to import.
vi.mock('~/components', () => ({ SearchInput: () => null }));
vi.mock('~/components/features/assignments/AssignmentFormModal', () => ({ default: () => null }));
vi.mock('~/hooks', () => ({ useGlobalFetcher: () => ({}) }));
vi.mock('../admin.$class.assignments_.$id/SubmissionsTable', () => ({
  default: () => null,
  matchesFilter: () => true,
}));

const route = await import('../admin.$class.assignments_.$id/route.tsx');
const teacherRoute = await import('../teacher.$class_.assignments_.$id/route.tsx');
const assistantRoute = await import('../assistant.$class_.assignments_.$id/route.tsx');

const CLASS_SLUG = 'cs52-26f';
const ORG = { login: 'acme', provider: 'GITHUB' };

const submit = (name: 'addGrader' | 'removeGrader', body: unknown, action = route.action) =>
  action({
    params: { class: CLASS_SLUG, id: 'asg-1' },
    request: new Request(`http://localhost/admin/${CLASS_SLUG}/assignments/asg-1?/${name}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }),
  } as unknown as Parameters<typeof route.action>[0]);

const BODY = {
  repoName: 'some-other-repo',
  githubIssueNumber: 999,
  repoAssignmentId: 'ra-1',
  graderId: 'u-bob',
  graderLogin: 'someone-else',
};

const EXPECTED_SCOPE = {
  classroomId: 'class-1',
  gitOrganization: ORG,
  gitRepoAssignmentId: 'ra-1',
  graderId: 'u-bob',
  assignmentId: 'asg-1',
};

beforeEach(() => {
  for (const m of Object.values(mocks)) m.mockReset();
  mocks.requireClassroomTeachingTeam.mockResolvedValue({
    userId: 'teacher-1',
    classroom: { id: 'class-1', slug: CLASS_SLUG, status: 'ACTIVE', git_organization: ORG },
    membership: { role: 'TEACHER' },
  });
  mocks.addGraderInClassroom.mockResolvedValue({
    status: 'added',
    graderLogin: 'ta-bob',
    audit: { written: 1, missed: 0 },
  });
  mocks.removeGraderInClassroom.mockResolvedValue({
    status: 'removed',
    graderLogin: 'ta-bob',
    audit: { written: 1, missed: 0 },
  });
  mocks.requestImpersonator.mockResolvedValue(null);
});

const actor = (tool: string, role = 'TEACHER', impersonatedBy: string | null = null) => ({
  userId: 'teacher-1',
  role,
  tool,
  impersonatedBy,
});

describe('assignment page: grader actions', () => {
  it('adds through the scoped helper with ids, classroom and assignment only', async () => {
    expect(await submit('addGrader', BODY)).toEqual({
      action: 'add-grader',
      success: 'Grader added',
    });
    expect(mocks.addGraderInClassroom).toHaveBeenCalledExactlyOnceWith({
      ...EXPECTED_SCOPE,
      actor: actor('web:graders.add'),
    });
    expect(mocks.auditRecord).not.toHaveBeenCalled();
  });

  it('removes through the scoped helper with ids, classroom and assignment only', async () => {
    expect(await submit('removeGrader', BODY)).toEqual({
      action: 'remove-grader',
      success: 'Grader removed',
    });
    expect(mocks.removeGraderInClassroom).toHaveBeenCalledExactlyOnceWith({
      ...EXPECTED_SCOPE,
      actor: actor('web:graders.remove'),
    });
    expect(mocks.auditRecord).not.toHaveBeenCalled();
  });

  it('names the admin viewing as the caller, from the request', async () => {
    mocks.requestImpersonator.mockResolvedValue('admin-9');
    await submit('addGrader', BODY);
    expect(mocks.addGraderInClassroom.mock.calls[0][0].actor).toEqual(
      actor('web:graders.add', 'TEACHER', 'admin-9')
    );
    // The impersonator is read for this very request.
    expect(mocks.requestImpersonator.mock.calls[0][0]).toBeInstanceOf(Request);
  });

  it.each(['OWNER', 'TEACHER'])(
    'the /teacher re-export records the role its gate resolved (%s)',
    async role => {
      mocks.requireClassroomTeachingTeam.mockResolvedValue({
        userId: 'teacher-1',
        classroom: { id: 'class-1', slug: CLASS_SLUG, status: 'ACTIVE', git_organization: ORG },
        membership: { role },
      });
      await submit('removeGrader', BODY, teacherRoute.action);
      expect(mocks.removeGraderInClassroom.mock.calls[0][0].actor).toEqual(
        actor('web:graders.remove', role)
      );
    }
  );

  it.each(['addGrader', 'removeGrader'] as const)(
    'the /assistant re-export refuses an assistant’s %s before anything is looked up, and records the refusal',
    async name => {
      mocks.requireClassroomTeachingTeam.mockResolvedValue({
        userId: 'ta-1',
        classroom: { id: 'class-1', slug: CLASS_SLUG, status: 'ACTIVE', git_organization: ORG },
        membership: { role: 'ASSISTANT' },
      });
      await expect(submit(name, BODY, assistantRoute.action)).rejects.toMatchObject({
        status: 403,
      });
      expect(mocks.addGraderInClassroom).not.toHaveBeenCalled();
      expect(mocks.removeGraderInClassroom).not.toHaveBeenCalled();
      expect(mocks.auditRecord).not.toHaveBeenCalled();
      // The refusal's own row, and nothing else.
      expect(mocks.refusalRecord.mock.calls.map(c => c[0])).toEqual([
        {
          user_id: 'ta-1',
          classroom_id: 'class-1',
          role: 'ASSISTANT',
          resource_type: 'CLASSROOM',
          resource_id: 'class-1',
          action: 'ACCESS_DENIED',
          data: { tool: 'web:admin.assignments_.$id', reason: 'role' },
        },
      ]);
    }
  );

  it('reports a grader already on the submission as a success', async () => {
    mocks.addGraderInClassroom.mockResolvedValueOnce({
      status: 'already_assigned',
      graderLogin: 'ta-bob',
    });
    expect(await submit('addGrader', BODY)).toEqual({
      action: 'add-grader',
      success: 'Already assigned',
    });
  });

  it('returns the error shape when the helper refuses', async () => {
    mocks.addGraderInClassroom.mockResolvedValueOnce({ status: 'submission_not_found' });
    expect(await submit('addGrader', BODY)).toEqual({
      action: 'add-grader',
      error: 'Submission not found.',
    });

    mocks.addGraderInClassroom.mockResolvedValueOnce({ status: 'grader_not_eligible' });
    expect(await submit('addGrader', BODY)).toEqual({
      action: 'add-grader',
      error: 'That person is not a grader in this classroom.',
    });

    mocks.removeGraderInClassroom.mockResolvedValueOnce({ status: 'grader_not_assigned' });
    expect(await submit('removeGrader', BODY)).toEqual({
      action: 'remove-grader',
      error: 'That grader is not assigned to this submission.',
    });
  });

  it('still refuses an assistant before anything is looked up', async () => {
    mocks.requireClassroomTeachingTeam.mockResolvedValue({
      userId: 'ta-1',
      classroom: { id: 'class-1', slug: CLASS_SLUG, status: 'ACTIVE', git_organization: ORG },
      membership: { role: 'ASSISTANT' },
    });

    await expect(submit('addGrader', BODY)).rejects.toMatchObject({ status: 403 });
    expect(mocks.addGraderInClassroom).not.toHaveBeenCalled();
  });
});
