/**
 * The form and assignment functions that read or write one row by a caller's
 * id inside a classroom, against a REAL Postgres: each takes only a string id.
 *
 * Classroom X holds three forms and three assignments, classroom Y the same.
 *
 * SAFETY: every fixture is namespaced with a fresh uuid and torn down in
 * afterAll by deleting the git organization (which cascades classrooms →
 * forms, modules → assignments, repositories). Nothing is truncated and no
 * pre-existing row is touched.
 *
 * Skipped unless DATABASE_URL names a LOCAL, non-shared database, exactly as
 * moduleItems.form.integration.test.ts does.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { randomUUID } from 'node:crypto';

import getPrisma from '@classmoji/database';
import * as assignmentService from '../assignment.service.ts';
import * as formService from '../form.service.ts';
import { isScopedId } from '../scopedId.ts';

const DATABASE_URL = process.env.DATABASE_URL ?? '';
const isLocal = /@(localhost|127\.0\.0\.1)[:/]/.test(DATABASE_URL);
const isSharedDevDb = /\/classmoji(\?|$)/.test(DATABASE_URL);
const RUN = Boolean(DATABASE_URL) && isLocal && !isSharedDevDb;

// Ids that are not strings (and the empty string, which is no id either).
const NOT_IDS: unknown[] = [{}, [], 42, null, ''];
// Lists that are not lists of string ids.
const NOT_ID_LISTS: unknown[] = [null, {}, 'abc', 42, [{}], [42], [null]];
const LINK_REFUSALS = {
  page_ids: 'Linked pages must be a list of page ids',
  slide_ids: 'Linked slide decks must be a list of deck ids',
} as const;

describe('isScopedId', () => {
  it('takes a non-empty string and nothing else', () => {
    expect(isScopedId('3f1c')).toBe(true);
    for (const value of [...NOT_IDS, undefined]) expect(isScopedId(value)).toBe(false);
  });
});

describe.skipIf(!RUN)('ids in classroom-scoped form and assignment calls (integration)', () => {
  const suite = randomUUID().slice(0, 8);
  const prisma = getPrisma();
  let orgId: string;

  interface Side {
    classroomId: string;
    repositoryId: string;
    moduleId: string;
    formIds: string[];
    assignmentIds: string[];
  }
  let X: Side;
  let Y: Side;

  const makeSide = async (label: string, userId: string): Promise<Side> => {
    const classroom = await prisma.classroom.create({
      data: {
        slug: `sid-${label}-${suite}`,
        git_org_id: orgId,
        name: `Scoped ids ${label} ${suite}`,
        content_namespace: `sid-${label}-${suite}`,
        content_repo: `content-sid-${label}-${suite}`,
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
    const module = await prisma.module.create({
      data: { classroom_id: classroom.id, title: `Module ${suite}` },
    });
    const formIds: string[] = [];
    const assignmentIds: string[] = [];
    for (let i = 0; i < 3; i++) {
      const form = await prisma.form.create({
        data: {
          classroom_id: classroom.id,
          title: `Form ${i}`,
          slug: `sid-${label}-${i}-${suite}`,
          created_by: userId,
        },
      });
      formIds.push(form.id);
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
    return {
      classroomId: classroom.id,
      repositoryId: repository.id,
      moduleId: module.id,
      formIds,
      assignmentIds,
    };
  };

  beforeAll(async () => {
    const org = await prisma.gitOrganization.create({
      data: { provider: 'GITHUB', provider_id: `sid-${suite}`, login: `sid-org-${suite}` },
    });
    orgId = org.id;
    const user = await prisma.user.create({
      data: { email: `sid-${suite}@example.test`, name: `Scoped ids ${suite}` },
    });
    X = await makeSide('x', user.id);
    Y = await makeSide('y', user.id);
  });

  afterAll(async () => {
    if (orgId) await prisma.gitOrganization.delete({ where: { id: orgId } });
    await prisma.user.deleteMany({ where: { email: `sid-${suite}@example.test` } });
  });

  const formStatuses = async (side: Side) =>
    (
      await prisma.form.findMany({
        where: { classroom_id: side.classroomId },
        orderBy: { slug: 'asc' },
        select: { status: true },
      })
    ).map(row => row.status);

  const assignmentRows = async (side: Side) =>
    prisma.assignment.findMany({
      where: { module: { classroom_id: side.classroomId } },
      orderBy: { title: 'asc' },
      select: { id: true, title: true },
    });

  describe('form.quickUpdate', () => {
    it('refuses an id that is not a string, and changes no form', async () => {
      for (const formId of NOT_IDS) {
        await expect(
          formService.quickUpdate(
            formId as string,
            { status: 'CLOSED' },
            { classroomId: X.classroomId }
          )
        ).rejects.toMatchObject({ code: formService.FORM_NOT_FOUND });
      }
      await expect(
        formService.quickUpdate({} as never, { status: 'CLOSED' })
      ).rejects.toMatchObject({ code: formService.FORM_NOT_FOUND });
      expect(await formStatuses(X)).toEqual(['DRAFT', 'DRAFT', 'DRAFT']);
      expect(await formStatuses(Y)).toEqual(['DRAFT', 'DRAFT', 'DRAFT']);
    });

    it('refuses a classroom id that is not a string', async () => {
      await expect(
        formService.quickUpdate(X.formIds[0], { status: 'CLOSED' }, { classroomId: {} as never })
      ).rejects.toMatchObject({ code: formService.FORM_NOT_FOUND });
      expect(await formStatuses(X)).toEqual(['DRAFT', 'DRAFT', 'DRAFT']);
    });

    it('changes the one form named', async () => {
      const updated = await formService.quickUpdate(
        X.formIds[1],
        { status: 'CLOSED' },
        { classroomId: X.classroomId }
      );
      expect(updated.status).toBe('CLOSED');
      expect(await formStatuses(X)).toEqual(['DRAFT', 'CLOSED', 'DRAFT']);
      expect(await formStatuses(Y)).toEqual(['DRAFT', 'DRAFT', 'DRAFT']);
      await formService.quickUpdate(X.formIds[1], { status: 'DRAFT' });
    });
  });

  describe('form.deleteForm', () => {
    it('refuses an id that is not a string, and deletes no form', async () => {
      for (const formId of NOT_IDS) {
        await expect(
          formService.deleteForm(formId as string, { classroomId: X.classroomId })
        ).rejects.toMatchObject({ code: formService.FORM_NOT_FOUND });
      }
      await expect(formService.deleteForm({} as never)).rejects.toMatchObject({
        code: formService.FORM_NOT_FOUND,
      });
      expect(await formStatuses(X)).toHaveLength(3);
      expect(await formStatuses(Y)).toHaveLength(3);
    });

    it('deletes the one form named', async () => {
      await formService.deleteForm(X.formIds[2], { classroomId: X.classroomId });
      const left = await prisma.form.findMany({
        where: { classroom_id: X.classroomId },
        select: { id: true },
      });
      expect(left.map(row => row.id).sort()).toEqual([X.formIds[0], X.formIds[1]].sort());
      expect(await formStatuses(Y)).toHaveLength(3);
    });
  });

  describe('assignment.findByIdInClassroom', () => {
    it('finds nothing for an id that is not a string', async () => {
      for (const id of NOT_IDS) {
        expect(await assignmentService.findByIdInClassroom(id as string, X.classroomId)).toBeNull();
      }
      expect(
        await assignmentService.findByIdInClassroom(X.assignmentIds[0], {} as never)
      ).toBeNull();
    });

    it('finds the assignment named, and refuses an assignment id of another classroom', async () => {
      const found = await assignmentService.findByIdInClassroom(X.assignmentIds[0], X.classroomId);
      expect(found?.id).toBe(X.assignmentIds[0]);
      expect(
        await assignmentService.findByIdInClassroom(X.assignmentIds[0], Y.classroomId)
      ).toBeNull();
    });
  });

  describe('assignment.updateInClassroom', () => {
    it('refuses an id that is not a string, and changes no assignment', async () => {
      const before = await assignmentRows(X);
      for (const id of NOT_IDS) {
        await expect(
          assignmentService.updateInClassroom(id as string, X.classroomId, { title: 'Changed' })
        ).rejects.toThrow('Assignment not found in classroom');
      }
      expect(await assignmentRows(X)).toEqual(before);
    });

    it('refuses an instructions page id that is not a string', async () => {
      // A page linked to the assignment, so the id check is what refuses it.
      const user = await prisma.user.findFirstOrThrow({
        where: { email: `sid-${suite}@example.test` },
        select: { id: true },
      });
      const page = await prisma.page.create({
        data: {
          classroom_id: X.classroomId,
          title: `Instructions ${suite}`,
          content_path: `pages/instructions-${suite}`,
          created_by: user.id,
        },
      });
      await prisma.pageLink.create({
        data: { page_id: page.id, assignment_id: X.assignmentIds[0] },
      });
      const links = () =>
        prisma.pageLink.findMany({
          where: { assignment_id: X.assignmentIds[0] },
          select: { page_id: true, order: true },
        });
      const linksBefore = await links();
      const before = await assignmentRows(X);
      await expect(
        assignmentService.updateInClassroom(X.assignmentIds[0], X.classroomId, {
          title: 'Changed',
          instructions_page_id: {} as never,
        })
      ).rejects.toThrow("The instructions page must be one of the assignment's linked pages");
      // Refused inside the update's transaction: the title did not change either.
      expect(await assignmentRows(X)).toEqual(before);
      expect(await links()).toEqual(linksBefore);
    });

    it('refuses linked page or deck ids that are not a list of string ids, and changes no link', async () => {
      const links = () =>
        prisma.pageLink.findMany({
          where: { assignment_id: X.assignmentIds[0] },
          select: { page_id: true, order: true },
        });
      const linksBefore = await links();
      const before = await assignmentRows(X);
      for (const ids of NOT_ID_LISTS) {
        for (const [key, refusal] of Object.entries(LINK_REFUSALS)) {
          await expect(
            assignmentService.updateInClassroom(X.assignmentIds[0], X.classroomId, {
              title: 'Changed',
              [key]: ids,
            } as never)
          ).rejects.toThrow(refusal);
        }
      }
      expect(await assignmentRows(X)).toEqual(before);
      expect(await links()).toEqual(linksBefore);
    });
  });

  describe('assignment.updateInClassroom links', () => {
    it('leaves the links alone when no list is given, and removes them all for an empty list', async () => {
      const links = () => prisma.pageLink.count({ where: { assignment_id: X.assignmentIds[0] } });
      const linked = await links();
      expect(linked).toBeGreaterThan(0);
      await assignmentService.updateInClassroom(X.assignmentIds[0], X.classroomId, {
        description: `Unchanged links ${suite}`,
      });
      expect(await links()).toBe(linked);
      await assignmentService.updateInClassroom(X.assignmentIds[0], X.classroomId, {
        page_ids: [],
      });
      expect(await links()).toBe(0);
    });
  });

  describe('assignment.createInClassroom', () => {
    it('refuses a target id that is not a string, and creates nothing', async () => {
      const before = await assignmentRows(X);
      for (const repositoryId of [{}, [], 42]) {
        await expect(
          assignmentService.createInClassroom(X.classroomId, {
            module_id: X.moduleId,
            type: 'REPO',
            repository_id: repositoryId as never,
            title: `Created ${suite}`,
          } as never)
        ).rejects.toThrow('Target not found in classroom');
      }
      expect(await assignmentRows(X)).toEqual(before);
    });

    it('refuses an instructions page id that is not a string, and creates nothing', async () => {
      const before = await assignmentRows(X);
      for (const pageId of [{}, [], 42]) {
        await expect(
          assignmentService.createInClassroom(X.classroomId, {
            module_id: X.moduleId,
            type: 'REPO',
            repository_id: X.repositoryId,
            title: `Created ${suite}`,
            instructions_page_id: pageId as never,
          } as never)
        ).rejects.toThrow("The instructions page must be one of the assignment's linked pages");
      }
      expect(await assignmentRows(X)).toEqual(before);
    });

    it('refuses a module id that is missing or not a string, and creates nothing', async () => {
      const before = await assignmentRows(X);
      for (const moduleId of [undefined, ...NOT_IDS]) {
        await expect(
          assignmentService.createInClassroom(X.classroomId, {
            module_id: moduleId,
            type: 'REPO',
            repository_id: X.repositoryId,
            title: `Created ${suite}`,
          } as never)
        ).rejects.toThrow('A module is required');
      }
      expect(await assignmentRows(X)).toEqual(before);
    });

    it('refuses a target id that is not a string, falsy ones included', async () => {
      const before = await assignmentRows(X);
      for (const key of ['repository_id', 'quiz_id', 'form_id']) {
        for (const id of [0, false, '']) {
          await expect(
            assignmentService.createInClassroom(X.classroomId, {
              module_id: X.moduleId,
              type: 'REPO',
              repository_id: X.repositoryId,
              title: `Created ${suite}`,
              [key]: id,
            } as never)
          ).rejects.toThrow('Target not found in classroom');
        }
      }
      expect(await assignmentRows(X)).toEqual(before);
    });

    it('refuses linked page or deck ids that are not a list of string ids, and creates nothing', async () => {
      const before = await assignmentRows(X);
      for (const ids of NOT_ID_LISTS) {
        for (const [key, refusal] of Object.entries(LINK_REFUSALS)) {
          await expect(
            assignmentService.createInClassroom(X.classroomId, {
              module_id: X.moduleId,
              type: 'REPO',
              repository_id: X.repositoryId,
              title: `Created ${suite}`,
              [key]: ids,
            } as never)
          ).rejects.toThrow(refusal);
        }
      }
      expect(await assignmentRows(X)).toEqual(before);
    });

    it('creates with linked pages named by string ids, an empty list or none', async () => {
      const user = await prisma.user.findFirstOrThrow({
        where: { email: `sid-${suite}@example.test` },
        select: { id: true },
      });
      const page = await prisma.page.create({
        data: {
          classroom_id: X.classroomId,
          title: `Linked ${suite}`,
          content_path: `pages/linked-${suite}`,
          created_by: user.id,
        },
      });
      const cases: Array<[string[] | undefined, number]> = [
        [[page.id], 1],
        [[], 0],
        [undefined, 0],
      ];
      for (const [index, [pageIds, linked]] of cases.entries()) {
        const created = await assignmentService.createInClassroom(X.classroomId, {
          module_id: X.moduleId,
          type: 'REPO',
          repository_id: X.repositoryId,
          title: `Linked ${index} ${suite}`,
          ...(pageIds !== undefined ? { page_ids: pageIds, slide_ids: [] } : {}),
        } as never);
        expect(await prisma.pageLink.count({ where: { assignment_id: created.id } })).toBe(linked);
        await assignmentService.deleteInClassroom(created.id, X.classroomId);
      }
    });
  });

  describe('assignment reorder and moves', () => {
    const placement = async () =>
      prisma.assignment.findMany({
        where: { module: { classroom_id: { in: [X.classroomId, Y.classroomId] } } },
        orderBy: { id: 'asc' },
        select: { id: true, module_id: true, position: true },
      });

    it('refuses a module or assignment id that is not a string, and moves nothing', async () => {
      const before = await placement();
      for (const id of [{}, [], 42]) {
        await expect(
          assignmentService.reorderInModule(id as never, X.assignmentIds, X.classroomId, null)
        ).rejects.toThrow('Module not found in classroom');
        await expect(
          assignmentService.moveToModule(
            X.assignmentIds[0],
            id as never,
            X.assignmentIds,
            X.classroomId,
            null
          )
        ).rejects.toThrow('Module not found in classroom');
        await expect(
          assignmentService.moveToModule(
            id as never,
            X.moduleId,
            X.assignmentIds,
            X.classroomId,
            null
          )
        ).rejects.toThrow('Assignment not found in classroom');
        await expect(
          assignmentService.moveToModuleEnd(X.assignmentIds[0], id as never, X.classroomId)
        ).rejects.toThrow('Module not found in classroom');
        await expect(
          assignmentService.moveToModuleEnd(id as never, X.moduleId, X.classroomId)
        ).rejects.toThrow('Assignment not found in classroom');
      }
      expect(await placement()).toEqual(before);
    });

    it('refuses an ordering that is not a list of string ids, and moves nothing', async () => {
      const before = await placement();
      for (const ordered of [{}, 'x', [{}], [42], [null]]) {
        await expect(
          assignmentService.reorderInModule(X.moduleId, ordered as never, X.classroomId, null)
        ).rejects.toThrow('Ordered assignment ids must match the module assignments');
        await expect(
          assignmentService.moveToModule(
            X.assignmentIds[0],
            X.moduleId,
            ordered as never,
            X.classroomId,
            null
          )
        ).rejects.toThrow('Ordered assignment ids must match the module assignments');
      }
      expect(await placement()).toEqual(before);
    });
  });

  describe('assignment.deleteInClassroom', () => {
    it('refuses an id that is not a string, and deletes no assignment', async () => {
      for (const id of NOT_IDS) {
        await expect(
          assignmentService.deleteInClassroom(id as string, X.classroomId)
        ).rejects.toThrow('Assignment not found in classroom');
      }
      await expect(
        assignmentService.deleteInClassroom(X.assignmentIds[0], {} as never)
      ).rejects.toThrow('Assignment not found in classroom');
      expect(await assignmentRows(X)).toHaveLength(3);
      expect(await assignmentRows(Y)).toHaveLength(3);
    });

    it('deletes the one assignment named', async () => {
      await assignmentService.deleteInClassroom(X.assignmentIds[2], X.classroomId);
      expect((await assignmentRows(X)).map(row => row.id).sort()).toEqual(
        [X.assignmentIds[0], X.assignmentIds[1]].sort()
      );
      expect(await assignmentRows(Y)).toHaveLength(3);
    });
  });
});
