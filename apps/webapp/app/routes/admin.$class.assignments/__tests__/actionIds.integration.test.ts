/**
 * The assignments page's `update` and `delete` against a REAL Postgres,
 * through the real assignment service: the action takes only a string id.
 * The body is JSON, so `id` can arrive as any value; anything but a string is
 * answered as not found, and no assignment in either classroom changes. A
 * string id deletes that one assignment and writes its audit row.
 *
 * Only the gate is stood in for (it hands back classroom X, as the real one
 * does for its owner), so the classroom the service scopes by is the gate's.
 *
 * SAFETY: fixtures are namespaced with a fresh uuid and torn down in afterAll
 * (deleting the git organization cascades classrooms, modules, assignments
 * and repositories). Skipped unless DATABASE_URL names a LOCAL, non-shared
 * database, like the services' integration tests.
 */

import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  classroom: null as null | Record<string, unknown>,
  audits: [] as Array<Record<string, unknown>>,
}));

vi.mock('~/utils/routeAuth.server', () => ({
  requireClassroomAdmin: async () => ({
    classroom: state.classroom,
    membership: { role: 'OWNER' },
    userId: 'owner-1',
  }),
  requireClassroomStaff: vi.fn(),
  assertClassroomMutationAllowed: () => {},
}));
vi.mock('@classmoji/auth/refusal-audit', () => ({
  recordMutationRefusal: async () => {},
}));
vi.mock('~/utils/helpers', () => ({
  addClassroomAuditLog: async (row: Record<string, unknown>) => {
    state.audits.push(row);
  },
}));
// The page's view only needs to import.
vi.mock('~/hooks', () => ({ useGlobalFetcher: () => ({}), useDisclosure: () => ({}) }));
vi.mock('~/hooks/useGitWeb', () => ({ useGitWeb: () => ({ terms: {} }) }));
vi.mock('@classmoji/ui-components', () => ({ useCallout: () => ({}) }));
vi.mock('~/utils/classroomStatusModals', () => ({ useClassroomStatusModals: () => ({}) }));

const DATABASE_URL = process.env.DATABASE_URL ?? '';
const isLocal = /@(localhost|127\.0\.0\.1)[:/]/.test(DATABASE_URL);
const isSharedDevDb = /\/classmoji(\?|$)/.test(DATABASE_URL);
const RUN = Boolean(DATABASE_URL) && isLocal && !isSharedDevDb;

// Ids that are not strings.
const NOT_IDS: unknown[] = [{}, [], 42, null];

describe.skipIf(!RUN)('assignments action ids (integration)', () => {
  const suite = randomUUID().slice(0, 8);
  let orgId: string | null = null;
  let prisma: Awaited<ReturnType<typeof loadPrisma>>;
  let route: typeof import('../route.tsx');

  const loadPrisma = async () => (await import('@classmoji/database')).default();

  interface Side {
    classroomId: string;
    assignmentIds: string[];
  }
  let X: Side;
  let Y: Side;

  const makeSide = async (label: string): Promise<Side> => {
    const classroom = await prisma.classroom.create({
      data: {
        slug: `asid-${label}-${suite}`,
        git_org_id: orgId!,
        name: `Assignment ids ${label} ${suite}`,
        content_namespace: `asid-${label}-${suite}`,
        content_repo: `content-asid-${label}-${suite}`,
      },
      include: { git_organization: true },
    });
    const repository = await prisma.repository.create({
      data: {
        classroom_id: classroom.id,
        title: `repo-${suite}`,
        template: 'org/template',
        type: 'INDIVIDUAL',
      },
    });
    const module = await prisma.module.create({
      data: { classroom_id: classroom.id, title: `Module ${suite}` },
    });
    const assignmentIds: string[] = [];
    for (let i = 0; i < 3; i++) {
      const assignment = await prisma.assignment.create({
        data: {
          module_id: module.id,
          type: 'REPO',
          repository_id: repository.id,
          title: `Assignment ${i} ${suite}`,
        },
      });
      assignmentIds.push(assignment.id);
    }
    if (label === 'x') state.classroom = classroom;
    return { classroomId: classroom.id, assignmentIds };
  };

  beforeAll(async () => {
    prisma = await loadPrisma();
    route = await import('../route.tsx');
    const org = await prisma.gitOrganization.create({
      data: { provider: 'GITHUB', provider_id: `asid-${suite}`, login: `asid-org-${suite}` },
    });
    orgId = org.id;
    X = await makeSide('x');
    Y = await makeSide('y');
  });

  afterAll(async () => {
    if (orgId) await prisma.gitOrganization.delete({ where: { id: orgId } });
  });

  beforeEach(() => {
    state.audits = [];
  });

  const post = (name: string, body: unknown) =>
    route.action({
      params: { class: 'x' },
      request: new Request(`http://localhost/admin/x/assignments?/${name}`, {
        method: 'POST',
        body: JSON.stringify(body),
        headers: { 'content-type': 'application/json' },
      }),
    } as never);

  const rows = async (side: Side) =>
    prisma.assignment.findMany({
      where: { module: { classroom_id: side.classroomId } },
      orderBy: { title: 'asc' },
      select: { id: true, title: true },
    });

  it('update refuses an id that is not a string, and changes no assignment', async () => {
    const before = { x: await rows(X), y: await rows(Y) };
    for (const id of NOT_IDS) {
      expect(await post('update', { id, title: 'Changed' })).toEqual({
        error: 'Assignment not found.',
      });
    }
    expect(await rows(X)).toEqual(before.x);
    expect(await rows(Y)).toEqual(before.y);
    expect(state.audits).toEqual([]);
  });

  it('delete refuses an id that is not a string, and deletes no assignment', async () => {
    for (const id of NOT_IDS) {
      expect(await post('delete', { id })).toEqual({ error: 'Assignment not found.' });
    }
    expect(await rows(X)).toHaveLength(3);
    expect(await rows(Y)).toHaveLength(3);
    expect(state.audits).toEqual([]);
  });

  it('delete names one assignment: that one goes, with its audit row', async () => {
    const id = X.assignmentIds[1];
    expect(await post('delete', { id })).toEqual({ success: 'Assignment deleted' });
    expect((await rows(X)).map(row => row.id).sort()).toEqual(
      [X.assignmentIds[0], X.assignmentIds[2]].sort()
    );
    expect(await rows(Y)).toHaveLength(3);
    expect(state.audits).toHaveLength(1);
    expect(state.audits[0]).toMatchObject({
      classroomId: X.classroomId,
      action: 'DELETE',
      resourceType: 'ASSIGNMENT',
      resourceId: id,
      metadata: { tool: 'web:assignments.delete', title: `Assignment 1 ${suite}` },
    });
  });

  it('delete of another classroom’s assignment changes nothing there', async () => {
    const result = await post('delete', { id: Y.assignmentIds[0] });
    expect(result).toEqual({ error: 'Failed to delete assignment. Please try again.' });
    expect(await rows(Y)).toHaveLength(3);
    expect(state.audits).toEqual([]);
  });
});
