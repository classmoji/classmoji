/**
 * `classroomMembership.rolesInClassroom` against a REAL Postgres: every role a
 * person holds in one classroom (a pending one included), nothing from another
 * classroom or another person, and null for a classroom that does not exist.
 *
 * SAFETY: fixtures are namespaced with a fresh uuid and torn down in afterAll.
 * Skipped unless DATABASE_URL names a LOCAL, non-shared database, like the
 * other integration tests here.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { randomUUID } from 'node:crypto';

import getPrisma from '@classmoji/database';
import { rolesInClassroom } from '../classroomMembership.service.ts';

const DATABASE_URL = process.env.DATABASE_URL ?? '';
const isLocal = /@(localhost|127\.0\.0\.1)[:/]/.test(DATABASE_URL);
const isSharedDevDb = /\/classmoji(\?|$)/.test(DATABASE_URL);
const RUN = Boolean(DATABASE_URL) && isLocal && !isSharedDevDb;

describe.skipIf(!RUN)('rolesInClassroom (integration)', () => {
  const suite = randomUUID().slice(0, 8);
  const prisma = getPrisma();
  let orgId: string;
  let classX: string;
  let classY: string;
  let userA: string;
  let userB: string;

  const makeClassroom = async (label: string) =>
    (
      await prisma.classroom.create({
        data: {
          slug: `roles-${label}-${suite}`,
          git_org_id: orgId,
          name: `Roles ${label} ${suite}`,
          content_namespace: `roles-${label}-${suite}`,
          content_repo: `content-roles-${label}-${suite}`,
        },
        select: { id: true },
      })
    ).id;

  beforeAll(async () => {
    orgId = (
      await prisma.gitOrganization.create({
        data: { provider: 'GITHUB', provider_id: `roles-${suite}`, login: `roles-${suite}` },
      })
    ).id;
    classX = await makeClassroom('x');
    classY = await makeClassroom('y');
    userA = (await prisma.user.create({ data: { email: `roles-a-${suite}@example.test` } })).id;
    userB = (await prisma.user.create({ data: { email: `roles-b-${suite}@example.test` } })).id;
    await prisma.classroomMembership.createMany({
      data: [
        { classroom_id: classX, user_id: userA, role: 'ASSISTANT', has_accepted_invite: true },
        // Pending: still a role held.
        { classroom_id: classX, user_id: userA, role: 'STUDENT', has_accepted_invite: false },
        { classroom_id: classY, user_id: userA, role: 'OWNER', has_accepted_invite: true },
        { classroom_id: classX, user_id: userB, role: 'TEACHER', has_accepted_invite: true },
      ],
    });
  });

  afterAll(async () => {
    if (orgId) await prisma.gitOrganization.delete({ where: { id: orgId } }).catch(() => {});
    await prisma.user
      .deleteMany({ where: { id: { in: [userA, userB].filter(Boolean) } } })
      .catch(() => {});
  });

  it("answers the person's roles in that classroom only", async () => {
    expect((await rolesInClassroom(classX, userA))?.sort()).toEqual(['ASSISTANT', 'STUDENT']);
    expect(await rolesInClassroom(classY, userA)).toEqual(['OWNER']);
    expect(await rolesInClassroom(classX, userB)).toEqual(['TEACHER']);
    expect(await rolesInClassroom(classY, userB)).toEqual([]);
  });

  it('null for a classroom that does not exist', async () => {
    expect(await rolesInClassroom(randomUUID(), userA)).toBeNull();
    expect(await rolesInClassroom('', userA)).toBeNull();
  });
});
