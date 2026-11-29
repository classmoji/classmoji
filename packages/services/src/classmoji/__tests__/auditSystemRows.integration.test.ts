/**
 * System rows (written by a scheduled job or a webhook: no user) against a
 * REAL Postgres: what `recordSystem` writes, the CHECKs that hold the shape
 * (audit_logs_system_actor_check, audit_logs_role_required_check,
 * audit_logs_system_role_check, audit_logs_system_action_check), that
 * a counted read never merges into or with a system row, and what deleting a
 * classroom or a user does to them.
 *
 * SAFETY: fixtures are namespaced with a fresh uuid and torn down in afterAll
 * (deleting the classrooms cascades their audit rows). Skipped unless
 * DATABASE_URL names a LOCAL, non-shared database, like the other
 * integration tests here.
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { randomUUID } from 'node:crypto';

import getPrisma from '@classmoji/database';
import * as audit from '../audit.service.ts';

const DATABASE_URL = process.env.DATABASE_URL ?? '';
const isLocal = /@(localhost|127\.0\.0\.1)[:/]/.test(DATABASE_URL);
const isSharedDevDb = /\/classmoji(\?|$)/.test(DATABASE_URL);
const RUN = Boolean(DATABASE_URL) && isLocal && !isSharedDevDb;

describe.skipIf(!RUN)('system audit rows (integration)', () => {
  const suite = randomUUID().slice(0, 8);
  const prisma = getPrisma();
  let orgId: string;
  let classX: string;
  let userA: string;
  let resource: string;
  const madeClassrooms: string[] = [];
  const madeUsers: string[] = [];

  const makeClassroom = async (label: string) => {
    const id = (
      await prisma.classroom.create({
        data: {
          slug: `audit-sys-${label}-${suite}`,
          git_org_id: orgId,
          name: `Audit system ${label} ${suite}`,
          content_namespace: `audit-sys-${label}-${suite}`,
          content_repo: `content-audit-sys-${label}-${suite}`,
        },
      })
    ).id;
    madeClassrooms.push(id);
    return id;
  };

  const makeUser = async (label: string) => {
    const id = (
      await prisma.user.create({
        data: { email: `audit-sys-${suite}-${label}@example.test`, name: `Audit ${label}` },
      })
    ).id;
    madeUsers.push(id);
    return id;
  };

  beforeAll(async () => {
    const org = await prisma.gitOrganization.create({
      data: { provider: 'GITHUB', provider_id: `audit-sys-${suite}`, login: `audit-sys-${suite}` },
    });
    orgId = org.id;
    classX = await makeClassroom('x');
    userA = await makeUser('a');
  });

  afterAll(async () => {
    if (orgId) await prisma.gitOrganization.delete({ where: { id: orgId } }).catch(() => {});
    await prisma.user.deleteMany({ where: { id: { in: madeUsers } } }).catch(() => {});
  });

  beforeEach(() => {
    resource = randomUUID();
  });

  const system = (over: Partial<audit.SystemAuditInput> = {}): audit.SystemAuditInput => ({
    classroomId: classX,
    action: 'UPDATE',
    resourceType: 'PAGES',
    resourceId: resource,
    source: 'content-checkpoint',
    data: { commit: 'abc123' },
    ...over,
  });

  const rowsFor = (classroomId = classX) =>
    prisma.auditLog.findMany({
      where: { classroom_id: classroomId, resource_id: resource },
      orderBy: { timestamp: 'asc' },
    });

  /** A raw insert, past every writer, to hit the CHECKs alone. */
  const rawInsert = (userId: string | null, role: string | null, action: string, data: unknown) =>
    prisma.$executeRawUnsafe(
      `INSERT INTO audit_logs ("id", "classroom_id", "user_id", "role", "action", "resource_type", "resource_id", "data")
       VALUES ($1, $2, $3, $4::"Role", $5::"AuditLogAction", 'PAGES', $6, $7::jsonb)`,
      randomUUID(),
      classX,
      userId,
      role,
      action,
      resource,
      data === undefined ? null : JSON.stringify(data)
    );

  describe('recordSystem', () => {
    it('writes a row with no user and no role, the marker and its source', async () => {
      expect(await audit.recordSystem(system())).toEqual({ written: true });
      const [row] = await rowsFor();
      expect(row).toMatchObject({
        user_id: null,
        role: null,
        action: 'UPDATE',
        resource_type: 'PAGES',
        resource_id: resource,
        count: 1,
        data: { commit: 'abc123', actor: 'system', tool: 'content-checkpoint' },
      });
    });

    it('N identical system rows are N rows, each count 1 (never merged)', async () => {
      for (let i = 0; i < 3; i++) await audit.recordSystem(system({ action: 'COLLAB_CHECKPOINT' }));
      const rows = await rowsFor();
      expect(rows.map(r => r.count)).toEqual([1, 1, 1]);
    });

    it('a failed write (an unknown classroom) is tried twice and answers written: false', async () => {
      const error = vi.spyOn(console, 'error').mockImplementation(() => {});
      try {
        const result = await audit.recordSystem(system({ classroomId: randomUUID() }));
        expect(result.written).toBe(false);
        expect(error.mock.calls.filter(c => c[0] === 'audit_miss')).toHaveLength(1);
      } finally {
        error.mockRestore();
      }
    });
  });

  describe('the CHECKs', () => {
    it.each([
      ['no data', undefined],
      ['empty data', {}],
      ['another actor', { actor: 'x' }],
      ['an array', ['system']],
      ['a string', 'system'],
    ])('refuse a null user with %s', async (_label, data) => {
      await expect(rawInsert(null, null, 'UPDATE', data)).rejects.toThrow(
        /audit_logs_system_actor_check/
      );
    });

    it('refuse the marker on a row with a user', async () => {
      await expect(
        rawInsert(userA, 'TEACHER', 'UPDATE', { actor: 'system', tool: 'x' })
      ).rejects.toThrow(/audit_logs_system_actor_check/);
    });

    it('still refuse a null role on a change by a user, whatever its data', async () => {
      for (const data of [undefined, {}, { tool: 'x' }]) {
        await expect(rawInsert(userA, null, 'CREATE', data)).rejects.toThrow(
          /audit_logs_role_required_check/
        );
      }
    });

    it('accept a null user with the marker and no role, and a user row with an actor key of its own', async () => {
      await expect(rawInsert(null, null, 'DELETE', { actor: 'system', tool: 't' })).resolves.toBe(
        1
      );
      await expect(rawInsert(userA, 'OWNER', 'UPDATE', { actor: 'teacher' })).resolves.toBe(1);
      await expect(rawInsert(userA, null, 'ACCESS_DENIED', null)).resolves.toBe(1);
    });

    const marker = { actor: 'system', tool: 't' };

    it.each(['OWNER', 'TEACHER', 'ASSISTANT', 'STUDENT'])(
      'refuse a system row with the role %s',
      async role => {
        await expect(rawInsert(null, role, 'UPDATE', marker)).rejects.toThrow(
          /audit_logs_system_role_check/
        );
      }
    );

    it.each(['VIEW', 'ACCESS_DENIED', 'COLLAB_JOIN', 'COLLAB_LEAVE'])(
      'refuse a system row whose action is %s',
      async action => {
        await expect(rawInsert(null, null, action, marker)).rejects.toThrow(
          /audit_logs_system_action_check/
        );
      }
    );

    it.each(['CREATE', 'UPDATE', 'DELETE', 'COLLAB_CHECKPOINT'])(
      'accept a system row whose action is %s',
      async action => {
        await expect(rawInsert(null, null, action, marker)).resolves.toBe(1);
      }
    );

    it('leave rows with a user as they were: reads, refusals and changes', async () => {
      await expect(rawInsert(userA, 'TEACHER', 'VIEW', { tool: 'x' })).resolves.toBe(1);
      await expect(rawInsert(userA, 'STUDENT', 'COLLAB_JOIN', { tool: 'x' })).resolves.toBe(1);
      await expect(rawInsert(userA, 'OWNER', 'ACCESS_DENIED', null)).resolves.toBe(1);
      await expect(rawInsert(userA, null, 'ACCESS_DENIED', { tool: 'gate' })).resolves.toBe(1);
      await expect(rawInsert(userA, 'TEACHER', 'DELETE', { tool: 'x' })).resolves.toBe(1);
    });
  });

  describe('counted reads and system rows', () => {
    it('a read never merges into a system row on the same resource', async () => {
      await audit.recordSystem(system());
      await audit.create({
        user_id: userA,
        classroom_id: classX,
        role: 'TEACHER',
        resource_type: 'PAGES',
        resource_id: resource,
        action: 'VIEW',
        data: { tool: 'test.read' },
      });
      await audit.create({
        user_id: userA,
        classroom_id: classX,
        role: 'TEACHER',
        resource_type: 'PAGES',
        resource_id: resource,
        action: 'VIEW',
        data: { tool: 'test.read' },
      });
      const rows = await rowsFor();
      expect(rows.map(r => [r.user_id, r.action, r.count])).toEqual([
        [null, 'UPDATE', 1],
        [userA, 'VIEW', 2],
      ]);
    });

    it('a system row written after a read leaves the read’s count alone', async () => {
      const read = {
        user_id: userA,
        classroom_id: classX,
        role: 'TEACHER',
        resource_type: 'PAGES' as const,
        resource_id: resource,
        action: 'VIEW' as const,
        data: { tool: 'test.read' },
      };
      await audit.create(read);
      await audit.recordSystem(system());
      const rows = await rowsFor();
      expect(rows.find(r => r.user_id === userA)?.count).toBe(1);
      expect(rows.filter(r => r.user_id === null)).toHaveLength(1);
    });
  });

  describe('deleting', () => {
    it('a classroom deletes its system rows', async () => {
      const classY = await makeClassroom(`y-${randomUUID().slice(0, 4)}`);
      await audit.recordSystem(system({ classroomId: classY }));
      expect(await rowsFor(classY)).toHaveLength(1);
      await prisma.classroom.delete({ where: { id: classY } });
      expect(await rowsFor(classY)).toHaveLength(0);
    });

    it('a user deletes only their own rows, never a system row', async () => {
      const userB = await makeUser(`b-${randomUUID().slice(0, 4)}`);
      await audit.recordSystem(system());
      await audit.create({
        user_id: userB,
        classroom_id: classX,
        role: 'STUDENT',
        resource_type: 'PAGES',
        resource_id: resource,
        action: 'UPDATE',
        data: { tool: 'test.write' },
      });
      expect(await rowsFor()).toHaveLength(2);
      await prisma.user.delete({ where: { id: userB } });
      const left = await rowsFor();
      expect(left.map(r => [r.user_id, r.data])).toEqual([
        [null, { commit: 'abc123', actor: 'system', tool: 'content-checkpoint' }],
      ]);
    });
  });
});
