import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The Free plan's one-active-class rule at classroom creation
 * (`classroomCreateGate.ts`), with the lifecycle service it calls stubbed
 * through the functions' `lifecycle` argument.
 */

const { gateClassroomCreate, finishArchiveAndContinue, limitPayload } =
  await import('../classroomCreateGate.ts');

const lifecycle = { allowanceFor: vi.fn(), swapActive: vi.fn() };

const CS10 = { id: 'cs10', name: 'CS 10', slug: 'cs-10' };
const TOOL = 'web:classroom.create_archive_and_continue';

beforeEach(() => {
  lifecycle.allowanceFor.mockReset();
  lifecycle.swapActive.mockReset();
});

describe('gateClassroomCreate', () => {
  it('creates ACTIVE when there is a free slot', async () => {
    lifecycle.allowanceFor.mockResolvedValue({ limit: 1, active: [], canCreate: true });

    await expect(gateClassroomCreate('alice', undefined, lifecycle)).resolves.toEqual({
      ok: true,
      status: 'ACTIVE',
      archiveClassroomId: null,
    });
    expect(lifecycle.allowanceFor).toHaveBeenCalledExactlyOnceWith('alice');
  });

  it('offers the classes holding the slot when there is none', async () => {
    lifecycle.allowanceFor.mockResolvedValue({ limit: 1, active: [CS10], canCreate: false });

    const gate = await gateClassroomCreate('alice', undefined, lifecycle);

    expect(gate).toMatchObject({
      ok: false,
      response: { activeClassLimit: { activeClassrooms: [CS10] } },
    });
  });

  it('creates LOCKED when one of their own active classes was picked to archive', async () => {
    lifecycle.allowanceFor.mockResolvedValue({ limit: 1, active: [CS10], canCreate: false });

    await expect(gateClassroomCreate('alice', 'cs10', lifecycle)).resolves.toEqual({
      ok: true,
      status: 'LOCKED',
      archiveClassroomId: 'cs10',
    });
  });

  it('refuses a class to archive that is not one of theirs', async () => {
    lifecycle.allowanceFor.mockResolvedValue({ limit: 1, active: [CS10], canCreate: false });

    await expect(gateClassroomCreate('alice', 'someone-elses', lifecycle)).resolves.toMatchObject({
      ok: false,
      response: { error: 'That class is not one of your active classes.' },
    });
  });
});

describe('finishArchiveAndContinue', () => {
  it('swaps as the creator', async () => {
    await expect(
      finishArchiveAndContinue({
        newClassroomId: 'new',
        archiveClassroomId: 'cs10',
        userId: 'alice',
        tool: TOOL,
        lifecycle,
      })
    ).resolves.toBeNull();
    expect(lifecycle.swapActive).toHaveBeenCalledWith({
      activateClassroomId: 'new',
      archiveClassroomId: 'cs10',
      actorUserId: 'alice',
      tool: 'web:classroom.create_archive_and_continue',
    });
  });

  it('says what happened when the swap fails, without throwing', async () => {
    lifecycle.swapActive.mockRejectedValue(new Error('race'));
    vi.spyOn(console, 'error').mockImplementation(() => {});

    await expect(
      finishArchiveAndContinue({
        newClassroomId: 'new',
        archiveClassroomId: 'cs10',
        userId: 'alice',
        tool: TOOL,
        lifecycle,
      })
    ).resolves.toContain('still locked');
  });
});

describe('limitPayload', () => {
  it('carries the message and the classes holding the slot', () => {
    expect(limitPayload('limit', [CS10])).toStrictEqual({
      error: 'limit',
      activeClassLimit: { activeClassrooms: [CS10] },
    });
  });
});
