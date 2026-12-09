/**
 * The module functions that read or write by a caller's id inside a classroom,
 * against a REAL Postgres: each takes only a string id, and an ordering only
 * as a list of string ids. A refused call changes nothing.
 *
 * Classroom X and classroom Y each hold two modules, and each module two form
 * items and two assignments.
 *
 * SAFETY: every fixture is namespaced with a fresh uuid and torn down in
 * afterAll by deleting the git organization (which cascades classrooms →
 * modules → items and assignments, forms, repositories). Nothing is truncated
 * and no pre-existing row is touched.
 *
 * Skipped unless DATABASE_URL names a LOCAL, non-shared database, exactly as
 * moduleItems.form.integration.test.ts does.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { randomUUID } from 'node:crypto';

import getPrisma from '@classmoji/database';
import * as moduleService from '../module.service.ts';

const DATABASE_URL = process.env.DATABASE_URL ?? '';
const isLocal = /@(localhost|127\.0\.0\.1)[:/]/.test(DATABASE_URL);
const isSharedDevDb = /\/classmoji(\?|$)/.test(DATABASE_URL);
const RUN = Boolean(DATABASE_URL) && isLocal && !isSharedDevDb;

// Ids that are not strings (and the empty string, which is no id either).
const NOT_IDS: unknown[] = [{}, [], 42, null, ''];
// Orderings that are not lists of string ids.
const NOT_ID_LISTS: unknown[] = [{}, 'x', 42, [{}], [42], [null]];

describe.skipIf(!RUN)('ids in module calls (integration)', () => {
  const suite = randomUUID().slice(0, 8);
  const prisma = getPrisma();
  let orgId: string;
  let userId: string;

  interface Side {
    classroomId: string;
    moduleIds: string[];
    itemIds: string[][];
    formIds: string[];
  }
  let X: Side;
  let Y: Side;

  const makeSide = async (label: string): Promise<Side> => {
    const classroom = await prisma.classroom.create({
      data: {
        slug: `msid-${label}-${suite}`,
        git_org_id: orgId,
        name: `Module ids ${label} ${suite}`,
        content_namespace: `msid-${label}-${suite}`,
        content_repo: `content-msid-${label}-${suite}`,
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
    const side: Side = { classroomId: classroom.id, moduleIds: [], itemIds: [], formIds: [] };
    for (let m = 0; m < 2; m++) {
      const module = await prisma.module.create({
        data: { classroom_id: classroom.id, title: `Module ${m} ${suite}`, position: m },
      });
      side.moduleIds.push(module.id);
      const items: string[] = [];
      for (let i = 0; i < 2; i++) {
        const form = await prisma.form.create({
          data: {
            classroom_id: classroom.id,
            title: `Form ${m}${i}`,
            slug: `msid-${label}-${m}-${i}-${suite}`,
            created_by: userId,
          },
        });
        side.formIds.push(form.id);
        const item = await prisma.moduleItem.create({
          data: { module_id: module.id, item_type: 'FORM', form_id: form.id, position: i },
        });
        items.push(item.id);
        await prisma.assignment.create({
          data: {
            module_id: module.id,
            type: 'REPO',
            repository_id: repository.id,
            title: `Assignment ${m}${i} ${suite}`,
            position: i,
          },
        });
      }
      side.itemIds.push(items);
    }
    // One form in no module yet, for addItem.
    const loose = await prisma.form.create({
      data: {
        classroom_id: classroom.id,
        title: 'Loose form',
        slug: `msid-${label}-loose-${suite}`,
        created_by: userId,
      },
    });
    side.formIds.push(loose.id);
    return side;
  };

  beforeAll(async () => {
    const org = await prisma.gitOrganization.create({
      data: { provider: 'GITHUB', provider_id: `msid-${suite}`, login: `msid-org-${suite}` },
    });
    orgId = org.id;
    const user = await prisma.user.create({
      data: { email: `msid-${suite}@example.test`, name: `Module ids ${suite}` },
    });
    userId = user.id;
    X = await makeSide('x');
    Y = await makeSide('y');
  });

  afterAll(async () => {
    if (orgId) await prisma.gitOrganization.delete({ where: { id: orgId } });
    await prisma.user.deleteMany({ where: { email: `msid-${suite}@example.test` } });
  });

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

  it('listModuleContents finds nothing for an id that is not a string', async () => {
    for (const id of NOT_IDS) {
      expect(await moduleService.listModuleContents(id as string, X.classroomId)).toBeNull();
    }
    expect(await moduleService.listModuleContents(X.moduleIds[0], {} as never)).toBeNull();
    expect((await moduleService.listModuleContents(X.moduleIds[0], X.classroomId))?.id).toBe(
      X.moduleIds[0]
    );
  });

  it('refuses a module id that is not a string, and changes nothing', async () => {
    const before = await snapshot();
    for (const id of NOT_IDS) {
      const moduleId = id as string;
      const calls: Array<() => Promise<unknown>> = [
        () => moduleService.updateForClassroom(moduleId, X.classroomId, { title: 'Changed' }, null),
        () => moduleService.deleteById(moduleId, X.classroomId, {}, null),
        () => moduleService.setPublished(moduleId, true, X.classroomId, null),
        () => moduleService.setPublic(moduleId, true, X.classroomId, null),
        () => moduleService.addItem(moduleId, 'FORM', X.formIds[4], X.classroomId, null),
        () => moduleService.reorderItems(moduleId, X.itemIds[0], X.classroomId, null),
        () =>
          moduleService.moveItemToModule(
            X.itemIds[0][0],
            moduleId,
            [...X.itemIds[1], X.itemIds[0][0]],
            X.classroomId,
            null
          ),
        () => moduleService.moveItemToModuleEnd(X.itemIds[0][0], moduleId, X.classroomId, null),
      ];
      for (const call of calls) {
        await expect(call()).rejects.toThrow('Module not found in classroom');
      }
    }
    expect(await snapshot()).toEqual(before);
  });

  it('refuses a target or item id that is not a string, and changes nothing', async () => {
    const before = await snapshot();
    for (const id of NOT_IDS) {
      await expect(
        moduleService.addItem(X.moduleIds[0], 'FORM', id as string, X.classroomId, null)
      ).rejects.toThrow('Module item target not found in classroom');
      await expect(moduleService.removeItem(id as string, X.classroomId, null)).rejects.toThrow(
        'Module item not found in classroom'
      );
      await expect(
        moduleService.moveItemToModule(
          id as string,
          X.moduleIds[1],
          X.itemIds[1],
          X.classroomId,
          null
        )
      ).rejects.toThrow('Module item not found in classroom');
      await expect(
        moduleService.moveItemToModuleEnd(id as string, X.moduleIds[1], X.classroomId, null)
      ).rejects.toThrow('Module item not found in classroom');
    }
    expect(await snapshot()).toEqual(before);
  });

  it('refuses an ordering that is not a list of string ids, and changes nothing', async () => {
    const before = await snapshot();
    for (const ordered of NOT_ID_LISTS) {
      await expect(
        moduleService.reorderItems(X.moduleIds[0], ordered as never, X.classroomId, null)
      ).rejects.toThrow('Ordered item ids must match module items');
      await expect(
        moduleService.moveItemToModule(
          X.itemIds[0][0],
          X.moduleIds[1],
          ordered as never,
          X.classroomId,
          null
        )
      ).rejects.toThrow('Ordered item ids must match module items');
      await expect(
        moduleService.reorderModules(X.classroomId, ordered as never, null)
      ).rejects.toThrow('Ordered module ids must match the classroom modules');
    }
    await expect(moduleService.reorderModules({} as never, [...X.moduleIds], null)).rejects.toThrow(
      'Ordered module ids must match the classroom modules'
    );
    expect(await snapshot()).toEqual(before);
  });

  it('reorders items and modules named by string ids', async () => {
    const before = await snapshot();
    await moduleService.reorderItems(
      X.moduleIds[0],
      [...X.itemIds[0]].reverse(),
      X.classroomId,
      null
    );
    await moduleService.reorderModules(X.classroomId, [...X.moduleIds].reverse(), null);
    const after = await snapshot();
    const position = (rows: Array<{ id: string; position: number }>, id: string) =>
      rows.find(row => row.id === id)?.position;
    expect(position(after.items, X.itemIds[0][0])).toBe(1);
    expect(position(after.items, X.itemIds[0][1])).toBe(0);
    expect(position(after.modules, X.moduleIds[0])).toBe(1);
    expect(position(after.modules, X.moduleIds[1])).toBe(0);
    const ySide = (rows: Array<{ id: string }>, ids: string[]) =>
      rows.filter(row => ids.includes(row.id));
    expect(ySide(after.items, Y.itemIds.flat())).toEqual(ySide(before.items, Y.itemIds.flat()));
    expect(ySide(after.modules, Y.moduleIds)).toEqual(ySide(before.modules, Y.moduleIds));
  });
});
