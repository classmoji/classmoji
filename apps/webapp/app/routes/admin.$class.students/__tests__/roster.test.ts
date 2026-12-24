/**
 * Unit tests for the students (roster) route.
 *
 * The policy this route implements has two halves that must not drift into
 * one another:
 *
 *   READ  — the whole teaching team (OWNER/TEACHER/ASSISTANT) may see who is
 *           in the class, but contact details (email, school_id) and the
 *           membership grade fields (letter_grade, comment) are OWNER-only. The split happens in the LOADER, so the fields are
 *           never serialized into the page for other staff — there is nothing
 *           for the client to hide. The MCP roster resource applies the same
 *           split; the two are meant to stay in step.
 *   WRITE — removing a student and revoking an invite stay OWNER-only. The
 *           action carries its own gate, so widening the read can never widen
 *           the write. That is the case these tests pin hardest.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  requireClassroomTeachingTeam: vi.fn(),
  requireClassroomAdmin: vi.fn(),
  assertClassroomMutationAllowed: vi.fn(),
  findUsersByRole: vi.fn(),
  findInvitesByClassroomId: vi.fn(),
  deleteInvite: vi.fn(),
  auditCreate: vi.fn(),
  findRegisteredEmails: vi.fn(),
  taskTrigger: vi.fn(),
  waitForRunCompletion: vi.fn(),
  findByClassroomAndUser: vi.fn(),
  userFindUnique: vi.fn(),
  updateJoinLink: vi.fn(),
  writeBlockForRemoval: vi.fn(),
  recordBlockWrite: vi.fn(),
  listBlockedForOwner: vi.fn(),
  liftBlock: vi.fn(),
  recordRefusal: vi.fn(),
  undoPairing: vi.fn(),
  undoableUserIds: vi.fn(),
}));

// The pairing service's refusal, as the route tells it apart.
const pairingRefusal = vi.hoisted(
  () =>
    class LtiPairingRefusal extends Error {
      constructor(readonly code: string) {
        super(`refused: ${code}`);
      }
    }
);
vi.mock('@classmoji/services/lti-pairing', async importOriginal => {
  const real = await importOriginal<typeof import('@classmoji/services/lti-pairing')>();
  return {
    LtiPairingRefusal: pairingRefusal,
    UNDO_NOT_ACCEPTED_TEXT: real.UNDO_NOT_ACCEPTED_TEXT,
    undoPairingRefusal: real.undoPairingRefusal,
  };
});

// The refusal recorder the lift calls under View as; the mutation recorder
// stays real.
vi.mock('@classmoji/auth/refusal-audit', async importOriginal => ({
  ...(await importOriginal<typeof import('@classmoji/auth/refusal-audit')>()),
  recordRefusal: (...a: unknown[]) => mocks.recordRefusal(...a),
}));

vi.mock('~/utils/routeAuth.server', () => ({
  requireClassroomTeachingTeam: (...a: unknown[]) => mocks.requireClassroomTeachingTeam(...a),
  requireClassroomAdmin: (...a: unknown[]) => mocks.requireClassroomAdmin(...a),
  assertClassroomMutationAllowed: (...a: unknown[]) => mocks.assertClassroomMutationAllowed(...a),
}));

vi.mock('@classmoji/services', async () => ({
  ClassmojiService: {
    classroomMembership: {
      findUsersByRole: (...a: unknown[]) => mocks.findUsersByRole(...a),
      findByClassroomAndUser: (...a: unknown[]) => mocks.findByClassroomAndUser(...a),
    },
    classroomInvite: {
      findInvitesByClassroomId: (...a: unknown[]) => mocks.findInvitesByClassroomId(...a),
      deleteInviteInClassroom: (...a: unknown[]) => mocks.deleteInvite(...a),
    },
    audit: {
      create: (...a: unknown[]) => mocks.auditCreate(...a),
      record: (row: unknown) =>
        import('../../../__tests__/support/auditRecord.ts').then(m =>
          m.recordThrough(r => mocks.auditCreate(r))(row)
        ),
    },
    joinLink: {
      getJoinLink: async () => ({ enabled: true, code: 'secretcode123456' }),
      updateJoinLink: (...a: unknown[]) => mocks.updateJoinLink(...a),
    },
    user: { findRegisteredEmails: (...a: unknown[]) => mocks.findRegisteredEmails(...a) },
    ltiBlock: {
      StudentRemovalRefusal: (await import('@classmoji/services/lti-block')).StudentRemovalRefusal,
      writeBlockForRemoval: (...a: unknown[]) => mocks.writeBlockForRemoval(...a),
      recordBlockWrite: (...a: unknown[]) => mocks.recordBlockWrite(...a),
      listBlockedForOwner: (...a: unknown[]) => mocks.listBlockedForOwner(...a),
      liftBlock: (...a: unknown[]) => mocks.liftBlock(...a),
    },
    ltiPairing: {
      undoPairing: (...a: unknown[]) => mocks.undoPairing(...a),
      undoableUserIds: (...a: unknown[]) => mocks.undoableUserIds(...a),
    },
  },
  // The real builder: the payload's shape is part of what these tests pin.
  buildRemoveUserPayload: (
    await import('../../../../../../packages/services/src/classmoji/removeUserPayload.ts')
  ).buildRemoveUserPayload,
}));

vi.mock('@classmoji/database', () => ({
  default: () => ({ user: { findUnique: (...a: unknown[]) => mocks.userFindUnique(...a) } }),
  GIT_IDENTITY: {},
}));

vi.mock('@classmoji/utils', async importOriginal => ({
  ...(await importOriginal<Record<string, unknown>>()),
  gitUsername: (user: { login?: string | null } | null) => user?.login ?? null,
}));

vi.mock('@trigger.dev/sdk', () => ({
  tasks: { trigger: (...a: unknown[]) => mocks.taskTrigger(...a) },
}));

// The real audit funnel, over a faked session (who is viewing as the user).
vi.mock('~/utils/helpers', async importOriginal => ({
  ...(await importOriginal<typeof import('~/utils/helpers')>()),
  waitForRunCompletion: (...a: unknown[]) => mocks.waitForRunCompletion(...a),
}));

const session = vi.hoisted(() => ({ impersonatedBy: null as string | null }));
vi.mock('@classmoji/auth/server', () => ({
  getAuthSession: async () => ({
    userId: 'owner-1',
    session: { session: session.impersonatedBy ? { impersonatedBy: session.impersonatedBy } : {} },
  }),
  // Re-exported by ~/utils/helpers; unused here.
  resolveHighestMembership: vi.fn(),
  assertClassroomAccess: vi.fn(),
  assertClassroomMutationAllowed: vi.fn(),
  formMutationBlocked: vi.fn(),
  requireStudentAccess: vi.fn(),
  assertProTier: vi.fn(),
}));

// The REAL field-split helper, by its relative path — this file exists to pin
// which contact fields cross the boundary, so a stand-in would pin the
// stand-in. It is shared with the gradebook loader, which is what keeps the
// two screens' contact policy from drifting.
vi.mock(
  '~/utils/studentFields.server',
  async () => await import('../../../utils/studentFields.server.ts')
);

// Mirrors constants/actionTypes.ts — the `~/` specifiers are resolved by these
// mock registrations, so every one the route imports needs an entry.
vi.mock('~/constants', () => ({ ActionTypes: { REMOVE_USER: 'remove-user' } }));

// The loader/action are what is under test; the view layer only needs to be
// importable.
const hasCourseLink = vi.hoisted(() => vi.fn(async (_classroomId: string) => false));
vi.mock('@classmoji/services/lti-gradebook', () => ({
  hasCourseLink: (id: string) => hasCourseLink(id),
}));
vi.mock('../StudentsTable', () => ({ default: () => null }));
vi.mock('../RemovedStudents', () => ({ default: () => null }));
vi.mock('~/components', () => ({ SearchInput: () => null }));
vi.mock('antd', () => ({ Button: () => null }));
vi.mock('@ant-design/icons', () => ({ PlusCircleOutlined: () => null }));

const { loader, action } = await import('../route.tsx');
const realBlock = await import('@classmoji/services/lti-block');

const CLASS_SLUG = 'cs52-26f';
const CLASSROOM = { id: 'class-1', slug: CLASS_SLUG, status: 'ACTIVE' };

/** A roster row as the service returns it: the full User row + membership bits. */
const STUDENT_ROW = {
  id: 'student-1',
  name: 'Ada Lovelace',
  login: 'ada',
  image: 'https://example.test/ada.png',
  email: 'ada@school.test',
  school_id: 'F00123',
  stripe_customer_id: 'cus_123',
  banned: false,
  ban_reason: null,
  is_grader: false,
  has_accepted_invite: true,
  letter_grade: 'A-',
  comment: 'strong on recursion',
};

const INVITE_ROW = {
  id: 'invite-1',
  student_name: 'Grace Hopper',
  school_email: 'grace@school.test',
  classroom_id: 'class-1',
  created_at: new Date('2026-09-01T00:00:00Z'),
};

const OWNER_ONLY_FIELDS = ['email', 'school_id', 'letter_grade', 'comment'] as const;

const loaderArgs = (prefix: 'admin' | 'teacher' | 'assistant' = 'admin') =>
  ({
    params: { class: CLASS_SLUG },
    request: new Request(`http://localhost/${prefix}/${CLASS_SLUG}/students`),
  }) as unknown as Parameters<typeof loader>[0];

const actionArgs = (body: unknown, intent: string) =>
  ({
    params: { class: CLASS_SLUG },
    request: new Request(`http://localhost/admin/${CLASS_SLUG}/students?/${intent}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }),
  }) as unknown as Parameters<typeof action>[0];

beforeEach(() => {
  for (const m of Object.values(mocks)) m.mockReset();
  mocks.findByClassroomAndUser.mockResolvedValue({
    user: { id: 'student-1' },
    has_accepted_invite: true,
  });
  mocks.userFindUnique.mockResolvedValue({ login: 'ada' });
  mocks.findUsersByRole.mockResolvedValue([STUDENT_ROW]);
  mocks.findInvitesByClassroomId.mockResolvedValue([INVITE_ROW]);
  mocks.taskTrigger.mockResolvedValue({ id: 'run-1' });
  mocks.waitForRunCompletion.mockResolvedValue(undefined);
  mocks.deleteInvite.mockResolvedValue({ deleted: true, audit: { written: 1, missed: 0 } });
  mocks.auditCreate.mockResolvedValue(undefined);
  mocks.findRegisteredEmails.mockResolvedValue(new Set<string>());
  mocks.writeBlockForRemoval.mockResolvedValue({ written: 1, keys: 0 });
  mocks.recordBlockWrite.mockResolvedValue({ written: 1, missed: 0 });
  mocks.listBlockedForOwner.mockResolvedValue([]);
  mocks.undoableUserIds.mockResolvedValue(new Set<string>());
});

/** A member of the teaching team removed as a student: what the answer says. */
const STAYS =
  "Their teaching-team role stays; once it goes, they can't rejoin as a student until " +
  'you let them back in.';

// ─── Loader: an invite nobody can claim is distinguishable from a patient one ─

describe('pending invites report whether any account uses the address', () => {
  it('flags an invited address that belongs to no account', async () => {
    grantLoader('OWNER');
    mocks.findRegisteredEmails.mockResolvedValue(new Set<string>());

    const invite = (await loader(loaderArgs())).invitations[0];

    // The state that used to be invisible: this invite cannot resolve itself on
    // any number of logins, because there is no account to match it against.
    expect(invite.has_account).toBe(false);
    expect(invite.invited_at).toBeDefined();
  });

  it('does not flag an address that an account already uses', async () => {
    grantLoader('OWNER');
    mocks.findRegisteredEmails.mockResolvedValue(new Set(['grace@school.test']));

    expect((await loader(loaderArgs())).invitations[0].has_account).toBe(true);
  });

  it('compares case-insensitively, since the address is stored as typed', async () => {
    grantLoader('OWNER');
    mocks.findInvitesByClassroomId.mockResolvedValue([
      { ...INVITE_ROW, school_email: '  Grace@School.test ' },
    ]);
    mocks.findRegisteredEmails.mockResolvedValue(new Set(['grace@school.test']));

    expect((await loader(loaderArgs())).invitations[0].has_account).toBe(true);
  });

  it('is withheld from non-owners, like the address it is derived from', async () => {
    grantLoader('TEACHER');

    const invite = (await loader(loaderArgs())).invitations[0];

    expect(invite).not.toHaveProperty('has_account');
    expect(invite).not.toHaveProperty('school_email');
    expect(mocks.findRegisteredEmails).not.toHaveBeenCalled();
  });
});

function grantLoader(role: 'OWNER' | 'TEACHER' | 'ASSISTANT') {
  mocks.requireClassroomTeachingTeam.mockResolvedValue({
    userId: `${role.toLowerCase()}-1`,
    classroom: CLASSROOM,
    membership: { id: 'm-1', role },
  });
}

// ─── Loader: the teaching team may read the roster ───────────────────────────

describe('students loader — who may read the roster', () => {
  it.each([['OWNER'], ['TEACHER'], ['ASSISTANT']] as const)(
    'admits %s through the teaching-team gate',
    async role => {
      grantLoader(role);

      const data = await loader(loaderArgs());

      expect(mocks.requireClassroomTeachingTeam).toHaveBeenCalledWith(
        expect.any(Request),
        CLASS_SLUG,
        { resourceType: 'STUDENT_ROSTER', action: 'view_roster' }
      );
      // The OWNER-only gate is not what guards the read.
      expect(mocks.requireClassroomAdmin).not.toHaveBeenCalled();
      expect(data.students).toHaveLength(1);
      expect(data.students[0]).toMatchObject({ id: 'student-1', login: 'ada' });
    }
  );

  it('reports ownership to the view so owner-only fields can be withheld', async () => {
    grantLoader('ASSISTANT');
    expect((await loader(loaderArgs())).isOwner).toBe(false);

    grantLoader('OWNER');
    expect((await loader(loaderArgs())).isOwner).toBe(true);
  });

  it('maps the stored image onto avatar_url, which the thumbnail reads', async () => {
    // The User column is `image`; UserThumbnailView reads `avatar_url`. Without
    // the mapping the roster rendered no avatars at all.
    grantLoader('OWNER');

    const student = (await loader(loaderArgs())).students[0];

    expect(student.avatar_url).toBe('https://example.test/ada.png');
  });
});

// ─── Loader: what may be DONE from this page, per prefix ─────────────────────

/**
 * `isOwner` answers "may this viewer see the owner-only fields". `canManage`
 * answers a second, narrower question: "may this viewer act FROM THIS PAGE".
 *
 * They come apart because this loader also serves /assistant/:class/students,
 * which exports no `action` and has no nested per-student route. An owner who
 * hand-types that URL passes the role half and fails the prefix half — every
 * control there submits or navigates relative to the current route, so
 * rendering them would produce a 405 on submit and a 404 on View.
 */
describe('students loader — canManage follows the role AND the prefix', () => {
  it('is true for an OWNER on the /admin prefix', async () => {
    grantLoader('OWNER');

    expect((await loader(loaderArgs('admin'))).canManage).toBe(true);
  });

  it.each([['teacher'], ['assistant']] as const)(
    'is false for an OWNER who arrived on the /%s prefix',
    async prefix => {
      grantLoader('OWNER');

      const data = await loader(loaderArgs(prefix));

      expect(data.canManage).toBe(false);
    }
  );

  it.each([['TEACHER'], ['ASSISTANT']] as const)('is false for %s on either prefix', async role => {
    grantLoader(role);
    expect((await loader(loaderArgs('admin'))).canManage).toBe(false);

    grantLoader(role);
    expect((await loader(loaderArgs('assistant'))).canManage).toBe(false);
  });
});

// The invite link's code lets anyone in, so it travels only with canManage.
describe('students loader — the invite link code', () => {
  it('is sent to an OWNER on the /admin prefix', async () => {
    grantLoader('OWNER');
    expect((await loader(loaderArgs('admin'))).joinLink).toEqual({
      enabled: true,
      code: 'secretcode123456',
    });
  });

  it.each([
    ['OWNER', 'teacher'],
    ['TEACHER', 'admin'],
    ['TEACHER', 'teacher'],
    ['ASSISTANT', 'assistant'],
  ] as const)('is withheld from %s on /%s', async (role, prefix) => {
    grantLoader(role);
    const data = await loader(loaderArgs(prefix));
    expect(data.joinLink).toBeNull();
    expect(JSON.stringify(data)).not.toContain('secretcode123456');
  });
});

/**
 * An owner using "Preview as" lands on this same loader under /teacher or
 * /assistant. The point of that control is to show what the role actually sees,
 * so the field split follows the prefix as well as the role — otherwise the
 * preview shows the owner their own view wearing another role's label.
 *
 * The direction is the whole safety property: this can only ever REMOVE fields.
 * A non-owner is not an owner on any prefix, so no prefix can turn one into the
 * other — which is what the last test here pins.
 */
describe('students loader — a preview shows what that role really sees', () => {
  it.each([['teacher'], ['assistant']] as const)(
    'withholds the owner-only fields from an owner previewing on /%s',
    async prefix => {
      grantLoader('OWNER');

      const data = await loader(loaderArgs(prefix));

      expect(data.isOwner).toBe(false);
      for (const field of OWNER_ONLY_FIELDS) {
        expect(data.students[0]).not.toHaveProperty(field);
      }
      expect(data.invitations[0]).not.toHaveProperty('school_email');
    }
  );

  it('still sends an owner everything on their own prefix', async () => {
    grantLoader('OWNER');

    const data = await loader(loaderArgs('admin'));

    expect(data.isOwner).toBe(true);
    expect(data.students[0]).toMatchObject({ email: 'ada@school.test' });
  });

  it('NEVER grants fields the role alone would not have — narrowing only', async () => {
    // The prefix is only allowed to subtract. If a prefix could ever add, this
    // is where it would show up: a non-owner on the owner's own prefix.
    for (const role of ['TEACHER', 'ASSISTANT'] as const) {
      for (const prefix of ['admin', 'teacher', 'assistant'] as const) {
        grantLoader(role);
        const data = await loader(loaderArgs(prefix));

        expect(data.isOwner).toBe(false);
        for (const field of OWNER_ONLY_FIELDS) {
          expect(data.students[0]).not.toHaveProperty(field);
        }
      }
    }
  });
});

// ─── Loader: the OWNER-only field split ──────────────────────────────────────

describe('students loader — field split', () => {
  it('sends an OWNER the contact and grade fields', async () => {
    grantLoader('OWNER');

    const data = await loader(loaderArgs());

    expect(data.students[0]).toMatchObject({
      email: 'ada@school.test',
      school_id: 'F00123',
      letter_grade: 'A-',
      comment: 'strong on recursion',
    });
    expect(data.invitations[0]).toMatchObject({ school_email: 'grace@school.test' });
  });

  it.each([['TEACHER'], ['ASSISTANT']] as const)(
    'omits the owner-only student fields entirely for %s',
    async role => {
      grantLoader(role);

      const data = await loader(loaderArgs());
      // Inspected as a bag of keys on purpose: the assertions below are about
      // which keys EXIST, which the declared row type deliberately hides.
      const student = data.students[0] as unknown as Record<string, unknown>;

      // Identity and status still come through — the roster stays useful.
      expect(student).toMatchObject({
        id: 'student-1',
        name: 'Ada Lovelace',
        login: 'ada',
        has_accepted_invite: true,
      });
      // The keys are ABSENT, not null: nothing to un-hide on the client.
      for (const field of OWNER_ONLY_FIELDS) {
        expect(field in student).toBe(false);
      }
      // The allowlist also keeps unrelated User columns off the wire.
      expect('stripe_customer_id' in student).toBe(false);
      expect('ban_reason' in student).toBe(false);

      const serialized = JSON.stringify(data);
      expect(serialized).not.toContain('ada@school.test');
      expect(serialized).not.toContain('ada@github.test');
      expect(serialized).not.toContain('F00123');
      expect(serialized).not.toContain('strong on recursion');
    }
  );

  it.each([['TEACHER'], ['ASSISTANT']] as const)(
    "omits a pending invite's contact email for %s",
    async role => {
      grantLoader(role);

      const data = await loader(loaderArgs());
      const invite = data.invitations[0] as Record<string, unknown>;

      expect(invite).toMatchObject({ id: 'invite-1', student_name: 'Grace Hopper' });
      expect('school_email' in invite).toBe(false);
      expect(JSON.stringify(data)).not.toContain('grace@school.test');
    }
  );
});

// ─── Action: mutations stay OWNER-only ───────────────────────────────────────

describe('students action — mutations stay owner-only', () => {
  it('guards every mutation with the OWNER gate, not the teaching-team gate', async () => {
    mocks.requireClassroomAdmin.mockResolvedValue({
      userId: 'owner-1',
      classroom: CLASSROOM,
      membership: { id: 'm-1', role: 'OWNER' },
    });

    await action(actionArgs({ user: { id: 'student-1', login: 'ada' } }, 'removeStudent'));

    expect(mocks.requireClassroomAdmin).toHaveBeenCalledWith(expect.any(Request), CLASS_SLUG, {
      resourceType: 'STUDENT_ROSTER',
      action: 'remove_student',
    });
    expect(mocks.requireClassroomTeachingTeam).not.toHaveBeenCalled();
    expect(mocks.taskTrigger).toHaveBeenCalledTimes(1);
  });

  it.each([['removeStudent'], ['revokeInvite']] as const)(
    '%s is refused for non-OWNER staff, before any work happens',
    async intent => {
      // What requireClassroomAdmin does to a TEACHER/ASSISTANT: it throws.
      mocks.requireClassroomAdmin.mockRejectedValue(new Response('Forbidden', { status: 403 }));

      await expect(
        action(actionArgs({ user: { id: 'student-1' }, inviteId: 'invite-1' }, intent))
      ).rejects.toMatchObject({ status: 403 });

      expect(mocks.taskTrigger).not.toHaveBeenCalled();
      expect(mocks.deleteInvite).not.toHaveBeenCalled();
    }
  );

  it('revokes an invite for an OWNER', async () => {
    mocks.requireClassroomAdmin.mockResolvedValue({
      userId: 'owner-1',
      classroom: CLASSROOM,
      membership: { id: 'm-1', role: 'OWNER' },
    });

    const result = await action(actionArgs({ inviteId: 'invite-1' }, 'revokeInvite'));

    // The classroom is the gate's, never the body's; the service records the
    // revoke for the owner (its row is pinned in @classmoji/services'
    // peopleAudit integration test), and the route writes none.
    expect(mocks.deleteInvite).toHaveBeenCalledWith(CLASSROOM.id, 'invite-1', {
      userId: 'owner-1',
      role: 'OWNER',
      tool: 'web:roster.revoke_invite',
      impersonatedBy: null,
    });
    expect(result).toMatchObject({ action: 'REVOKE_INVITE', success: 'Invite revoked' });
    expect(mocks.auditCreate).not.toHaveBeenCalled();
  });

  it('names the admin viewing as the owner on the revoke row, and only then', async () => {
    mocks.requireClassroomAdmin.mockResolvedValue({
      userId: 'owner-1',
      classroom: CLASSROOM,
      membership: { id: 'm-1', role: 'OWNER' },
    });
    session.impersonatedBy = 'admin-1';
    try {
      await action(actionArgs({ inviteId: 'invite-1' }, 'revokeInvite'));
    } finally {
      session.impersonatedBy = null;
    }
    await action(actionArgs({ inviteId: 'invite-1' }, 'revokeInvite'));

    expect(mocks.deleteInvite.mock.calls.map(([, , actor]) => actor)).toEqual([
      {
        userId: 'owner-1',
        role: 'OWNER',
        tool: 'web:roster.revoke_invite',
        impersonatedBy: 'admin-1',
      },
      { userId: 'owner-1', role: 'OWNER', tool: 'web:roster.revoke_invite', impersonatedBy: null },
    ]);
  });

  it('reports a revoke that happened even when its audit row cannot be written', async () => {
    mocks.requireClassroomAdmin.mockResolvedValue({
      userId: 'owner-1',
      classroom: CLASSROOM,
      membership: { id: 'm-1', role: 'OWNER' },
    });
    mocks.deleteInvite.mockResolvedValue({ deleted: true, audit: { written: 0, missed: 1 } });

    const result = await action(actionArgs({ inviteId: 'invite-1' }, 'revokeInvite'));

    expect(result).toMatchObject({ action: 'REVOKE_INVITE', success: 'Invite revoked' });
  });

  it('answers an invite-link change normally even when its audit row cannot be written', async () => {
    mocks.requireClassroomAdmin.mockResolvedValue({
      userId: 'owner-1',
      classroom: CLASSROOM,
      membership: { id: 'm-1', role: 'OWNER' },
    });
    mocks.updateJoinLink.mockResolvedValue({
      enabled: false,
      code: 'secretcode123456',
      changed: true,
    });
    mocks.auditCreate.mockRejectedValue(new Error('audit down'));
    vi.spyOn(console, 'error').mockImplementation(() => {});

    const result = await action(actionArgs({ enabled: false }, 'updateJoinLink'));

    expect(result).toEqual({ joinLink: { enabled: false, code: 'secretcode123456' } });
    expect(mocks.updateJoinLink).toHaveBeenCalledTimes(1);
    // The row was attempted (and once more), without the code in it.
    expect(mocks.auditCreate).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(mocks.auditCreate.mock.calls)).not.toContain('secretcode123456');
  });

  it('records an invite-link change once, without the code', async () => {
    mocks.requireClassroomAdmin.mockResolvedValue({
      userId: 'owner-1',
      classroom: CLASSROOM,
      membership: { id: 'm-1', role: 'OWNER' },
    });
    mocks.updateJoinLink.mockResolvedValue({
      enabled: true,
      code: 'secretcode123456',
      changed: true,
    });
    mocks.auditCreate.mockResolvedValue({});

    const result = await action(actionArgs({ enabled: true }, 'updateJoinLink'));

    expect(result).toEqual({ joinLink: { enabled: true, code: 'secretcode123456' } });
    expect(mocks.updateJoinLink).toHaveBeenCalledWith(CLASSROOM.id, {
      enabled: true,
      reset: false,
    });
    expect(mocks.auditCreate).toHaveBeenCalledTimes(1);
    expect(mocks.auditCreate.mock.calls[0][0]).toMatchObject({
      classroom_id: CLASSROOM.id,
      action: 'UPDATE',
      resource_type: 'CLASSROOM_JOIN_LINK',
      data: { tool: 'web:roster.join_link', enabled: true, reset: false },
    });
    expect(JSON.stringify(mocks.auditCreate.mock.calls)).not.toContain('secretcode123456');
  });

  it('saving the invite link as it already was: the same answer, no row', async () => {
    mocks.requireClassroomAdmin.mockResolvedValue({
      userId: 'owner-1',
      classroom: CLASSROOM,
      membership: { id: 'm-1', role: 'OWNER' },
    });
    mocks.updateJoinLink.mockResolvedValue({
      enabled: false,
      code: 'secretcode123456',
      changed: false,
    });

    const result = await action(actionArgs({ enabled: false }, 'updateJoinLink'));

    expect(result).toEqual({ joinLink: { enabled: false, code: 'secretcode123456' } });
    expect(mocks.auditCreate).not.toHaveBeenCalled();
  });

  it('still says so when the invite link itself could not be changed', async () => {
    mocks.requireClassroomAdmin.mockResolvedValue({
      userId: 'owner-1',
      classroom: CLASSROOM,
      membership: { id: 'm-1', role: 'OWNER' },
    });
    mocks.updateJoinLink.mockRejectedValue(new Error('database away'));
    vi.spyOn(console, 'error').mockImplementation(() => {});

    const result = await action(actionArgs({ enabled: false }, 'updateJoinLink'));

    expect(result).toEqual({ error: 'Could not update the invite link. Please try again.' });
    expect(mocks.auditCreate).not.toHaveBeenCalled();
  });

  it("revokes only this classroom's invites: another classroom's invite id is not found and nothing is audited", async () => {
    mocks.requireClassroomAdmin.mockResolvedValue({
      userId: 'owner-1',
      classroom: CLASSROOM,
      membership: { id: 'm-1', role: 'OWNER' },
    });
    // The service deletes only where the invite's classroom matches; an id of
    // another classroom matches nothing.
    mocks.deleteInvite.mockResolvedValue({ deleted: false, audit: { written: 0, missed: 0 } });

    const result = await action(actionArgs({ inviteId: 'invite-of-class-2' }, 'revokeInvite'));

    expect(mocks.deleteInvite).toHaveBeenCalledWith(
      CLASSROOM.id,
      'invite-of-class-2',
      expect.objectContaining({ userId: 'owner-1' })
    );
    expect(result).toMatchObject({ action: 'REVOKE_INVITE', error: expect.any(String) });
    expect(result).not.toHaveProperty('success');
    expect(mocks.auditCreate).not.toHaveBeenCalled();
  });
});

// ─── Action: the removal payload ─────────────────────────────────────────────

describe('students action — removal payload', () => {
  const ownerWithSecrets = () =>
    mocks.requireClassroomAdmin.mockResolvedValue({
      userId: 'owner-1',
      classroom: {
        ...CLASSROOM,
        settings: { anthropic_api_key: 'sk-test' },
        git_organization: { id: 'org-1', login: 'dev-org', provider: 'GITHUB' },
      },
      membership: { id: 'm-1', role: 'OWNER' },
    });

  it('builds the payload from the database, without settings or the client user', async () => {
    ownerWithSecrets();

    await action(
      actionArgs(
        { user: { id: 'student-1', login: 'spoofed', email: 'ada@school.test' } },
        'removeStudent'
      )
    );

    expect(mocks.findByClassroomAndUser).toHaveBeenCalledWith('class-1', 'student-1', 'STUDENT');
    const [, { payload }] = mocks.taskTrigger.mock.calls[0] as [
      string,
      { payload: Record<string, unknown> },
    ];
    expect(payload).toEqual({
      user: { id: 'student-1', login: 'ada', has_accepted_invite: true },
      classroom: { id: 'class-1', slug: CLASS_SLUG },
      gitOrganization: expect.objectContaining({ id: 'org-1', login: 'dev-org' }),
      role: 'STUDENT',
      actorUserId: null,
      // Who the run records the completed removal for: the owner, as the gate
      // resolved them. The route writes no row of its own.
      auditActor: { userId: 'owner-1', role: 'OWNER', tool: 'web:students.remove' },
    });
    expect(JSON.stringify(payload)).not.toContain('sk-test');
    expect(JSON.stringify(payload)).not.toContain('ada@school.test');
    expect(mocks.auditCreate).not.toHaveBeenCalled();
  });

  it('under View as, the run’s actor names the admin', async () => {
    ownerWithSecrets();
    session.impersonatedBy = 'admin-1';
    try {
      await action(actionArgs({ user: { id: 'student-1' } }, 'removeStudent'));
    } finally {
      session.impersonatedBy = null;
    }
    const [, { payload }] = mocks.taskTrigger.mock.calls[0] as [
      string,
      { payload: Record<string, unknown> },
    ];
    expect(payload.auditActor).toEqual({
      userId: 'owner-1',
      role: 'OWNER',
      tool: 'web:students.remove',
      impersonatedBy: 'admin-1',
    });
  });

  it('a failed removal run keeps the block, on record, and says so (no removal row)', async () => {
    ownerWithSecrets();
    mocks.waitForRunCompletion.mockRejectedValue(new Error('Task failed'));
    vi.spyOn(console, 'error').mockImplementation(() => {});

    const result = await action(actionArgs({ user: { id: 'student-1' } }, 'removeStudent'));

    expect(result).toEqual({
      action: 'remove-user',
      error:
        'The removal did not finish. Please try again. Launches from the LMS and the class invite link stay ' +
        'blocked for this student until you remove them again or let them back in.',
    });
    expect(mocks.recordBlockWrite).toHaveBeenCalledWith(
      expect.objectContaining({ userId: 'owner-1', role: 'OWNER', tool: 'web:students.remove' }),
      { classroomId: 'class-1', userId: 'student-1', rows: 1 }
    );
    expect(mocks.liftBlock).not.toHaveBeenCalled();
    expect(mocks.auditCreate).not.toHaveBeenCalled();
  });

  it('refuses a user who is not a student in this classroom', async () => {
    ownerWithSecrets();
    mocks.findByClassroomAndUser.mockResolvedValue(null);

    const result = await action(actionArgs({ user: { id: 'someone-else' } }, 'removeStudent'));

    expect(mocks.taskTrigger).not.toHaveBeenCalled();
    expect(mocks.writeBlockForRemoval).not.toHaveBeenCalled();
    expect(result).toEqual(expect.objectContaining({ error: expect.any(String) }));
  });
});

// ─── Action: the removal block comes first ───────────────────────────────────

describe('students action — the removal block', () => {
  beforeEach(() => {
    mocks.requireClassroomAdmin.mockResolvedValue({
      userId: 'owner-1',
      classroom: CLASSROOM,
      membership: { id: 'm-1', role: 'OWNER' },
    });
  });

  it('writes the block for the resolved student, in this classroom, before the run', async () => {
    await action(actionArgs({ user: { id: 'student-1' } }, 'removeStudent'));

    expect(mocks.writeBlockForRemoval).toHaveBeenCalledWith(expect.anything(), {
      classroomId: 'class-1',
      userId: 'student-1',
      writtenBy: 'owner-1',
    });
    expect(mocks.writeBlockForRemoval.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.taskTrigger.mock.invocationCallOrder[0]
    );
    // The block is recorded before the run is started.
    expect(mocks.recordBlockWrite.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.taskTrigger.mock.invocationCallOrder[0]
    );
  });

  it('a drop confirmed on Gradebook → LMS (the body that screen posts here) writes the block first', async () => {
    // admin.$class.grades_.lms posts `{ user: { id } }` to `?/removeStudent`.
    await action(actionArgs({ user: { id: 'student-1' } }, 'removeStudent'));
    expect(mocks.writeBlockForRemoval).toHaveBeenCalledWith(expect.anything(), {
      classroomId: 'class-1',
      userId: 'student-1',
      writtenBy: 'owner-1',
    });
    expect(mocks.taskTrigger).toHaveBeenCalledTimes(1);
    expect(mocks.writeBlockForRemoval.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.taskTrigger.mock.invocationCallOrder[0]
    );
  });

  it('removes only the STUDENT row of a member of the teaching team: the block recorded, the run started, the role named', async () => {
    mocks.writeBlockForRemoval.mockResolvedValue({ written: 1, keys: 0, staff: true });
    const result = await action(actionArgs({ user: { id: 'student-1' } }, 'removeStudent'));
    expect(mocks.recordBlockWrite).toHaveBeenCalledWith(expect.anything(), {
      classroomId: 'class-1',
      userId: 'student-1',
      rows: 1,
    });
    expect(mocks.taskTrigger).toHaveBeenCalledWith(
      'remove_user_from_organization',
      expect.objectContaining({ payload: expect.objectContaining({ role: 'STUDENT' }) })
    );
    expect(result).toEqual({
      action: 'remove-user',
      success: 'Removed as a student. ' + STAYS,
    });

    // A run that failed leaves the STUDENT row and the block: the answer says so.
    mocks.waitForRunCompletion.mockRejectedValueOnce(new Error('Task failed'));
    vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(await action(actionArgs({ user: { id: 'student-1' } }, 'removeStudent'))).toEqual({
      action: 'remove-user',
      error: 'The removal did not finish. Please try again. ' + STAYS,
    });
  });

  it('the block write refusing the owner’s student view starts no run, with its sentence', async () => {
    mocks.writeBlockForRemoval.mockRejectedValue(
      new realBlock.StudentRemovalRefusal('test_student')
    );
    const result = await action(actionArgs({ user: { id: 'student-1' } }, 'removeStudent'));
    expect(mocks.taskTrigger).not.toHaveBeenCalled();
    expect(mocks.recordBlockWrite).not.toHaveBeenCalled();
    expect(result).toEqual({
      action: 'remove-user',
      error: new realBlock.StudentRemovalRefusal('test_student').message,
    });
  });

  it('starts no removal when the block cannot be written, and says so', async () => {
    mocks.writeBlockForRemoval.mockRejectedValue(new Error('db down'));
    vi.spyOn(console, 'error').mockImplementation(() => {});

    const result = await action(actionArgs({ user: { id: 'student-1' } }, 'removeStudent'));

    expect(mocks.taskTrigger).not.toHaveBeenCalled();
    expect(mocks.recordBlockWrite).not.toHaveBeenCalled();
    expect(result).toEqual({
      action: 'remove-user',
      error: 'The student was not removed: the removal could not be saved. Please try again.',
    });
  });
});

// ─── Removed students: the OWNER's list and "Let back in" ────────────────────

describe('students loader — removed students', () => {
  const BLOCKED = {
    userId: 'gone-1',
    name: 'Gone Student',
    image: null,
    removedAt: new Date('2026-12-01T00:00:00Z'),
    hasMembership: false,
    staff: true,
  };

  it('lists them to an OWNER on the /admin prefix', async () => {
    grantLoader('OWNER');
    mocks.listBlockedForOwner.mockResolvedValue([BLOCKED]);

    const data = await loader(loaderArgs());

    expect(mocks.listBlockedForOwner).toHaveBeenCalledWith('class-1');
    expect(data.removedStudents).toEqual([
      {
        userId: 'gone-1',
        name: 'Gone Student',
        image: null,
        removedAt: '2026-12-01T00:00:00.000Z',
        hasMembership: false,
        staff: true,
      },
    ]);
    // The LMS side is said only in a class linked to an LMS course.
    expect(data.lmsLinked).toBe(false);
    hasCourseLink.mockResolvedValueOnce(true);
    expect((await loader(loaderArgs())).lmsLinked).toBe(true);
    expect(hasCourseLink).toHaveBeenCalledWith('class-1');
  });

  it.each([
    ['TEACHER', 'teacher'],
    ['ASSISTANT', 'assistant'],
    ['OWNER', 'teacher'],
  ] as const)('never reads or sends them to %s on /%s', async (role, prefix) => {
    grantLoader(role);
    mocks.listBlockedForOwner.mockResolvedValue([BLOCKED]);

    const data = await loader(loaderArgs(prefix));

    expect(data.removedStudents).toEqual([]);
    expect(mocks.listBlockedForOwner).not.toHaveBeenCalled();
  });
});

describe('students action — letting a removed student back in', () => {
  const owner = (over: Record<string, unknown> = {}) =>
    mocks.requireClassroomAdmin.mockResolvedValue({
      userId: 'owner-1',
      classroom: CLASSROOM,
      membership: { id: 'm-1', role: 'OWNER' },
      ...over,
    });

  it('lifts the block for an OWNER, in the gate’s classroom, with their actor', async () => {
    owner();
    mocks.liftBlock.mockResolvedValue({ lifted: 2, audit: { written: 1, missed: 0 } });

    const result = await action(actionArgs({ userId: 'gone-1' }, 'liftBlock'));

    expect(mocks.liftBlock).toHaveBeenCalledWith({
      classroomId: 'class-1',
      userId: 'gone-1',
      actor: {
        userId: 'owner-1',
        role: 'OWNER',
        tool: 'web:students.lift_block',
        impersonatedBy: null,
      },
    });
    expect(result).toEqual({
      action: 'LIFT_BLOCK',
      success: 'They can join this class again.',
    });
    expect(mocks.recordRefusal).not.toHaveBeenCalled();
  });

  it('answers a user with no block here as not on the list', async () => {
    owner();
    mocks.liftBlock.mockResolvedValue({ lifted: 0, audit: { written: 0, missed: 0 } });

    const result = await action(actionArgs({ userId: 'someone-of-another-class' }, 'liftBlock'));

    expect(result).toEqual({
      action: 'LIFT_BLOCK',
      error: 'That student is not on the removed list.',
    });
  });

  it('is refused for a TEACHER by the OWNER gate (which records it), before any lift', async () => {
    // What requireClassroomAdmin does to a TEACHER: records the refusal, throws.
    mocks.requireClassroomAdmin.mockRejectedValue(new Response('Forbidden', { status: 403 }));

    await expect(action(actionArgs({ userId: 'gone-1' }, 'liftBlock'))).rejects.toMatchObject({
      status: 403,
    });

    expect(mocks.requireClassroomAdmin).toHaveBeenCalledWith(expect.any(Request), CLASS_SLUG, {
      resourceType: 'STUDENT_ROSTER',
      action: 'remove_student',
    });
    expect(mocks.requireClassroomTeachingTeam).not.toHaveBeenCalled();
    expect(mocks.liftBlock).not.toHaveBeenCalled();
  });

  it('is refused under View as, recorded as impersonating', async () => {
    owner({ impersonatedBy: 'admin-1' });

    const result = await action(actionArgs({ userId: 'gone-1' }, 'liftBlock'));

    expect(result).toEqual({
      action: 'LIFT_BLOCK',
      error: "Removed students can't be let back in while viewing as another user.",
    });
    expect(mocks.liftBlock).not.toHaveBeenCalled();
    expect(mocks.recordRefusal).toHaveBeenCalledWith(
      expect.any(Request),
      expect.objectContaining({ userId: 'owner-1', role: 'OWNER', impersonatedBy: 'admin-1' }),
      { tool: 'web:admin.students', reason: 'impersonating' }
    );
  });

  it('is refused in a classroom read-only for the caller (the mutation gate)', async () => {
    owner();
    mocks.assertClassroomMutationAllowed.mockImplementation(() => {
      throw new Response('Locked', { status: 403 });
    });

    await expect(action(actionArgs({ userId: 'gone-1' }, 'liftBlock'))).rejects.toMatchObject({
      status: 403,
    });
    expect(mocks.liftBlock).not.toHaveBeenCalled();
  });
});

describe('students loader — students whose LMS link can be undone', () => {
  it('lists them to an OWNER on the /admin prefix', async () => {
    grantLoader('OWNER');
    mocks.undoableUserIds.mockResolvedValue(new Set(['student-1']));

    const data = await loader(loaderArgs());

    expect(mocks.undoableUserIds).toHaveBeenCalledWith('class-1');
    expect(data.undoableLinks).toEqual(['student-1']);
  });

  it.each([
    ['TEACHER', 'teacher'],
    ['ASSISTANT', 'assistant'],
    ['OWNER', 'teacher'],
  ] as const)('never reads or sends them to %s on /%s', async (role, prefix) => {
    grantLoader(role);
    mocks.undoableUserIds.mockResolvedValue(new Set(['student-1']));

    const data = await loader(loaderArgs(prefix));

    expect(data.undoableLinks).toEqual([]);
    expect(mocks.undoableUserIds).not.toHaveBeenCalled();
  });
});

describe("students action — undoing a student's LMS link", () => {
  const owner = (over: Record<string, unknown> = {}) =>
    mocks.requireClassroomAdmin.mockResolvedValue({
      userId: 'owner-1',
      classroom: CLASSROOM,
      membership: { id: 'm-1', role: 'OWNER', has_accepted_invite: true },
      ...over,
    });
  const ownerActor = (tool: string) => ({
    userId: 'owner-1',
    role: 'OWNER',
    tool,
    impersonatedBy: null,
  });

  it('undoes it for an OWNER, in the gate’s classroom, with their actor', async () => {
    owner();
    mocks.undoPairing.mockResolvedValue({
      keys: 1,
      endedSessions: 1,
      removal: null,
      audit: { written: 1, missed: 0 },
    });

    const result = await action(actionArgs({ userId: 'student-1' }, 'undoLtiLink'));

    expect(mocks.undoPairing).toHaveBeenCalledWith({
      classroomId: 'class-1',
      userId: 'student-1',
      actor: ownerActor('web:students.undo_lti_link'),
      remove: false,
    });
    expect(result).toMatchObject({ action: 'UNDO_LTI_LINK', success: expect.any(String) });
    expect(mocks.waitForRunCompletion).not.toHaveBeenCalled();
  });

  it('undo and remove waits for the removal run the service started', async () => {
    owner();
    mocks.undoPairing.mockResolvedValue({
      keys: 1,
      endedSessions: 0,
      removal: { runId: 'run-9' },
      audit: { written: 2, missed: 0 },
    });

    const result = await action(actionArgs({ userId: 'student-1' }, 'undoLtiLinkAndRemove'));

    expect(mocks.undoPairing).toHaveBeenCalledWith({
      classroomId: 'class-1',
      userId: 'student-1',
      actor: ownerActor('web:students.undo_lti_link_remove'),
      remove: true,
    });
    expect(mocks.waitForRunCompletion).toHaveBeenCalledWith('run-9');
    expect(result).toEqual({
      action: 'UNDO_LTI_LINK_REMOVE',
      success: 'LMS link undone and student removed',
    });
  });

  it('undo and remove of a member of the teaching team says their role stays', async () => {
    owner();
    mocks.undoPairing.mockResolvedValue({
      keys: 1,
      endedSessions: 0,
      removal: { runId: 'run-9' },
      blocked: true,
      staff: true,
      audit: { written: 3, missed: 0 },
    });
    const result = await action(actionArgs({ userId: 'student-1' }, 'undoLtiLinkAndRemove'));
    expect(result).toEqual({
      action: 'UNDO_LTI_LINK_REMOVE',
      success: 'LMS link undone and removed as a student. ' + STAYS,
    });
  });

  it('says so when the removal did not start or did not finish', async () => {
    owner();
    mocks.undoPairing.mockResolvedValueOnce({
      keys: 1,
      endedSessions: 0,
      removal: { error: 'not_started' },
      blocked: true,
      audit: { written: 2, missed: 0 },
    });
    const notStarted = await action(actionArgs({ userId: 'student-1' }, 'undoLtiLinkAndRemove'));
    expect(notStarted).toMatchObject({ error: expect.stringContaining('did not start') });
    expect(notStarted).toMatchObject({
      error: expect.stringContaining('the class invite link stay blocked'),
    });

    // A member of the teaching team: their role stays, and the block waits on it.
    mocks.undoPairing.mockResolvedValueOnce({
      keys: 1,
      endedSessions: 0,
      removal: { error: 'not_started' },
      blocked: true,
      staff: true,
      audit: { written: 2, missed: 0 },
    });
    const staff = await action(actionArgs({ userId: 'student-1' }, 'undoLtiLinkAndRemove'));
    expect(staff).toEqual({
      action: 'UNDO_LTI_LINK_REMOVE',
      error: 'The LMS link was undone, but the removal did not start. ' + STAYS,
    });

    mocks.undoPairing.mockResolvedValueOnce({
      keys: 1,
      endedSessions: 0,
      removal: { error: 'timed_out' },
      audit: { written: 2, missed: 0 },
    });
    const timedOut = await action(actionArgs({ userId: 'student-1' }, 'undoLtiLinkAndRemove'));
    expect(timedOut).toMatchObject({
      error: expect.stringContaining('may or may not have started'),
    });
    expect(mocks.waitForRunCompletion).not.toHaveBeenCalled();

    mocks.undoPairing.mockResolvedValueOnce({
      keys: 1,
      endedSessions: 0,
      removal: { runId: 'run-9' },
      audit: { written: 2, missed: 0 },
    });
    mocks.waitForRunCompletion.mockRejectedValueOnce(new Error('run failed'));
    const notFinished = await action(actionArgs({ userId: 'student-1' }, 'undoLtiLinkAndRemove'));
    expect(notFinished).toMatchObject({ error: expect.stringContaining('did not finish') });
  });

  it('answers a refusal of the service with its message; a class in the other mode is recorded', async () => {
    owner();
    mocks.undoPairing.mockRejectedValueOnce(new pairingRefusal('launch_only'));
    const launchOnly = await action(actionArgs({ userId: 'student-1' }, 'undoLtiLink'));
    expect(launchOnly).toEqual({ action: 'UNDO_LTI_LINK', error: 'refused: launch_only' });
    expect(mocks.recordRefusal).not.toHaveBeenCalled();

    mocks.undoPairing.mockRejectedValueOnce(new pairingRefusal('not_removable'));
    const notRemovable = await action(actionArgs({ userId: 'student-1' }, 'undoLtiLinkAndRemove'));
    expect(notRemovable).toEqual({
      action: 'UNDO_LTI_LINK_REMOVE',
      error: 'refused: not_removable',
    });
    expect(mocks.recordRefusal).not.toHaveBeenCalled();

    mocks.undoPairing.mockRejectedValueOnce(new pairingRefusal('not_classmoji_mode'));
    await action(actionArgs({ userId: 'student-1' }, 'undoLtiLink'));
    expect(mocks.recordRefusal).toHaveBeenCalledWith(
      expect.any(Request),
      expect.objectContaining({ userId: 'owner-1', role: 'OWNER' }),
      { tool: 'web:admin.students', reason: 'feature_off' }
    );
  });

  it.each(['undoLtiLink', 'undoLtiLinkAndRemove'])(
    'refuses %s for a TEACHER by the OWNER gate (which records it), before any undo',
    async intent => {
      mocks.requireClassroomAdmin.mockRejectedValue(new Response('Forbidden', { status: 403 }));

      await expect(action(actionArgs({ userId: 'student-1' }, intent))).rejects.toMatchObject({
        status: 403,
      });
      expect(mocks.requireClassroomTeachingTeam).not.toHaveBeenCalled();
      expect(mocks.undoPairing).not.toHaveBeenCalled();
    }
  );

  it.each(['undoLtiLink', 'undoLtiLinkAndRemove'])(
    'refuses %s under View as, recorded as impersonating',
    async intent => {
      owner({ impersonatedBy: 'admin-1' });

      const result = await action(actionArgs({ userId: 'student-1' }, intent));

      expect(result).toMatchObject({ error: expect.stringContaining('viewing as another user') });
      expect(mocks.undoPairing).not.toHaveBeenCalled();
      expect(mocks.recordRefusal).toHaveBeenCalledWith(
        expect.any(Request),
        expect.objectContaining({ userId: 'owner-1', role: 'OWNER', impersonatedBy: 'admin-1' }),
        { tool: 'web:admin.students', reason: 'impersonating' }
      );
    }
  );

  it.each(['undoLtiLink', 'undoLtiLinkAndRemove'])(
    'refuses %s for an OWNER whose invite is not accepted, recorded as role',
    async intent => {
      owner({ membership: { id: 'm-1', role: 'OWNER', has_accepted_invite: false } });

      const result = await action(actionArgs({ userId: 'student-1' }, intent));

      expect(result).toMatchObject({
        error: 'Accept your invite to this class to undo an LMS link.',
      });
      expect(mocks.undoPairing).not.toHaveBeenCalled();
      expect(mocks.recordRefusal).toHaveBeenCalledWith(
        expect.any(Request),
        expect.objectContaining({ userId: 'owner-1', role: 'OWNER' }),
        { tool: 'web:admin.students', reason: 'role' }
      );
    }
  );

  it('is refused in a classroom read-only for the caller (the mutation gate)', async () => {
    owner();
    mocks.assertClassroomMutationAllowed.mockImplementation(() => {
      throw new Response('Locked', { status: 403 });
    });

    await expect(action(actionArgs({ userId: 'student-1' }, 'undoLtiLink'))).rejects.toMatchObject({
      status: 403,
    });
    expect(mocks.undoPairing).not.toHaveBeenCalled();
  });
});
