/**
 * A platform admin's approval of a Gitlab instance and its platform audit
 * row, against a REAL Postgres: both are saved in one transaction, so an
 * approval whose row cannot be written (its `actor_id` names no user, which
 * the `platform_audit_logs.actor_id` foreign key refuses) leaves the
 * instance pending, and a successful one saves both. Approving it again
 * saves as before and writes no second row.
 *
 * Every instance here has no requester email, so `approve` sends nothing.
 *
 * SAFETY: fixtures are namespaced with a fresh uuid and torn down in afterAll
 * (platform rows first, then instances, then users). Skipped unless
 * DATABASE_URL names a LOCAL, non-shared database, like the other integration
 * tests here.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';

import getPrisma from '@classmoji/database';
import type { PlatformAuditRow } from '../audit.service.ts';

const svc = await import('../gitlabInstance.service.ts');

const DATABASE_URL = process.env.DATABASE_URL ?? '';
const isLocal = /@(localhost|127\.0\.0\.1)[:/]/.test(DATABASE_URL);
const isSharedDevDb = /\/classmoji(\?|$)/.test(DATABASE_URL);
const RUN = Boolean(DATABASE_URL) && isLocal && !isSharedDevDb;

describe.skipIf(!RUN)('Gitlab instance approval and its platform row (integration)', () => {
  const suite = randomUUID().slice(0, 8);
  const prisma = getPrisma();
  const instanceIds: string[] = [];
  let adminId: string;
  let serial = 0;

  const makeInstance = async () => {
    const row = await prisma.gitLabInstance.create({
      data: {
        host: `https://gitlab-${++serial}-${suite}.example.test`,
        client_id: 'app-1',
        client_secret: 'not-a-real-secret',
      },
      select: { id: true, host: true },
    });
    instanceIds.push(row.id);
    return row;
  };

  const rowFor = (actorId: string, instance: { id: string; host: string }): PlatformAuditRow => ({
    actor_id: actorId,
    action: 'gitlab_instance.approve',
    target_type: 'gitlab_instance',
    target_id: instance.id,
    classroom_id: null,
    data: { host: instance.host },
  });

  const approvedAt = async (id: string) =>
    (await prisma.gitLabInstance.findUnique({ where: { id }, select: { approved_at: true } }))
      ?.approved_at ?? null;
  const platformRows = (id: string) =>
    prisma.platformAuditLog.findMany({
      where: { target_type: 'gitlab_instance', target_id: id },
      select: { actor_id: true, action: true, data: true },
    });

  beforeAll(async () => {
    const admin = await prisma.user.create({
      data: { email: `gitlabaudit-admin-${suite}@example.test` },
      select: { id: true },
    });
    adminId = admin.id;
  });

  afterAll(async () => {
    await prisma.platformAuditLog
      .deleteMany({ where: { target_type: 'gitlab_instance', target_id: { in: instanceIds } } })
      .catch(() => {});
    await prisma.gitLabInstance.deleteMany({ where: { id: { in: instanceIds } } }).catch(() => {});
    if (adminId) await prisma.user.delete({ where: { id: adminId } }).catch(() => {});
  });

  it('an approval whose row cannot be written leaves the instance pending', async () => {
    const instance = await makeInstance();
    // The foreign key refuses the row, and the batch with it.
    await expect(
      svc.approve(instance.id, { audit: rowFor(randomUUID(), instance) })
    ).rejects.toMatchObject({ code: 'P2003' });
    expect(await approvedAt(instance.id)).toBeNull();
    expect(await platformRows(instance.id)).toEqual([]);
  });

  it('a successful approval saves the approval and its row', async () => {
    const instance = await makeInstance();
    await svc.approve(instance.id, { audit: rowFor(adminId, instance) });
    expect(await approvedAt(instance.id)).toBeInstanceOf(Date);
    expect(await platformRows(instance.id)).toEqual([
      { actor_id: adminId, action: 'gitlab_instance.approve', data: { host: instance.host } },
    ]);
  });

  it('approving an approved instance stamps it again and writes no second row', async () => {
    const instance = await makeInstance();
    await svc.approve(instance.id, { audit: rowFor(adminId, instance) });
    const first = await approvedAt(instance.id);
    await new Promise(resolve => setTimeout(resolve, 5));

    await svc.approve(instance.id, { audit: rowFor(adminId, instance) });

    const second = await approvedAt(instance.id);
    expect(second!.getTime()).toBeGreaterThan(first!.getTime());
    expect(await platformRows(instance.id)).toHaveLength(1);
  });
});
