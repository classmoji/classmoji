/**
 * Staff invitations by email, against a REAL Postgres: that nothing but
 * accepting makes a membership, that a used, cancelled, expired or resent
 * invitation stays what it is under concurrency, how often one address is
 * mailed, and the one audit row of each step (ids and the role, never the
 * address).
 *
 * The signed links themselves, and the classroom gate in front of a person who
 * has not accepted: packages/auth/src/__tests__/staffInviteLink.integration.test.ts.
 *
 * SAFETY: fixtures are namespaced (`createTwoClassrooms`) and torn down in
 * afterAll. Skipped unless DATABASE_URL names a LOCAL, non-shared database.
 */

import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import getPrisma from '@classmoji/database';
import type { AuditActor } from '../audit.service.ts';
import type { StaffInviteLink } from '../staffInvite.service.ts';
import type { StaffRole } from '../staff.service.ts';
import { createTwoClassrooms, RUN_DB_SUITES, type TwoClassrooms } from './helpers/twoClassrooms.ts';

const mail = vi.hoisted(() => ({ trigger: vi.fn() }));
vi.mock('@trigger.dev/sdk', async importOriginal => ({
  ...(await importOriginal<typeof import('@trigger.dev/sdk')>()),
  tasks: { trigger: mail.trigger },
}));

/** The Gitlab server: who holds a username there, and the calls made to it. */
const gitlab = vi.hoisted(() => ({ users: new Map<string, number>(), add: vi.fn(async () => {}) }));
vi.mock('../../git/index.ts', async importOriginal => ({
  ...(await importOriginal<typeof import('../../git/index.ts')>()),
  getGitProvider: () => ({
    getUserByLogin: async (username: string) => {
      const id = gitlab.users.get(username);
      return id ? { id, username } : null;
    },
    addGroupMember: gitlab.add,
  }),
}));

const staffInvite = await import('../staffInvite.service.ts');
const staff = await import('../staff.service.ts');
const studentInvites = await import('../classroomInvite.service.ts');
const { findRegisteredEmails } = await import('../user.service.ts');

describe.skipIf(!RUN_DB_SUITES)('staff invitations (integration)', () => {
  const prisma = getPrisma();
  const suite = randomUUID().slice(0, 8);
  const userIds: string[] = [];
  let fx: TwoClassrooms;

  const address = (who: string) => `${who}-${suite}@invited.test`;
  const makeUser = async (
    who: string,
    data: { email?: string; emailVerified?: boolean; name?: string } = {}
  ) => {
    const { id } = await prisma.user.create({
      data: { email: address(who), emailVerified: true, ...data },
      select: { id: true },
    });
    userIds.push(id);
    return id;
  };

  const actor = (tool = 'web:staff.invite'): AuditActor => ({
    userId: fx.X.ownerId,
    role: 'OWNER',
    tool,
    impersonatedBy: null,
  });
  /** Stands in for signing: the last link in the clear, so a test can use it. */
  let signed: StaffInviteLink | null = null;
  const invite = (who: string, role: StaffRole = 'ASSISTANT', classroomId = fx.X.id) =>
    staffInvite.inviteStaff({
      classroomId,
      email: address(who),
      role,
      name: null,
      signLink: link => {
        signed = link;
        return 'TOKEN';
      },
      actor: actor(),
    });
  const invited = async (who: string, role?: StaffRole, classroomId?: string) => {
    const result = await invite(who, role, classroomId);
    if (result.status === 'already_member') throw new Error('expected an invitation');
    return { ...result, link: signed! };
  };
  const accept = (userId: string, link: StaffInviteLink) =>
    staffInvite.acceptInvite(userId, link, 'web:staff.accept_invite');
  const row = (id: string) => prisma.staffInvite.findUnique({ where: { id } });
  const roles = async (userId: string) =>
    (
      await prisma.classroomMembership.findMany({
        where: { user_id: userId },
        select: { role: true, has_accepted_invite: true },
        orderBy: { role: 'asc' },
      })
    ).map(m => `${m.role}:${m.has_accepted_invite}`);
  const auditOf = (resourceId: string) =>
    prisma.auditLog.findMany({
      where: { resource_id: resourceId },
      orderBy: { timestamp: 'asc' },
      select: { user_id: true, action: true, resource_type: true, role: true, data: true },
    });
  /** Only the clock moves; timers and the database run as they do. */
  const later = (ms: number) => vi.setSystemTime(Date.now() + ms);
  const MINUTE = staffInvite.STAFF_INVITE_INTERVAL_MS;

  beforeAll(async () => {
    fx = await createTwoClassrooms('staffinv');
  });
  afterAll(async () => {
    await fx?.teardown();
    await prisma.user.deleteMany({ where: { id: { in: userIds } } });
  });
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() });
    mail.trigger.mockReset().mockResolvedValue({ id: 'run' });
    gitlab.add.mockClear();
  });
  afterEach(() => vi.useRealTimers());

  describe('inviting', () => {
    it('gives the same answer, email and audit row with and without an account', async () => {
      const known = await makeUser('known', { name: 'Known Person' });
      const withAccount = await invited('known');
      const without = await invited('unknown');

      const shape = ({ inviteId: _i, link: _l, ...rest }: typeof withAccount) => rest;
      expect(shape(withAccount)).toEqual(shape(without));
      const mails = mail.trigger.mock.calls.map(([, email], i) =>
        JSON.stringify({ ...email, staffInvite: null }).replaceAll(
          address(['known', 'unknown'][i]),
          'X'
        )
      );
      expect(mails[0]).toBe(mails[1]);

      for (const { inviteId } of [withAccount, without]) {
        expect(await auditOf(inviteId)).toEqual([
          {
            user_id: fx.X.ownerId,
            role: 'OWNER',
            action: 'CREATE',
            resource_type: 'STAFF',
            data: {
              tool: 'web:staff.invite',
              event: 'invited',
              invite_id: inviteId,
              role: 'ASSISTANT',
            },
          },
        ]);
      }
      // A card for the confirmed address, and no role before they accept.
      expect((await staffInvite.findForAddress(known)).map(i => i.id)).toEqual([
        withAccount.inviteId,
      ]);
      expect(await roles(known)).toEqual([]);
    });

    it('names who invited, the class and the role in the email, escaped', async () => {
      await prisma.user.update({ where: { id: fx.X.ownerId }, data: { name: 'Ada <b>L</b>' } });
      const { inviteId } = await invited('mailed', 'TEACHER');
      expect(mail.trigger).toHaveBeenCalledExactlyOnceWith('send_email', {
        to: address('mailed'),
        template: {
          id: 'staff-invited',
          variables: {
            PERSON_NAME: 'there',
            INVITED_BY: 'Ada &lt;b&gt;L&lt;/b&gt;',
            CLASSROOM_NAME: expect.any(String),
            ROLE: 'a teacher',
            APP_URL: expect.stringContaining(encodeURIComponent('invite=TOKEN')),
          },
        },
        staffInvite: { id: inviteId, sentAt: expect.any(String) },
      });
    });

    it('names someone who holds the role already, and only in that class and role', async () => {
      const member = await makeUser('member', { name: 'Mia Member' });
      await prisma.classroomMembership.create({
        data: { classroom_id: fx.X.id, user_id: member, role: 'TEACHER' },
      });
      expect(await invite('member', 'TEACHER')).toEqual({
        status: 'already_member',
        member: 'Mia Member',
      });
      expect(mail.trigger).not.toHaveBeenCalled();
      expect((await invite('member', 'OWNER')).status).toBe('invited');
      expect((await invite('member', 'TEACHER', fx.Y.id)).status).toBe('invited');
    });

    it('takes a staff role and a deliverable address only', async () => {
      await expect(invite('role', 'STUDENT' as never)).rejects.toMatchObject({
        code: 'invalid_role',
      });
      await expect(invite('two people')).rejects.toMatchObject({ code: 'invalid_email' });
      expect(mail.trigger).not.toHaveBeenCalled();
    });

    it('is refused in the Example Course, an archived class and past the limit', async () => {
      for (const closed of [{ is_example: true }, { is_archived: true }]) {
        const { link } = await invited(`open-${Object.keys(closed)[0]}`, 'TEACHER', fx.Y.id);
        const person = await makeUser(`open-${Object.keys(closed)[0]}`);
        await prisma.classroom.update({ where: { id: fx.Y.id }, data: closed });
        await expect(invite('closed', 'TEACHER', fx.Y.id)).rejects.toMatchObject({
          code: 'classroom_closed',
        });
        // One sent before cannot be accepted there either.
        expect(await staffInvite.findForAddress(person)).toEqual([]);
        expect(await staffInvite.findByLink(link)).toBeNull();
        expect(await accept(person, link)).toBeNull();
        await prisma.classroom.update({
          where: { id: fx.Y.id },
          data: { is_example: false, is_archived: false },
        });
      }
      const open = await prisma.staffInvite.count({ where: { classroom_id: fx.Y.id } });
      await prisma.staffInvite.createMany({
        data: Array.from({ length: staffInvite.STAFF_INVITES_MAX - open - 1 }, (_, i) => ({
          classroom_id: fx.Y.id,
          email: address(`full-${i}`),
          role: 'ASSISTANT' as const,
          expires_at: new Date(),
        })),
      });
      // Two at once for the last place: one gets it.
      const two = await Promise.allSettled(
        ['last-a', 'last-b'].map(who => invite(who, 'ASSISTANT', fx.Y.id))
      );
      expect(two.filter(r => r.status === 'fulfilled')).toHaveLength(1);
      expect(two.find(r => r.status === 'rejected')).toMatchObject({
        reason: { code: 'too_many_invites' },
      });
    });
  });

  describe('inviting again', () => {
    it('sends an open invitation once a minute, also at the same time', async () => {
      const both = await Promise.allSettled([invite('often'), invite('often')]);
      expect(both.filter(r => r.status === 'fulfilled')).toHaveLength(1);
      await expect(invite('often')).rejects.toMatchObject({ code: 'invite_too_soon' });
      later(MINUTE);
      const again = await Promise.allSettled([invite('often'), invite('often')]);
      expect(again.filter(r => r.status === 'fulfilled')).toHaveLength(1);
      expect(mail.trigger).toHaveBeenCalledTimes(2);
    });

    it('sends one that did not go out again at once', async () => {
      mail.trigger.mockRejectedValueOnce(new Error('trigger down'));
      expect(await invited('unsent')).toMatchObject({ status: 'invited', emailSent: false });
      expect(await invited('unsent')).toMatchObject({ status: 'resent', emailSent: true });
    });

    it('renews the invitation and its link, ends the older link, and is recorded', async () => {
      const first = await invited('again', 'TEACHER');
      later(staffInvite.STAFF_INVITE_TTL_MS - MINUTE);
      const second = await invited('again', 'TEACHER');
      expect(second).toMatchObject({ status: 'resent', inviteId: first.inviteId });

      expect(await staffInvite.findByLink(first.link)).toBeNull();
      const person = await makeUser('again');
      expect(await accept(person, first.link)).toBeNull();
      later(2 * MINUTE);
      expect(await accept(person, second.link)).toMatchObject({ role: 'TEACHER' });
      expect((await auditOf(first.inviteId)).map(a => [a.action, a.data])).toEqual([
        ['CREATE', expect.objectContaining({ event: 'invited' })],
        ['UPDATE', expect.objectContaining({ event: 'invite_resent', role: 'TEACHER' })],
      ]);
    });
  });

  it('shows its owner which are waiting, expired or never left', async () => {
    const stateOf = async (id: string) =>
      (await staffInvite.listInvites(fx.X.id)).find(i => i.id === id)?.state;
    const { inviteId } = await invited('states');
    expect(await stateOf(inviteId)).toBe('invited');
    const [, email] = mail.trigger.mock.calls[0] as [
      string,
      { staffInvite: Parameters<typeof staffInvite.markNotSent>[0] },
    ];
    await staffInvite.markNotSent(email.staffInvite);
    expect(await stateOf(inviteId)).toBe('not_sent');

    // Sent again: a late failure of the first email says nothing of the second.
    later(1);
    await invited('states');
    await staffInvite.markNotSent(email.staffInvite);
    expect(await stateOf(inviteId)).toBe('invited');

    later(staffInvite.STAFF_INVITE_TTL_MS);
    expect(await stateOf(inviteId)).toBe('expired');

    mail.trigger.mockRejectedValue(new Error('trigger down'));
    const unsent = await invited('states');
    expect(unsent.emailSent).toBe(false);
    expect(await stateOf(inviteId)).toBe('not_sent');
  });

  describe('who may accept', () => {
    it('the confirmed address gets a card; a typed or a Github-reported one does not', async () => {
      const { inviteId } = await invited('addressed', 'OWNER');
      const typed = await makeUser('addressed', { emailVerified: false });
      expect(await staffInvite.findForAddress(typed)).toEqual([]);
      await prisma.account.create({
        data: {
          user_id: fx.outsiderId,
          provider_id: 'github',
          account_id: `gh-${suite}`,
          username: `gh-${suite}`,
          email: address('addressed'),
        },
      });
      expect(await staffInvite.findForAddress(fx.outsiderId)).toEqual([]);
      await prisma.user.update({ where: { id: typed }, data: { emailVerified: true } });
      expect((await staffInvite.findForAddress(typed)).map(i => i.id)).toEqual([inviteId]);
    });

    it('anyone the link reaches: opening it changes nothing, and one person gets it', async () => {
      const { inviteId, link } = await invited('raced', 'TEACHER');
      const people = await Promise.all(
        ['r1', 'r2', 'r3', 'r4'].map(who => makeUser(who, { email: `${who}-${suite}@else.test` }))
      );
      for (let i = 0; i < 3; i++) {
        expect(await staffInvite.findByLink(link)).toMatchObject({ id: inviteId });
      }
      expect(await row(inviteId)).not.toBeNull();
      const results = await Promise.all(people.map(id => accept(id, link)));
      expect(results.filter(Boolean)).toHaveLength(1);
      const winner = people[results.findIndex(Boolean)];
      expect(await roles(winner)).toEqual(['TEACHER:false']);
      for (const id of people.filter(p => p !== winner)) expect(await roles(id)).toEqual([]);
      expect(await row(inviteId)).toBeNull();
    });

    it('nobody with a link that names another expiry or invitation, or has expired', async () => {
      const { inviteId, link } = await invited('exact');
      const person = await makeUser('exact');
      for (const wrong of [
        { ...link, inviteId: randomUUID() },
        { ...link, inviteId: '' },
        { ...link, expiresAt: new Date(+link.expiresAt + 1) },
      ]) {
        expect(await staffInvite.findByLink(wrong)).toBeNull();
        expect(await accept(person, wrong)).toBeNull();
      }
      later(staffInvite.STAFF_INVITE_TTL_MS);
      expect(await staffInvite.findByLink(link)).toBeNull();
      expect(await accept(person, link)).toBeNull();
      expect(await roles(person)).toEqual([]);
      // Their card says so, until the owner sends it again.
      expect((await staffInvite.findForAddress(person)).map(i => i.id)).toEqual([inviteId]);
    });
  });

  describe('accepting', () => {
    it('makes the membership, pending, uses the invitation up, and is one row', async () => {
      const person = await makeUser('accepts');
      const { inviteId, link } = await invited('accepts', 'TEACHER');
      const membership = await accept(person, link);
      if (!membership || membership === 'already_held') throw new Error('not accepted');
      expect(membership.role).toBe('TEACHER');
      expect(await roles(person)).toEqual(['TEACHER:false']);
      expect(await row(inviteId)).toBeNull();
      expect(await accept(person, link)).toBeNull();
      expect(await auditOf(person)).toEqual([
        {
          user_id: person,
          role: 'TEACHER',
          action: 'CREATE',
          resource_type: 'CLASSROOM_MEMBERSHIP',
          data: {
            tool: 'web:staff.accept_invite',
            event: 'staff_invite_accepted',
            invite_id: inviteId,
            membership_id: membership.id,
            role: 'TEACHER',
          },
        },
      ]);
    });

    it('adds to the roles they hold; one they hold leaves the invitation alone', async () => {
      const person = await makeUser('adds');
      await prisma.classroomMembership.create({
        data: {
          classroom_id: fx.X.id,
          user_id: person,
          role: 'ASSISTANT',
          has_accepted_invite: true,
        },
      });
      await accept(person, (await invited('adds', 'TEACHER')).link);
      // Invited as an assistant too, at another address.
      const { inviteId, link } = await invited('adds-elsewhere');
      expect(await accept(person, link)).toBe('already_held');
      expect(await roles(person)).toEqual(['TEACHER:false', 'ASSISTANT:true']);
      expect(await row(inviteId)).not.toBeNull();
      expect(JSON.stringify(await auditOf(person))).not.toContain(inviteId);
    });

    it('never both accepts and cancels', async () => {
      for (let i = 0; i < 6; i++) {
        const person = await makeUser(`race-${i}`);
        const { inviteId, link } = await invited(`race-${i}`);
        const [accepted, { cancelled }] = await Promise.all([
          accept(person, link),
          staffInvite.cancelInvites(fx.X.id, { ids: [inviteId] }, actor()),
        ]);
        expect(cancelled).toBe(accepted ? 0 : 1);
        expect(await roles(person)).toEqual(accepted ? ['ASSISTANT:false'] : []);
      }
    });
  });

  describe('cancelling', () => {
    it('ends the link and the card, one row each, without the address', async () => {
      const person = await makeUser('cancelled');
      const { inviteId, link } = await invited('cancelled', 'OWNER');
      const other = await invited('cancelled', 'TEACHER');
      const { cancelled, audit } = await staffInvite.cancelInvites(
        fx.X.id,
        { ids: [inviteId, other.inviteId] },
        actor('web:staff.cancel_invite')
      );
      expect({ cancelled, audit }).toEqual({ cancelled: 2, audit: { written: 2, missed: 0 } });
      expect(await staffInvite.findForAddress(person)).toEqual([]);
      expect(await accept(person, link)).toBeNull();

      const rows = await auditOf(inviteId);
      expect(rows.map(r => r.action)).toEqual(['CREATE', 'DELETE']);
      expect(rows[1]).toMatchObject({
        resource_type: 'STAFF',
        data: { event: 'invite_cancelled', invite_id: inviteId, role: 'OWNER' },
      });
      expect(JSON.stringify(rows)).not.toContain('invited.test');
    });

    it('finds it by address and role, in this classroom only', async () => {
      const { inviteId } = await invited('by-address', 'TEACHER');
      const email = address('by-address').toUpperCase();
      for (const [classroomId, which] of [
        [fx.Y.id, { ids: [inviteId] }],
        [fx.Y.id, { email, role: 'TEACHER' }],
        [fx.X.id, { email, role: 'OWNER' }],
        [fx.X.id, { ids: [] }],
      ] as const) {
        const target = 'ids' in which ? { ids: [...which.ids] } : which;
        const result = await staffInvite.cancelInvites(classroomId, target, actor());
        expect(result).toEqual({ cancelled: 0, audit: { written: 0, missed: 0 } });
      }
      const mine = { email, role: 'TEACHER' as const };
      expect((await staffInvite.cancelInvites(fx.X.id, mine, actor())).cancelled).toBe(1);
    });
  });

  it('a student is found by their confirmed address or the link, not what Github says', async () => {
    const student = await prisma.classroomInvite.create({
      data: { classroom_id: fx.X.id, school_email: address('student'), student_name: '' },
    });
    const person = await makeUser('student-elsewhere');
    await prisma.account.create({
      data: {
        user_id: person,
        provider_id: 'github',
        account_id: `gh-student-${suite}`,
        username: `gh-student-${suite}`,
        email: address('student'),
      },
    });
    await studentInvites.claimPendingInvites(person, null);
    expect(await prisma.classroomInvite.count({ where: { id: student.id } })).toBe(1);
    // Nor does the roster take it for an address someone uses.
    expect(await findRegisteredEmails([address('student'), address('student-elsewhere')])).toEqual(
      new Set([address('student-elsewhere')])
    );
    const link = { email: address('student'), classroomId: fx.X.id };
    expect(await studentInvites.claimInviteByToken(person, link)).toMatchObject({ claimed: true });
    expect(await roles(person)).toEqual(['STUDENT:false']);
  });

  it('an open owner invitation does not count as an owner', async () => {
    const owner = await prisma.user.findUniqueOrThrow({
      where: { id: fx.X.ownerId },
      select: { accounts: { select: { username: true } } },
    });
    await invited('next-owner', 'OWNER');
    await expect(
      staff.previewRemoval({
        classroomId: fx.X.id,
        login: owner.accounts[0].username!,
        role: 'OWNER',
      })
    ).rejects.toMatchObject({ code: 'last_owner' });
  });

  describe('the Gitlab class group', () => {
    const classroom = () => ({
      id: fx.X.id,
      git_namespace: 'org/class',
      git_organization: { provider: 'GITLAB', gitlab_instance_id: null } as never,
    });
    const gitlabStaff = async (who: string, gitlabId: number, ...held: StaffRole[]) => {
      const id = await makeUser(who);
      await prisma.account.create({
        data: {
          user_id: id,
          provider_id: 'gitlab',
          account_id: String(gitlabId),
          gitlab_instance_id: '',
          username: `${who}-${suite}`,
        },
      });
      await prisma.classroomMembership.createMany({
        data: held.map(role => ({ classroom_id: fx.X.id, user_id: id, role })),
      });
      return id;
    };
    const someId = () => 700_000 + Math.floor(Math.random() * 200_000);

    it('gives the access of the highest role they hold', async () => {
      const gitlabId = someId();
      const id = await gitlabStaff('gl-both', gitlabId, 'ASSISTANT', 'TEACHER');
      gitlab.users.set(`gl-both-${suite}`, gitlabId);
      await staff.grantGitLabStaffAccess(classroom(), id);
      expect(gitlab.add).toHaveBeenCalledExactlyOnceWith('org/class', `gl-both-${suite}`, 40);
    });

    it('refuses a username someone else holds by now, and no account there', async () => {
      const gitlabId = someId();
      const id = await gitlabStaff('gl-renamed', gitlabId, 'ASSISTANT');
      gitlab.users.set(`gl-renamed-${suite}`, gitlabId + 1);
      for (const userId of [id, fx.outsiderId]) {
        await expect(staff.grantGitLabStaffAccess(classroom(), userId)).rejects.toMatchObject({
          code: 'git_account_changed',
        });
      }
      expect(gitlab.add).not.toHaveBeenCalled();
    });
  });
});
