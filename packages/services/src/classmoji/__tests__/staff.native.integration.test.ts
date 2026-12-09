/**
 * Teaching staff in a git-less (NATIVE) classroom, against a REAL Postgres:
 * addStaff names an existing account by its verified email (never a git
 * username, never a git provider), makes the membership pending and records
 * STAFF / CREATE with the user id, not the address; updateStaff and
 * removeStaff name the person by user id and resolve only members of the
 * classroom (X cannot reach Y's teacher).
 *
 * SAFETY: fixtures are namespaced with a fresh uuid and torn down in afterAll.
 * Skipped unless DATABASE_URL names a LOCAL, non-shared database.
 */

import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { randomUUID } from 'node:crypto';

import getPrisma from '@classmoji/database';
import { nativeOrgLogin, nativeOrgProviderId } from '@classmoji/utils';
import type { AuditActor } from '../audit.service.ts';

const git = vi.hoisted(() => ({ calls: 0 }));
vi.mock('../../git/index.ts', async importOriginal => ({
  ...(await importOriginal<typeof import('../../git/index.ts')>()),
  getGitProvider: () => {
    git.calls += 1;
    throw new Error('This classroom has no git host');
  },
}));
const triggerTask = vi.hoisted(() => vi.fn(async () => ({ id: 'run-1' })));
vi.mock('@trigger.dev/sdk', () => ({ tasks: { trigger: triggerTask } }));

const staff = await import('../staff.service.ts');

const DATABASE_URL = process.env.DATABASE_URL ?? '';
const isLocal = /@(localhost|127\.0\.0\.1)[:/]/.test(DATABASE_URL);
const isSharedDevDb = /\/classmoji(\?|$)/.test(DATABASE_URL);
const RUN = Boolean(DATABASE_URL) && isLocal && !isSharedDevDb;

describe.skipIf(!RUN)('staff in a git-less classroom (integration)', () => {
  const suite = randomUUID().slice(0, 8);
  const prisma = getPrisma();
  const orgIds: string[] = [];
  const userIds: string[] = [];
  let serial = 0;

  const makeUser = async (label: string, emailVerified = true) => {
    const email = `nativestaff-${label}-${++serial}-${suite}@example.test`;
    const user = await prisma.user.create({
      data: { email, emailVerified, name: `Person ${label}` },
      select: { id: true },
    });
    userIds.push(user.id);
    return { id: user.id, email };
  };

  const makeClassroom = async (label: string) => {
    const slug = `nativestaff-${label}-${suite}`;
    const classroomId = randomUUID();
    const org = await prisma.gitOrganization.create({
      data: {
        provider: 'NATIVE',
        provider_id: nativeOrgProviderId(classroomId),
        login: nativeOrgLogin(classroomId),
      },
    });
    orgIds.push(org.id);
    await prisma.classroom.create({
      data: {
        id: classroomId,
        slug,
        git_org_id: org.id,
        name: `Native staff ${label} ${suite}`,
        content_namespace: slug,
        content_repo: `content-${slug}`,
      },
    });
    const owner = await makeUser(`owner-${label}`);
    await prisma.classroomMembership.create({
      data: {
        classroom_id: classroomId,
        user_id: owner.id,
        role: 'OWNER',
        has_accepted_invite: true,
      },
    });
    return { classroomId, owner };
  };

  let X: Awaited<ReturnType<typeof makeClassroom>>;
  let Y: Awaited<ReturnType<typeof makeClassroom>>;
  const actor = (f: typeof X, tool: string): AuditActor => ({
    userId: f.owner.id,
    role: 'OWNER',
    tool,
    impersonatedBy: null,
  });
  const rowsIn = (classroomId: string) =>
    prisma.auditLog.findMany({
      where: { classroom_id: classroomId, resource_type: 'STAFF' },
      orderBy: { timestamp: 'asc' },
      select: { resource_id: true, action: true, data: true },
    });

  beforeAll(async () => {
    X = await makeClassroom('x');
    Y = await makeClassroom('y');
  });

  afterAll(async () => {
    expect(git.calls).toBe(0);
    await prisma.classroom.deleteMany({ where: { git_org_id: { in: orgIds } } }).catch(() => {});
    await prisma.gitOrganization.deleteMany({ where: { id: { in: orgIds } } }).catch(() => {});
    await prisma.user.deleteMany({ where: { id: { in: userIds } } }).catch(() => {});
  });

  it('adds an account by its verified email, pending, recorded by user id only', async () => {
    const teacher = await makeUser('teacher');
    const result = await staff.addStaff({
      classroomId: X.classroomId,
      login: teacher.email.toUpperCase(),
      role: 'TEACHER',
      actor: actor(X, 'web:staff.create'),
    });
    expect(result).toMatchObject({
      created: true,
      userId: teacher.id,
      login: teacher.id,
      // The owner typed an address: the answer never says whose account it is.
      name: null,
    });
    const membership = await prisma.classroomMembership.findFirstOrThrow({
      where: {
        classroom_id: X.classroomId,
        user_id: teacher.id,
        role: 'TEACHER',
      },
    });
    expect(membership.has_accepted_invite).toBe(false);
    const rows = await rowsIn(X.classroomId);
    expect(rows).toEqual([
      {
        resource_id: teacher.id,
        action: 'CREATE',
        data: expect.objectContaining({
          user_id: teacher.id,
          login: teacher.id,
          role: 'TEACHER',
        }),
      },
    ]);
    expect(JSON.stringify(rows)).not.toContain(teacher.email);

    const again = await staff.addStaff({
      classroomId: X.classroomId,
      login: teacher.email,
      role: 'TEACHER',
      actor: actor(X, 'web:staff.create'),
    });
    expect(again).toMatchObject({ created: false, alreadyExists: true, name: null });
    expect(await rowsIn(X.classroomId)).toHaveLength(1);
  });

  it('refuses an unknown or unverified address', async () => {
    const unverified = await makeUser('unverified', false);
    for (const login of ['nobody@example.test', unverified.email, 'not-an-email']) {
      await expect(
        staff.addStaff({
          classroomId: X.classroomId,
          login,
          role: 'ASSISTANT',
          actor: null,
        })
      ).rejects.toMatchObject({ code: 'git_user_not_found' });
    }
  });

  it('updates and removes by user id, within the classroom only', async () => {
    const assistant = await makeUser('assistant');
    await staff.addStaff({
      classroomId: X.classroomId,
      login: assistant.email,
      role: 'ASSISTANT',
      actor: null,
    });
    const updated = await staff.updateStaff({
      classroomId: X.classroomId,
      login: assistant.id,
      role: 'ASSISTANT',
      isGrader: true,
      actor: null,
    });
    expect(updated.changed).toBe(true);

    // Y's own teacher is not X's to change or remove.
    const theirs = await makeUser('theirs');
    await staff.addStaff({
      classroomId: Y.classroomId,
      login: theirs.email,
      role: 'TEACHER',
      actor: null,
    });
    await expect(
      staff.updateStaff({
        classroomId: X.classroomId,
        login: theirs.id,
        role: 'TEACHER',
        isGrader: false,
        actor: null,
      })
    ).rejects.toMatchObject({ code: 'staff_not_found' });
    await expect(
      staff.removeStaff({
        classroomId: X.classroomId,
        login: theirs.id,
        role: 'TEACHER',
        actor: null,
      })
    ).rejects.toMatchObject({ code: 'staff_not_found' });

    triggerTask.mockClear();
    const removed = await staff.removeStaff({
      classroomId: X.classroomId,
      login: assistant.id,
      role: 'ASSISTANT',
      actor: null,
    });
    expect(removed).toMatchObject({
      userId: assistant.id,
      role: 'ASSISTANT',
      runId: 'run-1',
    });
    expect(triggerTask).toHaveBeenCalledWith('remove_user_from_organization', expect.anything());
  });
});
