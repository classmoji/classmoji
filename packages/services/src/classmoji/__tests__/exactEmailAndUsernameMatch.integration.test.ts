/**
 * Invited emails are matched exactly, ignoring case, against a REAL Postgres
 * (Prisma runs a case-insensitive `equals` as an ILIKE there):
 * `findInvitesByAnyEmail` and `claimInviteByToken` find only the invited address,
 * in any letter case.
 *
 * `_` and `%` in a value match only themselves.
 *
 * SAFETY: fixtures are namespaced with a fresh uuid and torn down in afterAll
 * (deleting the git organization cascades its classrooms and invites).
 * Skipped unless DATABASE_URL names a LOCAL, non-shared database.
 */

import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import getPrisma from '@classmoji/database';

const { findInvitesByAnyEmail, claimInviteByToken } = await import('../classroomInvite.service.ts');

const DATABASE_URL = process.env.DATABASE_URL ?? '';
const isLocal = /@(localhost|127\.0\.0\.1)[:/]/.test(DATABASE_URL);
const isSharedDevDb = /\/classmoji(\?|$)/.test(DATABASE_URL);
const RUN = Boolean(DATABASE_URL) && isLocal && !isSharedDevDb;

describe.skipIf(!RUN)('exact, case-insensitive email and username matching', () => {
  const suite = randomUUID().slice(0, 8);
  const prisma = getPrisma();
  const domain = `exact-${suite}.test`;
  const userIds: string[] = [];
  let orgId: string;
  let classroomId: string;

  const makeClassroom = async (org: string, label: string, extra: Record<string, unknown> = {}) =>
    (
      await prisma.classroom.create({
        data: {
          slug: `exact-${label}-${suite}`,
          git_org_id: org,
          name: `Exact ${label} ${suite}`,
          content_namespace: `exact-${label}-${suite}`,
          content_repo: `content-exact-${label}-${suite}`,
          ...extra,
        },
        select: { id: true },
      })
    ).id;

  const makeUser = async (data: Record<string, unknown>) => {
    const { id } = await prisma.user.create({ data, select: { id: true } });
    userIds.push(id);
    return id;
  };

  const invite = (school_email: string, classroom_id = classroomId) =>
    prisma.classroomInvite.create({
      data: { school_email, student_name: school_email, classroom_id },
      select: { id: true },
    });

  beforeAll(async () => {
    orgId = (
      await prisma.gitOrganization.create({
        data: { provider: 'GITHUB', provider_id: `exact-${suite}`, login: `exact-${suite}` },
      })
    ).id;
    classroomId = await makeClassroom(orgId, 'gh');
  });

  afterAll(async () => {
    await prisma.gitOrganization.deleteMany({ where: { id: orgId } }).catch(() => {});
    await prisma.user.deleteMany({ where: { id: { in: userIds } } }).catch(() => {});
  });

  describe('invites', () => {
    it('finds the invite for an address with an underscore and not one it resembles', async () => {
      const exact = await invite(`a_b@${domain}`);
      await invite(`axb@${domain}`);
      await invite(`a%b@${domain}`);

      const found = await findInvitesByAnyEmail([`a_b@${domain}`]);
      expect(found.map(row => row.id)).toEqual([exact.id]);
    });

    it('reads % in an address literally', async () => {
      const exact = await prisma.classroomInvite.findFirstOrThrow({
        where: { school_email: `a%b@${domain}` },
        select: { id: true },
      });
      expect((await findInvitesByAnyEmail([`a%b@${domain}`])).map(row => row.id)).toEqual([
        exact.id,
      ]);
      expect(await findInvitesByAnyEmail([`%@${domain}`])).toEqual([]);
    });

    it('finds an invite in any letter case', async () => {
      const exact = await invite(`Mixed.Case@${domain}`);
      const found = await findInvitesByAnyEmail([`mixed.case@${domain.toUpperCase()}`]);
      expect(found.map(row => row.id)).toEqual([exact.id]);
    });

    it('claims only the invited address, leaving a look-alike invite in place', async () => {
      const claimant = await makeUser({ email: `claimant-${suite}@elsewhere.test` });
      await invite(`c_d@${domain}`);
      const lookAlike = await invite(`cxd@${domain}`);

      const result = await claimInviteByToken(claimant, {
        email: `C_D@${domain}`,
        classroomId,
      });

      expect(result.claimed).toBe(true);
      expect(
        await prisma.classroomInvite.findUnique({ where: { id: lookAlike.id } })
      ).not.toBeNull();
      expect(await prisma.classroomInvite.count({ where: { school_email: `c_d@${domain}` } })).toBe(
        0
      );
    });
  });
});
