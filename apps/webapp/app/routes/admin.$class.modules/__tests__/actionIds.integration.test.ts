/**
 * The Modules page's action against a REAL Postgres, through the real module
 * and assignment services: every intent takes only string ids, and an
 * ordering only as a list of string ids. Anything else is answered with the
 * line the screen shows for a failed change, before any service is called (so
 * nothing is logged as a failure), and nothing changes. String ids still
 * reorder.
 *
 * Only the gate is stood in for (it hands back classroom X, as the real one
 * does for its owner); audit actors are null, so no audit rows are written.
 *
 * SAFETY: fixtures are namespaced with a fresh uuid and torn down in afterAll
 * (deleting the git organization cascades classrooms, modules, items, forms,
 * assignments and repositories). Skipped unless DATABASE_URL names a LOCAL,
 * non-shared database, like the services' integration tests.
 */

import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ classroom: null as null | Record<string, unknown> }));

vi.mock('~/utils/routeAuth.server', () => ({
  requireClassroomAdmin: async () => ({
    classroom: state.classroom,
    membership: { role: 'OWNER' },
    userId: 'owner-1',
  }),
}));
vi.mock('~/utils/helpers', () => ({ assertClassroomMutationAllowed: () => {} }));
vi.mock('@classmoji/auth/refusal-audit', () => ({ recordMutationRefusal: async () => {} }));
vi.mock('~/utils/auditActor.server', () => ({ auditActor: async () => null }));
vi.mock('~/utils/classroomProFlag.server', () => ({
  loadQuizzesVisible: async () => true,
  quizzesVisibleOrThrow: async () => true,
}));
// The page's view only needs to import.
vi.mock('~/hooks', () => ({ useDragReorder: () => ({}), dragRowClass: () => '' }));
vi.mock('@classmoji/ui-components', () => ({ useCallout: () => ({}) }));

const DATABASE_URL = process.env.DATABASE_URL ?? '';
const isLocal = /@(localhost|127\.0\.0\.1)[:/]/.test(DATABASE_URL);
const isSharedDevDb = /\/classmoji(\?|$)/.test(DATABASE_URL);
const RUN = Boolean(DATABASE_URL) && isLocal && !isSharedDevDb;

// Ids that are not strings.
const NOT_IDS: unknown[] = [{}, [], 42, null];
// Orderings that are not lists of string ids.
const NOT_ID_LISTS: unknown[] = [{}, 'x', 42, [{}], [42], [null]];

describe.skipIf(!RUN)('modules action ids (integration)', () => {
  const suite = randomUUID().slice(0, 8);
  let orgId: string | null = null;
  let prisma: Awaited<ReturnType<typeof loadPrisma>>;
  let route: typeof import('../route.tsx');

  const loadPrisma = async () => (await import('@classmoji/database')).default();

  interface Side {
    classroomId: string;
    moduleIds: string[];
    itemIds: string[][];
    assignmentIds: string[][];
    looseFormId: string;
  }
  let X: Side;
  let Y: Side;

  const makeSide = async (label: string, userId: string): Promise<Side> => {
    const classroom = await prisma.classroom.create({
      data: {
        slug: `mdid-${label}-${suite}`,
        git_org_id: orgId!,
        name: `Modules ids ${label} ${suite}`,
        content_namespace: `mdid-${label}-${suite}`,
        content_repo: `content-mdid-${label}-${suite}`,
      },
    });
    const repository = await prisma.repository.create({
      data: {
        classroom_id: classroom.id,
        title: `repo-${suite}`,
        template: 'org/template',
        type: 'INDIVIDUAL',
      },
    });
    const side: Side = {
      classroomId: classroom.id,
      moduleIds: [],
      itemIds: [],
      assignmentIds: [],
      looseFormId: '',
    };
    for (let m = 0; m < 2; m++) {
      const module = await prisma.module.create({
        data: { classroom_id: classroom.id, title: `Module ${m} ${suite}`, position: m },
      });
      side.moduleIds.push(module.id);
      const items: string[] = [];
      const assignments: string[] = [];
      for (let i = 0; i < 2; i++) {
        const form = await prisma.form.create({
          data: {
            classroom_id: classroom.id,
            title: `Form ${m}${i}`,
            slug: `mdid-${label}-${m}-${i}-${suite}`,
            created_by: userId,
          },
        });
        const item = await prisma.moduleItem.create({
          data: { module_id: module.id, item_type: 'FORM', form_id: form.id, position: i },
        });
        items.push(item.id);
        const assignment = await prisma.assignment.create({
          data: {
            module_id: module.id,
            type: 'REPO',
            repository_id: repository.id,
            title: `Assignment ${m}${i} ${suite}`,
            position: i,
          },
        });
        assignments.push(assignment.id);
      }
      side.itemIds.push(items);
      side.assignmentIds.push(assignments);
    }
    const loose = await prisma.form.create({
      data: {
        classroom_id: classroom.id,
        title: 'Loose form',
        slug: `mdid-${label}-loose-${suite}`,
        created_by: userId,
      },
    });
    side.looseFormId = loose.id;
    if (label === 'x') state.classroom = classroom;
    return side;
  };

  beforeAll(async () => {
    prisma = await loadPrisma();
    route = await import('../route.tsx');
    const org = await prisma.gitOrganization.create({
      data: { provider: 'GITHUB', provider_id: `mdid-${suite}`, login: `mdid-org-${suite}` },
    });
    orgId = org.id;
    const user = await prisma.user.create({
      data: { email: `mdid-${suite}@example.test`, name: `Modules ids ${suite}` },
    });
    X = await makeSide('x', user.id);
    Y = await makeSide('y', user.id);
  });

  afterAll(async () => {
    if (orgId) await prisma.gitOrganization.delete({ where: { id: orgId } });
    await prisma.user.deleteMany({ where: { email: `mdid-${suite}@example.test` } });
  });

  const post = (name: string, body: unknown) =>
    route.action({
      params: { class: 'x' },
      request: new Request(`http://localhost/admin/x/modules?/${name}`, {
        method: 'POST',
        body: JSON.stringify(body),
        headers: { 'content-type': 'application/json' },
      }),
    } as never);

  /** Every module, item and assignment row of both classrooms, as stored. */
  const snapshot = async () => {
    const classrooms = { in: [X.classroomId, Y.classroomId] };
    return {
      modules: await prisma.module.findMany({
        where: { classroom_id: classrooms },
        orderBy: { id: 'asc' },
        select: {
          id: true,
          title: true,
          description: true,
          position: true,
          is_published: true,
          is_public: true,
        },
      }),
      items: await prisma.moduleItem.findMany({
        where: { module: { classroom_id: classrooms } },
        orderBy: { id: 'asc' },
        select: { id: true, module_id: true, position: true },
      }),
      assignments: await prisma.assignment.findMany({
        where: { module: { classroom_id: classrooms } },
        orderBy: { id: 'asc' },
        select: { id: true, module_id: true, position: true },
      }),
    };
  };

  /** Run `calls`, each answered with its line and nothing logged as a failure. */
  const expectRefused = async (calls: Array<[string, unknown, string]>) => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      for (const [name, body, line] of calls) {
        expect(await post(name, body), `${name} ${JSON.stringify(body)}`).toEqual({
          error: line,
        });
      }
      expect(logged).not.toHaveBeenCalled();
    } finally {
      logged.mockRestore();
    }
  };

  it('refuses an id that is not a string, in every intent, and changes nothing', async () => {
    const before = await snapshot();
    const calls: Array<[string, unknown, string]> = [];
    for (const id of NOT_IDS) {
      calls.push(
        ['update', { id, title: 'Changed' }, 'Failed to update module. Please try again.'],
        ['delete', { id }, 'Failed to delete module. Please try again.'],
        [
          'setPublished',
          { id, isPublished: true },
          'Failed to update module visibility. Please try again.',
        ],
        [
          'setPublic',
          { id, isPublic: true },
          'Failed to update module site visibility. Please try again.',
        ],
        [
          'addItem',
          { moduleId: id, itemType: 'FORM', targetId: X.looseFormId },
          'Failed to add item. It may already be in this module.',
        ],
        [
          'addItem',
          { moduleId: X.moduleIds[0], itemType: 'FORM', targetId: id },
          'Failed to add item. It may already be in this module.',
        ],
        ['removeItem', { moduleItemId: id }, 'Failed to remove item. Please try again.'],
        [
          'reorderItems',
          { moduleId: id, orderedItemIds: X.itemIds[0] },
          'Failed to reorder items. Please try again.',
        ],
        [
          'reorderAssignments',
          { moduleId: id, orderedAssignmentIds: X.assignmentIds[0] },
          'Failed to reorder assignments. Please try again.',
        ],
        [
          'moveItem',
          { moduleItemId: id, toModuleId: X.moduleIds[1], orderedItemIds: X.itemIds[1] },
          'Failed to move the item. Please try again.',
        ],
        [
          'moveItem',
          {
            moduleItemId: X.itemIds[0][0],
            toModuleId: id,
            orderedItemIds: [...X.itemIds[1], X.itemIds[0][0]],
          },
          'Failed to move the item. Please try again.',
        ],
        [
          'moveAssignment',
          {
            assignmentId: id,
            toModuleId: X.moduleIds[1],
            orderedAssignmentIds: X.assignmentIds[1],
          },
          'Failed to move the assignment. Please try again.',
        ],
        [
          'moveAssignment',
          {
            assignmentId: X.assignmentIds[0][0],
            toModuleId: id,
            orderedAssignmentIds: [...X.assignmentIds[1], X.assignmentIds[0][0]],
          },
          'Failed to move the assignment. Please try again.',
        ]
      );
    }
    await expectRefused(calls);
    expect(await snapshot()).toEqual(before);
  });

  it('refuses an ordering that is not a list of string ids, and changes nothing', async () => {
    const before = await snapshot();
    const calls: Array<[string, unknown, string]> = [];
    for (const ordered of NOT_ID_LISTS) {
      calls.push(
        [
          'reorderItems',
          { moduleId: X.moduleIds[0], orderedItemIds: ordered },
          'Failed to reorder items. Please try again.',
        ],
        [
          'reorderAssignments',
          { moduleId: X.moduleIds[0], orderedAssignmentIds: ordered },
          'Failed to reorder assignments. Please try again.',
        ],
        [
          'moveItem',
          { moduleItemId: X.itemIds[0][0], toModuleId: X.moduleIds[1], orderedItemIds: ordered },
          'Failed to move the item. Please try again.',
        ],
        [
          'moveAssignment',
          {
            assignmentId: X.assignmentIds[0][0],
            toModuleId: X.moduleIds[1],
            orderedAssignmentIds: ordered,
          },
          'Failed to move the assignment. Please try again.',
        ],
        [
          'reorderModules',
          { orderedModuleIds: ordered },
          'Failed to reorder modules. Please try again.',
        ]
      );
    }
    await expectRefused(calls);
    expect(await snapshot()).toEqual(before);
  });

  it('answers each intent its own line for a body that is null', async () => {
    const before = await snapshot();
    const lines: Record<string, string> = {
      update: 'Failed to update module. Please try again.',
      delete: 'Failed to delete module. Please try again.',
      setPublished: 'Failed to update module visibility. Please try again.',
      setPublic: 'Failed to update module site visibility. Please try again.',
      addItem: 'Failed to add item. It may already be in this module.',
      removeItem: 'Failed to remove item. Please try again.',
      reorderItems: 'Failed to reorder items. Please try again.',
      reorderAssignments: 'Failed to reorder assignments. Please try again.',
      moveItem: 'Failed to move the item. Please try again.',
      moveAssignment: 'Failed to move the assignment. Please try again.',
      reorderModules: 'Failed to reorder modules. Please try again.',
    };
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      for (const [name, line] of Object.entries(lines)) {
        expect(await post(name, null), name).toEqual({ error: line });
      }
    } finally {
      logged.mockRestore();
    }
    expect(await snapshot()).toEqual(before);
  });

  it('reorders items and assignments named by string ids', async () => {
    const before = await snapshot();
    expect(
      await post('reorderItems', {
        moduleId: X.moduleIds[0],
        orderedItemIds: [...X.itemIds[0]].reverse(),
      })
    ).toEqual({ success: 'Module order updated' });
    expect(
      await post('reorderAssignments', {
        moduleId: X.moduleIds[0],
        orderedAssignmentIds: [...X.assignmentIds[0]].reverse(),
      })
    ).toEqual({ success: 'Module order updated' });
    const after = await snapshot();
    const position = (rows: Array<{ id: string; position: number }>, id: string) =>
      rows.find(row => row.id === id)?.position;
    expect(position(after.items, X.itemIds[0][0])).toBe(1);
    expect(position(after.assignments, X.assignmentIds[0][0])).toBe(1);
    const ySide = (rows: Array<{ id: string }>, ids: string[]) =>
      rows.filter(row => ids.includes(row.id));
    expect(ySide(after.items, Y.itemIds.flat())).toEqual(ySide(before.items, Y.itemIds.flat()));
    expect(ySide(after.assignments, Y.assignmentIds.flat())).toEqual(
      ySide(before.assignments, Y.assignmentIds.flat())
    );
  });
});
