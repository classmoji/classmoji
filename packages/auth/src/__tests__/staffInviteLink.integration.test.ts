/**
 * A staff invitation's emailed link and the classroom gate, end to end on a
 * REAL Postgres: the real token, the real service and the real
 * `assertClassroomAccess`. Only the session and the email task are stood in.
 *
 * Someone invited is let into no staff page before they accept, whether a card
 * or the emailed link brought them, and a student's link never accepts a staff
 * invitation. The service's own rules (resending, races, rows):
 * packages/services/src/classmoji/__tests__/staffInvites.integration.test.ts.
 *
 * SAFETY: fixtures are namespaced with a fresh uuid and torn down in afterAll.
 * Skipped unless DATABASE_URL names a LOCAL, non-shared database.
 */

import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import getPrisma from '@classmoji/database';

const session = vi.hoisted(() => ({ userId: '' }));
vi.mock('better-auth', () => ({
  betterAuth: () => ({
    api: {
      getSession: async () => ({
        user: { id: session.userId },
        session: { id: 'session', userId: session.userId },
      }),
    },
  }),
}));

vi.mock('@trigger.dev/sdk', async importOriginal => ({
  ...(await importOriginal<typeof import('@trigger.dev/sdk')>()),
  tasks: { trigger: vi.fn(async () => ({ id: 'run' })) },
}));

const { signInviteToken, signStaffInviteToken, verifyStaffInviteToken } =
  await import('../inviteToken.ts');
const { requireClassroomAdmin, requireClassroomTeachingTeam } = await import('../server.ts');
const { ClassmojiService } = await import('@classmoji/services');

const DATABASE_URL = process.env.DATABASE_URL ?? '';
const RUN =
  /@(localhost|127\.0\.0\.1)[:/]/.test(DATABASE_URL) && !/\/classmoji(\?|$)/.test(DATABASE_URL);

describe.skipIf(!RUN)('staff invitation links (integration)', () => {
  const prisma = getPrisma();
  const suite = randomUUID().slice(0, 8);
  const slug = (label: string) => `stafflink-${label}-${suite}`;
  const userIds: string[] = [];
  const classes = {} as Record<'x' | 'y', string>;
  let orgId: string;
  let ownerId: string;

  const person = async (email: string, emailVerified = true) => {
    const { id } = await prisma.user.create({
      data: { email: `${email}-${suite}@stafflink.test`, emailVerified },
      select: { id: true },
    });
    userIds.push(id);
    return id;
  };

  /** Invite an address; answers the token its email carries. */
  const invite = async (who: string, role: 'ASSISTANT' | 'TEACHER' | 'OWNER') => {
    let token = '';
    await ClassmojiService.staffInvite.inviteStaff({
      classroomId: classes.x,
      email: `${who}-${suite}@stafflink.test`,
      role,
      signLink: link => (token = signStaffInviteToken(link)),
      actor: { userId: ownerId, role: 'OWNER', tool: 'web:staff.invite', impersonatedBy: null },
    });
    return token;
  };
  const accept = async (userId: string, token: string) => {
    const link = verifyStaffInviteToken(token);
    return (
      link && ClassmojiService.staffInvite.acceptInvite(userId, link, 'web:staff.accept_invite')
    );
  };

  const enter = async (userId: string, gate: typeof requireClassroomAdmin, label: 'x' | 'y') => {
    session.userId = userId;
    try {
      const { membership } = await gate(
        new Request(`http://localhost/admin/${slug(label)}/staff`),
        slug(label)
      );
      return membership?.role;
    } catch (thrown) {
      if (thrown instanceof Response) return thrown.status;
      throw thrown;
    }
  };

  beforeAll(async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    ownerId = await person('owner');
    orgId = (
      await prisma.gitOrganization.create({
        data: { provider: 'GITHUB', provider_id: slug('org'), login: slug('org') },
      })
    ).id;
    for (const label of ['x', 'y'] as const) {
      classes[label] = (
        await prisma.classroom.create({
          data: {
            slug: slug(label),
            name: slug(label),
            git_org_id: orgId,
            content_namespace: slug(label),
            content_repo: slug(label),
          },
        })
      ).id;
    }
  });
  afterAll(async () => {
    await prisma.gitOrganization.deleteMany({ where: { id: orgId } });
    await prisma.user.deleteMany({ where: { id: { in: userIds } } });
    vi.restoreAllMocks();
  });

  it.each([
    ['ASSISTANT', requireClassroomTeachingTeam],
    ['TEACHER', requireClassroomTeachingTeam],
    ['OWNER', requireClassroomAdmin],
  ] as const)('an invited %s is refused until they accept, card or link', async (role, gate) => {
    const invited = await person(`address-${role}`);
    const other = await person(`link-${role}`);
    for (const [userId, token] of [
      [invited, await invite(`address-${role}`, role)],
      [other, await invite(`inbox-${role}`, role)],
    ]) {
      await ClassmojiService.staffInvite.findForAddress(userId);
      await ClassmojiService.staffInvite.findByLink(verifyStaffInviteToken(token)!);
      expect(await enter(userId, gate, 'x')).toBe(403);
      expect(await accept(userId, token)).toMatchObject({ role });
      expect(await enter(userId, gate, 'x')).toBe(role);
      expect(await enter(userId, gate, 'y')).toBe(403);
    }
  });

  it('a student link accepts nothing, and a used one gives nothing to the next person', async () => {
    const token = await invite('used', 'OWNER');
    const [first, second] = [await person('used-first'), await person('used-second')];
    const email = `used-${suite}@stafflink.test`;
    expect(await accept(first, signInviteToken({ email, classroomId: classes.x }))).toBeNull();
    expect(await accept(first, token)).toMatchObject({ role: 'OWNER' });
    expect(await accept(second, token)).toBeNull();
    expect(await enter(second, requireClassroomTeachingTeam, 'x')).toBe(403);
  });
});
