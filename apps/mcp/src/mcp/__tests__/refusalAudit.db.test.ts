/**
 * Refusal rows against a REAL Postgres, through the real registry and the real
 * services: a refusal repeated within the audit service's window is ONE row
 * whose `count` is the number of refusals, for a member (ACCESS_DENIED with
 * their role) and for someone with no role in the classroom (the day's
 * non-member row).
 *
 * SAFETY: fixtures are namespaced with a fresh uuid and torn down in afterAll
 * (deleting the org cascades its classrooms and their audit rows). Skipped
 * unless DATABASE_URL names a LOCAL, non-shared database.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { z } from 'zod';

const DATABASE_URL = process.env.DATABASE_URL ?? '';
const isLocal = /@(localhost|127\.0\.0\.1)[:/]/.test(DATABASE_URL);
const isSharedDevDb = /\/classmoji(\?|$)/.test(DATABASE_URL);
const RUN = Boolean(DATABASE_URL) && isLocal && !isSharedDevDb;

describe.skipIf(!RUN)('refusal rows (database)', () => {
  const suite = randomUUID().slice(0, 8);
  let prisma: Awaited<ReturnType<typeof loadPrisma>>;
  let orgId = '';
  let classroomId = '';
  let studentId = '';
  let strangerId = '';

  async function loadPrisma() {
    return (await import('@classmoji/database')).default();
  }

  async function call(userId: string) {
    const { buildMcpServer } = await import('../registry.ts');
    const { resetRateLimits } = await import('../rateLimit.ts');
    resetRateLimits();
    const server = buildMcpServer({
      userId,
      clientId: 'db-test-client',
      scopes: new Set(['read']),
    } as never);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'refusal-db-test', version: '0.0.0' });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    try {
      return (await client.callTool({
        name: 't_db_staff_read',
        arguments: { classroom: `refusal-${suite}/refusal-${suite}` },
      })) as { isError?: boolean; content: Array<{ text: string }> };
    } finally {
      await client.close();
    }
  }

  beforeAll(async () => {
    prisma = await loadPrisma();
    const { registerToolDefinition } = await import('../registry.ts');
    registerToolDefinition({
      name: 't_db_staff_read',
      title: 'Staff read',
      description: 'teaching team only',
      scope: 'read',
      roles: ['OWNER', 'TEACHER', 'ASSISTANT'],
      inputSchema: { classroom: z.string() },
      handler: async () => ({ content: [{ type: 'text', text: '{}' }] }),
    });
    const org = await prisma.gitOrganization.create({
      data: { provider: 'GITHUB', provider_id: `refusal-${suite}`, login: `refusal-${suite}` },
    });
    orgId = org.id;
    classroomId = (
      await prisma.classroom.create({
        data: {
          slug: `refusal-${suite}`,
          git_org_id: orgId,
          name: `Refusal ${suite}`,
          content_namespace: `refusal-${suite}`,
          content_repo: `content-refusal-${suite}`,
        },
      })
    ).id;
    studentId = (
      await prisma.user.create({
        data: { email: `refusal-${suite}-s@example.test`, name: 'Refusal student' },
      })
    ).id;
    strangerId = (
      await prisma.user.create({
        data: { email: `refusal-${suite}-x@example.test`, name: 'Refusal stranger' },
      })
    ).id;
    await prisma.classroomMembership.create({
      data: { classroom_id: classroomId, user_id: studentId, role: 'STUDENT' },
    });
  });

  afterAll(async () => {
    if (orgId) await prisma.gitOrganization.delete({ where: { id: orgId } }).catch(() => {});
    await prisma.user
      .deleteMany({ where: { id: { in: [studentId, strangerId].filter(Boolean) } } })
      .catch(() => {});
  });

  it("a member's repeated refusal is one row, counted", async () => {
    const first = await call(studentId);
    const second = await call(studentId);
    expect(first.isError).toBe(true);
    expect(second.content).toEqual(first.content);
    const rows = await prisma.auditLog.findMany({
      where: { classroom_id: classroomId, user_id: studentId },
    });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      role: 'STUDENT',
      action: 'ACCESS_DENIED',
      resource_type: 'CLASSROOM',
      resource_id: classroomId,
      count: 2,
      data: {
        via: 'mcp',
        tool: 't_db_staff_read',
        reason: 'role',
        client_id: 'db-test-client',
      },
    });
  });

  it("a non-member's repeated refusal is the day's one row, counted", async () => {
    await call(strangerId);
    await call(strangerId);
    const rows = await prisma.auditLog.findMany({
      where: { classroom_id: classroomId, user_id: strangerId },
    });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      role: null,
      action: 'ACCESS_DENIED',
      resource_type: 'CLASSROOM',
      count: 2,
      data: { reason: 'not_classroom_member', tool: 'gate' },
    });
  });
});
