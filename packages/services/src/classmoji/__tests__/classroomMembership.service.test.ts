import { describe, it, expect, vi, beforeEach } from 'vitest';

// The membership mutation paths (remove/removeById/update/updateById) must never
// leave a classroom with zero OWNERs. We mock the Prisma client so we can drive
// the owner count and assert the guard fires (or stays out of the way) exactly
// when it should.
const findFirstMock = vi.fn();
const findUniqueMock = vi.fn();
const countMock = vi.fn();
const updateMock = vi.fn();
const updateManyMock = vi.fn();
const deleteManyMock = vi.fn();
const createManyMock = vi.fn();
const deleteMock = vi.fn();
const queryRawMock = vi.fn();
const teamLeaveMock = vi.fn();
const transactionMock = vi.fn((fn: (tx: unknown) => unknown) => fn(client));

// The transaction client exposes the same model methods, so the assertions below
// hold whether a call went through `$transaction` or not, plus the raw query
// used for the row lock.
const client = {
  classroomMembership: {
    findFirst: (...args: unknown[]) => findFirstMock(...args),
    findUnique: (...args: unknown[]) => findUniqueMock(...args),
    count: (...args: unknown[]) => countMock(...args),
    update: (...args: unknown[]) => updateMock(...args),
    updateMany: (...args: unknown[]) => updateManyMock(...args),
    deleteMany: (...args: unknown[]) => deleteManyMock(...args),
    createMany: (...args: unknown[]) => createManyMock(...args),
    delete: (...args: unknown[]) => deleteMock(...args),
  },
  // Student logins are looked up on the classroom organization's provider.
  classroom: {
    findUnique: async () => ({
      git_organization: { provider: 'GITHUB', gitlab_instance_id: null },
    }),
  },
  teamMembership: {
    findMany: async () => [{ team_id: 'team-1' }],
    deleteMany: (...args: unknown[]) => teamLeaveMock(...args),
  },
  $queryRaw: (...args: unknown[]) => queryRawMock(...args),
  $transaction: (fn: (tx: unknown) => unknown) => transactionMock(fn),
};

vi.mock('@classmoji/database', async () => ({
  ...(await vi.importActual<typeof import('@classmoji/database/gitIdentity')>(
    '@classmoji/database/gitIdentity'
  )),

  default: () => client,
}));

const { GIT_IDENTITY, whereGitUsername } = await import('@classmoji/database/gitIdentity');

const LAST_OWNER_ERROR = 'Cannot remove the last owner of a classroom';

// The owner rules themselves (who counts, who takes over) are planOwner's own
// tests. Here the stand-in keeps the old "count the owners, refuse at one"
// shape so these tests pin what this module does: lock, guard, hand off, write,
// in that order, in one transaction.
const handOffMock = vi.fn();
const auditChangeMock = vi.fn();
const onOwnerAcceptedMock = vi.fn();
vi.mock('../planOwner.service.ts', () => ({
  LAST_OWNER_ERROR: 'Cannot remove the last owner of a classroom',
  assertOwnerRemains: async (
    db: { classroomMembership: { count: (a: unknown) => Promise<number> } },
    classroomId: string
  ) => {
    const owners = await db.classroomMembership.count({
      where: { classroom_id: classroomId, role: 'OWNER' },
    });
    if (owners <= 1) throw new Error('Cannot remove the last owner of a classroom');
  },
  handOffPlanOwnership: (...a: unknown[]) => handOffMock(...a),
  auditPlanOwnerChange: (...a: unknown[]) => auditChangeMock(...a),
  onOwnerAccepted: (...a: unknown[]) => onOwnerAcceptedMock(...a),
}));

const membershipService = await import('../classroomMembership.service.ts');

beforeEach(() => {
  findFirstMock.mockReset();
  findUniqueMock.mockReset();
  countMock.mockReset();
  updateMock.mockReset();
  updateManyMock.mockReset();
  deleteManyMock.mockReset();
  deleteMock.mockReset();
  queryRawMock.mockReset();
  transactionMock.mockClear();

  updateMock.mockResolvedValue({ id: 'm1' });
  updateManyMock.mockResolvedValue({ count: 1 });
  deleteManyMock.mockResolvedValue({ count: 1 });
  deleteMock.mockResolvedValue({ id: 'm1' });
  queryRawMock.mockResolvedValue([{ id: 'c1' }]);
  handOffMock.mockReset();
  handOffMock.mockResolvedValue(null);
  auditChangeMock.mockReset();
  onOwnerAcceptedMock.mockReset();
});

describe('remove', () => {
  it('throws when removing the last owner', async () => {
    findFirstMock.mockResolvedValue({ id: 'm1', role: 'OWNER' });
    countMock.mockResolvedValue(1);

    await expect(membershipService.remove('c1', 'u1')).rejects.toThrow(LAST_OWNER_ERROR);
    expect(deleteManyMock).not.toHaveBeenCalled();
  });

  it('allows removing an owner when another owner remains', async () => {
    findFirstMock.mockResolvedValue({ id: 'm1', role: 'OWNER' });
    countMock.mockResolvedValue(2);

    await membershipService.remove('c1', 'u1');
    expect(deleteManyMock).toHaveBeenCalledTimes(1);
  });

  it('allows removing a non-owner without counting owners', async () => {
    findFirstMock.mockResolvedValue(null);

    await membershipService.remove('c1', 'u1');
    expect(countMock).not.toHaveBeenCalled();
    expect(deleteManyMock).toHaveBeenCalledTimes(1);
  });

  it('removes only the requested non-owner role when the user has multiple roles', async () => {
    await membershipService.remove('c1', 'u1', 'STUDENT');

    expect(findFirstMock).not.toHaveBeenCalled();
    expect(countMock).not.toHaveBeenCalled();
    // A named non-owner role cannot change the owner count, so no transaction.
    expect(transactionMock).not.toHaveBeenCalled();
    expect(deleteManyMock).toHaveBeenCalledWith({
      where: { classroom_id: 'c1', user_id: 'u1', role: 'STUDENT' },
    });
    // A student who leaves the class leaves its teams, unless a STUDENT row remains.
    expect(teamLeaveMock).toHaveBeenCalledWith({
      where: {
        user_id: 'u1',
        team: { classroom_id: 'c1' },
        user: { classroom_memberships: { none: { classroom_id: 'c1', role: 'STUDENT' } } },
      },
    });
  });

  it('still protects a targeted owner removal', async () => {
    findFirstMock.mockResolvedValue({ id: 'm1', role: 'OWNER' });
    countMock.mockResolvedValue(1);

    await expect(membershipService.remove('c1', 'u1', 'OWNER')).rejects.toThrow(LAST_OWNER_ERROR);
    expect(deleteManyMock).not.toHaveBeenCalled();
  });

  it('counts the owners inside the transaction, behind a row lock on the classroom', async () => {
    findFirstMock.mockResolvedValue({ id: 'm1', role: 'OWNER' });
    countMock.mockResolvedValue(2);

    await membershipService.remove('c1', 'u1', 'OWNER');

    expect(transactionMock).toHaveBeenCalledTimes(1);
    const [strings, ...values] = queryRawMock.mock.calls[0] as [string[], ...unknown[]];
    expect(strings.join('?')).toContain('FOR UPDATE');
    expect(values).toEqual(['c1']);
    // The lock is taken BEFORE the count that authorizes the delete, and the
    // delete happens after both.
    expect(queryRawMock.mock.invocationCallOrder[0]).toBeLessThan(
      countMock.mock.invocationCallOrder[0]
    );
    expect(countMock.mock.invocationCallOrder[0]).toBeLessThan(
      deleteManyMock.mock.invocationCallOrder[0]
    );
  });

  it('leaves exactly one owner when two owner removals run at once', async () => {
    findFirstMock.mockResolvedValue({ id: 'm1', role: 'OWNER' });
    // Two owners to start with. The removals serialize on the classroom row
    // lock, so the second one counts the owners the first one left behind and
    // is refused — the classroom cannot end up with none.
    countMock.mockResolvedValueOnce(2).mockResolvedValueOnce(1);

    const results = await Promise.allSettled([
      membershipService.remove('c1', 'owner-a', 'OWNER'),
      membershipService.remove('c1', 'owner-b', 'OWNER'),
    ]);

    expect(results.map(r => r.status).sort()).toEqual(['fulfilled', 'rejected']);
    const rejected = results.find(r => r.status === 'rejected') as PromiseRejectedResult;
    expect((rejected.reason as Error).message).toBe(LAST_OWNER_ERROR);
    // One OWNER row deleted (the other call is the same removal's test student).
    const ownerDeletes = deleteManyMock.mock.calls.filter(
      ([arg]) => (arg as { where: { role?: string } }).where.role === 'OWNER'
    );
    expect(ownerDeletes).toHaveLength(1);
  });

  it('removing an owner also removes their assistant role and test student, never a real STUDENT row', async () => {
    findFirstMock.mockResolvedValue({ id: 'm1', role: 'OWNER' });
    countMock.mockResolvedValue(2);
    deleteManyMock.mockResolvedValue({ count: 1 });

    await membershipService.remove('c1', 'u1', 'OWNER');

    expect(deleteManyMock.mock.calls.map(([arg]) => (arg as { where: object }).where)).toEqual([
      { classroom_id: 'c1', user_id: 'u1', role: 'OWNER' },
      {
        classroom_id: 'c1',
        user_id: 'u1',
        OR: [{ role: 'ASSISTANT' }, { role: 'STUDENT', is_test_student: true }],
      },
    ]);
  });

  it('removing a non-owner role touches no other row', async () => {
    deleteManyMock.mockResolvedValue({ count: 1 });
    await membershipService.remove('c1', 'u1', 'TEACHER');
    expect(deleteManyMock).toHaveBeenCalledTimes(1);
  });
});

describe('plan-owner hand-off', () => {
  it('hands the classroom on inside the transaction, after the guard and before the delete', async () => {
    findFirstMock.mockResolvedValue({ id: 'm1', role: 'OWNER' });
    countMock.mockResolvedValue(2);

    await membershipService.remove('c1', 'u1', 'OWNER');

    expect(handOffMock).toHaveBeenCalledWith(client, 'c1', 'u1');
    expect(countMock.mock.invocationCallOrder[0]).toBeLessThan(
      handOffMock.mock.invocationCallOrder[0]
    );
    expect(handOffMock.mock.invocationCallOrder[0]).toBeLessThan(
      deleteManyMock.mock.invocationCallOrder[0]
    );
  });

  it('audits a hand-off as the owner who asked for the removal', async () => {
    findFirstMock.mockResolvedValue({ id: 'm1', role: 'OWNER' });
    countMock.mockResolvedValue(2);
    const change = { classroomId: 'c1', from: 'u1', to: 'u2' };
    handOffMock.mockResolvedValue(change);

    await membershipService.remove('c1', 'u1', 'OWNER', { actorUserId: 'boss' });

    expect(auditChangeMock).toHaveBeenCalledWith(change, {
      actorUserId: 'boss',
      reason: 'owner_left',
      tool: undefined,
    });
  });

  it("names the removal's surface on the hand-off row when the run carries its actor", async () => {
    findFirstMock.mockResolvedValue({ id: 'm1', role: 'OWNER' });
    countMock.mockResolvedValue(2);
    const change = { classroomId: 'c1', from: 'u1', to: 'u2' };
    handOffMock.mockResolvedValue(change);

    await membershipService.remove('c1', 'u1', 'OWNER', {
      actorUserId: 'boss',
      audit: { userId: 'boss', role: 'OWNER', tool: 'web:staff.remove' },
    });

    expect(auditChangeMock).toHaveBeenCalledWith(change, {
      actorUserId: 'boss',
      reason: 'owner_left',
      tool: 'web:staff.remove',
    });
  });

  it('does not hand anything off when the removal is refused', async () => {
    findFirstMock.mockResolvedValue({ id: 'm1', role: 'OWNER' });
    countMock.mockResolvedValue(1);

    await expect(membershipService.remove('c1', 'u1', 'OWNER')).rejects.toThrow(LAST_OWNER_ERROR);
    expect(handOffMock).not.toHaveBeenCalled();
    expect(auditChangeMock).not.toHaveBeenCalled();
  });

  it('hands off when an owner is demoted too', async () => {
    findUniqueMock.mockResolvedValue({
      id: 'm1',
      role: 'OWNER',
      classroom_id: 'c1',
      user_id: 'u1',
    });
    countMock.mockResolvedValue(2);
    updateMock.mockResolvedValue({ id: 'm1', role: 'TEACHER', user_id: 'u1' });

    await membershipService.updateById('m1', { role: 'TEACHER' });

    expect(handOffMock).toHaveBeenCalledWith(client, 'c1', 'u1');
  });

  it('lets an owner who accepts take over classrooms with no plan owner', async () => {
    updateMock.mockResolvedValue({ id: 'm1', role: 'OWNER', user_id: 'u1' });

    await membershipService.updateById('m1', { has_accepted_invite: true });

    expect(onOwnerAcceptedMock).toHaveBeenCalledWith('u1', {});
  });

  it('gives an owner who accepts an ASSISTANT row and a test student, keeping rows they hold', async () => {
    updateMock.mockResolvedValue({ id: 'm1', role: 'OWNER', user_id: 'u1', classroom_id: 'c1' });

    await membershipService.updateById('m1', { has_accepted_invite: true });

    expect(createManyMock).toHaveBeenCalledWith({
      data: [
        {
          classroom_id: 'c1',
          user_id: 'u1',
          role: 'ASSISTANT',
          has_accepted_invite: true,
          is_test_student: false,
        },
        {
          classroom_id: 'c1',
          user_id: 'u1',
          role: 'STUDENT',
          has_accepted_invite: true,
          is_test_student: true,
        },
      ],
      skipDuplicates: true,
    });
  });

  it('grants nothing to an owner whose update is not an acceptance', async () => {
    updateMock.mockResolvedValue({ id: 'm1', role: 'OWNER', user_id: 'u1', classroom_id: 'c1' });

    await membershipService.updateById('m1', { pin_order: 1 });

    expect(createManyMock).not.toHaveBeenCalled();
  });

  it('hands the claim the admin viewing as the owner who accepts', async () => {
    updateMock.mockResolvedValue({ id: 'm1', role: 'OWNER', user_id: 'u1' });

    await membershipService.updateById(
      'm1',
      { has_accepted_invite: true },
      { actorUserId: 'u1', impersonatedBy: 'admin-1' }
    );

    expect(onOwnerAcceptedMock).toHaveBeenCalledWith('u1', { impersonatedBy: 'admin-1' });
  });

  it('names no admin on the claim when someone else accepted for the owner', async () => {
    updateMock.mockResolvedValue({ id: 'm1', role: 'OWNER', user_id: 'u1' });

    await membershipService.updateById(
      'm1',
      { has_accepted_invite: true },
      { actorUserId: 'u2', impersonatedBy: 'admin-1' }
    );

    expect(onOwnerAcceptedMock).toHaveBeenCalledWith('u1', {});
  });

  it('does not claim anything when a student accepts', async () => {
    updateMock.mockResolvedValue({ id: 'm1', role: 'STUDENT', user_id: 'u1' });

    await membershipService.updateById('m1', { has_accepted_invite: true });

    expect(onOwnerAcceptedMock).not.toHaveBeenCalled();
  });
});

describe('shouldRemoveFromGitOrg', () => {
  it('keeps the user in the organization when another role remains in the classroom', async () => {
    countMock.mockResolvedValue(1);

    await expect(
      membershipService.shouldRemoveFromGitOrg('g1', 'u1', 'c1', 'STUDENT')
    ).resolves.toBe(false);
    expect(countMock).toHaveBeenCalledWith({
      where: {
        user_id: 'u1',
        classroom: { git_org_id: 'g1' },
        NOT: { classroom_id: 'c1', role: 'STUDENT' },
      },
    });
  });

  it('removes the user from the organization when no other role remains', async () => {
    countMock.mockResolvedValue(0);

    await expect(
      membershipService.shouldRemoveFromGitOrg('g1', 'u1', 'c1', 'ASSISTANT')
    ).resolves.toBe(true);
  });
});

describe('removeById', () => {
  it('throws when removing the last owner', async () => {
    findUniqueMock.mockResolvedValue({ id: 'm1', role: 'OWNER', classroom_id: 'c1' });
    countMock.mockResolvedValue(1);

    await expect(membershipService.removeById('m1')).rejects.toThrow(LAST_OWNER_ERROR);
    expect(deleteMock).not.toHaveBeenCalled();
  });

  it('allows removing a non-owner without counting owners', async () => {
    findUniqueMock.mockResolvedValue({ id: 'm1', role: 'STUDENT', classroom_id: 'c1' });

    await membershipService.removeById('m1');
    expect(countMock).not.toHaveBeenCalled();
    expect(deleteMock).toHaveBeenCalledTimes(1);
  });
});

describe('update', () => {
  it('throws when demoting the last owner', async () => {
    findFirstMock.mockResolvedValue({ id: 'm1', role: 'OWNER' });
    countMock.mockResolvedValue(1);

    await expect(membershipService.update('c1', 'u1', { role: 'ASSISTANT' })).rejects.toThrow(
      LAST_OWNER_ERROR
    );
    expect(updateMock).not.toHaveBeenCalled();
  });

  it('allows a non-role update on the last owner', async () => {
    findFirstMock.mockResolvedValue({ id: 'm1', role: 'OWNER' });

    await membershipService.update('c1', 'u1', { is_grader: true });
    expect(countMock).not.toHaveBeenCalled();
    expect(updateMock).toHaveBeenCalledTimes(1);
  });

  it('returns null when the membership does not exist', async () => {
    findFirstMock.mockResolvedValue(null);

    const result = await membershipService.update('c1', 'u1', { role: 'ASSISTANT' });
    expect(result).toBeNull();
    expect(updateMock).not.toHaveBeenCalled();
  });
});

describe('updateById', () => {
  it('throws when demoting the last owner', async () => {
    findUniqueMock.mockResolvedValue({ id: 'm1', role: 'OWNER', classroom_id: 'c1' });
    countMock.mockResolvedValue(1);

    await expect(membershipService.updateById('m1', { role: 'TEACHER' })).rejects.toThrow(
      LAST_OWNER_ERROR
    );
    expect(updateMock).not.toHaveBeenCalled();
  });

  it('handles the { set } role update form', async () => {
    findUniqueMock.mockResolvedValue({ id: 'm1', role: 'OWNER', classroom_id: 'c1' });
    countMock.mockResolvedValue(1);

    await expect(
      membershipService.updateById('m1', { role: { set: 'ASSISTANT' } })
    ).rejects.toThrow(LAST_OWNER_ERROR);
  });

  it('allows a comment-only update without touching the owner guard', async () => {
    await membershipService.updateById('m1', { comment: 'hello' });
    expect(findUniqueMock).not.toHaveBeenCalled();
    expect(countMock).not.toHaveBeenCalled();
    expect(updateMock).toHaveBeenCalledTimes(1);
  });
});

/**
 * The classroom-bound membership write.
 *
 * Its callers are route actions whose payload starts life as `request.json()`,
 * so the compile-time shape of `updates` guarantees nothing about what arrives
 * at runtime. The allowlist is what actually holds — in particular against a
 * `classroom_id` in the payload, which on an updateMany would match inside the
 * authorized classroom and then re-parent the row out of it.
 */
describe('updateInClassroom', () => {
  it('binds the write to both the membership id and the classroom', async () => {
    const updated = await membershipService.updateInClassroom('m1', 'c1', {
      letter_grade: 'A-',
    });

    expect(updated).toBe(true);
    expect(updateManyMock).toHaveBeenCalledExactlyOnceWith({
      where: { id: 'm1', classroom_id: 'c1' },
      data: { letter_grade: 'A-' },
    });
  });

  it("binds the write to a role too when asked, so another role's row matches nothing", async () => {
    await membershipService.updateInClassroom('m1', 'c1', { comment: 'x' }, { role: 'STUDENT' });

    expect(updateManyMock).toHaveBeenCalledExactlyOnceWith({
      where: { id: 'm1', classroom_id: 'c1', role: 'STUDENT' },
      data: { comment: 'x' },
    });
  });

  it('reports false when no row matched, rather than throwing', async () => {
    // How a membership from another classroom is refused: the id is real, the
    // binding is not, so the update matches nothing.
    updateManyMock.mockResolvedValue({ count: 0 });

    expect(await membershipService.updateInClassroom('m1', 'c1', { comment: 'x' })).toBe(false);
  });

  it.each([
    ['classroom_id', 'would re-parent the row out of the classroom it is bound to'],
    ['role', 'would bypass the last-owner guard that lives in update/updateById'],
    ['id', 'is part of the binding'],
    ['user_id', 'is part of the binding'],
  ])('refuses a payload carrying %s — it %s', async field => {
    await expect(
      membershipService.updateInClassroom('m1', 'c1', {
        comment: 'ok',
        [field]: 'smuggled',
      } as Parameters<typeof membershipService.updateInClassroom>[2])
    ).rejects.toThrow(field);

    // Refused BEFORE the query, so no partial write lands.
    expect(updateManyMock).not.toHaveBeenCalled();
  });

  it('throws on an unknown field instead of silently dropping it', async () => {
    // A silent drop would make a future is_grader write a no-op that still
    // reported success — worse than refusing it.
    await expect(
      membershipService.updateInClassroom('m1', 'c1', {
        is_grader: true,
      } as Parameters<typeof membershipService.updateInClassroom>[2])
    ).rejects.toThrow('is_grader');
  });
});

describe('findUserIdInClassroom', () => {
  it('reads the user of a membership bound to both its id and the classroom', async () => {
    findFirstMock.mockResolvedValue({ user_id: 'u1' });

    expect(await membershipService.findUserIdInClassroom('m1', 'c1')).toBe('u1');
    expect(findFirstMock).toHaveBeenCalledExactlyOnceWith({
      where: { id: 'm1', classroom_id: 'c1' },
      select: { user_id: true },
    });
  });

  it('is null for a membership of another classroom', async () => {
    findFirstMock.mockResolvedValue(null);

    expect(await membershipService.findUserIdInClassroom('m1', 'c1')).toBeNull();
  });
});

/**
 * The drawer-facing lookup. It replaces a global `user.findByLogin` plus an
 * unfiltered membership read, and the two properties that made that pairing
 * wrong — an unbounded classroom scope and an unpinned role — are properties
 * of THIS QUERY, so they are asserted on the query rather than on a fixture.
 */
describe('findStudentByLoginInClassroom', () => {
  it('scopes to the classroom, pins the role, and selects only the drawer fields', async () => {
    findFirstMock.mockResolvedValue(null);

    await membershipService.findStudentByLoginInClassroom('c1', 'ada');

    // A student with this user id first, then the username in the classroom.
    expect(findFirstMock).toHaveBeenCalledTimes(2);
    expect(findFirstMock).toHaveBeenCalledWith({
      where: { classroom_id: 'c1', role: 'STUDENT', user_id: 'ada' },
      select: { id: true },
    });
    expect(findFirstMock).toHaveBeenLastCalledWith({
      where: {
        classroom_id: 'c1',
        role: 'STUDENT',
        user: whereGitUsername('ada', 'GITHUB'),
      },
      select: {
        id: true,
        comment: true,
        letter_grade: true,
        has_accepted_invite: true,
        is_test_student: true,
        user: {
          select: {
            id: true,
            name: true,
            image: true,
            school_id: true,
            lti_created_at: true,
            ...GIT_IDENTITY,
          },
        },
      },
    });
  });

  it('flattens the student identity to the Github login', async () => {
    findFirstMock.mockResolvedValue({
      id: 'm1',
      comment: null,
      letter_grade: null,
      user: {
        id: 'u1',
        name: 'Ada',
        image: null,
        school_id: null,
        lti_created_at: null,
        accounts: [{ provider_id: 'github', account_id: '1', username: 'ada' }],
      },
    });

    const found = await membershipService.findStudentByLoginInClassroom('c1', 'ada');

    expect(found?.user).toEqual({
      id: 'u1',
      name: 'Ada',
      image: null,
      school_id: null,
      login: 'ada',
      launch_only: false,
    });
  });

  it('returns null when no such student is enrolled', async () => {
    findFirstMock.mockResolvedValue(null);

    expect(await membershipService.findStudentByLoginInClassroom('c1', 'nobody')).toBeNull();
  });
});
