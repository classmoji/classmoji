/**
 * acceptPendingInvite: the one accept for a pending membership, shared by the
 * Github activation run and the git-less Accept (picker and invite link).
 * Conditional on the row still being pending (and, with `scope`, on its person
 * and classroom), one row for the change, the plan claim when asked.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  updateManyAndReturn: vi.fn(),
  recordForActor: vi.fn(),
  recordSystem: vi.fn(),
  onOwnerAccepted: vi.fn(),
}));

vi.mock('@classmoji/database', async () => ({
  ...(await vi.importActual<typeof import('@classmoji/database/gitIdentity')>(
    '@classmoji/database/gitIdentity'
  )),
  default: () => ({
    classroomMembership: { updateManyAndReturn: mocks.updateManyAndReturn },
  }),
}));
vi.mock('../audit.service.ts', () => ({
  NO_SERVICE_AUDIT: { written: 0, missed: 0 },
  recordForActor: mocks.recordForActor,
  recordSystem: mocks.recordSystem,
}));
vi.mock('../planOwner.service.ts', () => ({
  onOwnerAccepted: mocks.onOwnerAccepted,
}));

const { acceptPendingInvite } = await import('../classroomMembership.service.ts');

const actor = {
  userId: 'user-1',
  role: 'STUDENT' as const,
  tool: 'select-organization',
};

beforeEach(() => {
  for (const m of Object.values(mocks)) m.mockReset();
});

describe('acceptPendingInvite', () => {
  it("writes only that person's pending row in that classroom, when scoped", async () => {
    mocks.updateManyAndReturn.mockResolvedValue([
      {
        id: 'mem-1',
        classroom_id: 'class-n',
        user_id: 'user-1',
        role: 'STUDENT',
      },
    ]);

    const out = await acceptPendingInvite(
      'mem-1',
      {
        source: 'select-organization',
        actor,
        data: { outcome: 'joined', provider: 'NATIVE' },
      },
      { scope: { userId: 'user-1', classroomId: 'class-n' }, claimPlan: true }
    );

    expect(out).toEqual({ accepted: true });
    expect(mocks.updateManyAndReturn).toHaveBeenCalledWith({
      where: {
        id: 'mem-1',
        user_id: 'user-1',
        classroom_id: 'class-n',
        has_accepted_invite: false,
      },
      data: { has_accepted_invite: true },
      select: { id: true, classroom_id: true, user_id: true, role: true },
    });
    expect(mocks.recordForActor).toHaveBeenCalledExactlyOnceWith(
      { ...actor, role: 'STUDENT' },
      {
        classroomId: 'class-n',
        action: 'UPDATE',
        resourceType: 'CLASSROOM_MEMBERSHIP',
        resourceId: 'user-1',
        data: {
          event: 'invite_accepted',
          membership_id: 'mem-1',
          role: 'STUDENT',
          outcome: 'joined',
          provider: 'NATIVE',
        },
      }
    );
    // Not an owner row: no plan claim.
    expect(mocks.onOwnerAccepted).not.toHaveBeenCalled();
  });

  it('claims the plan for an accepted OWNER row only when asked', async () => {
    const ownerRow = [
      {
        id: 'mem-o',
        classroom_id: 'class-n',
        user_id: 'user-1',
        role: 'OWNER',
      },
    ];
    mocks.updateManyAndReturn.mockResolvedValue(ownerRow);
    await acceptPendingInvite('mem-o', { source: 's', actor }, { claimPlan: true });
    expect(mocks.onOwnerAccepted).toHaveBeenCalledExactlyOnceWith('user-1', {});

    mocks.onOwnerAccepted.mockReset();
    await acceptPendingInvite('mem-o', { source: 's', actor });
    expect(mocks.onOwnerAccepted).not.toHaveBeenCalled();
  });

  it('changes nothing, claims nothing and records nothing for a row no longer pending', async () => {
    mocks.updateManyAndReturn.mockResolvedValue([]);

    expect(await acceptPendingInvite('mem-1', { source: 's', actor }, { claimPlan: true })).toEqual(
      { accepted: false }
    );
    expect(mocks.recordForActor).not.toHaveBeenCalled();
    expect(mocks.recordSystem).not.toHaveBeenCalled();
    expect(mocks.onOwnerAccepted).not.toHaveBeenCalled();
  });
});
