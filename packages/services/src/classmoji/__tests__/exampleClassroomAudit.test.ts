import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * A sandbox the provisioner builds is recorded once, in that sandbox, for the
 * actor its caller passes (its owner): CLASSROOM / CREATE, after the build has
 * committed. Handing back the caller's existing sandbox records nothing, nor
 * does a call with no actor or a build that fails.
 */

const mocks = vi.hoisted(() => ({
  findFirst: vi.fn(),
  auditCreate: vi.fn(),
  build: vi.fn(),
}));

vi.mock('@classmoji/database', () => ({
  default: () => ({
    gitOrganization: { upsert: vi.fn().mockResolvedValue({ id: 'example-org' }) },
    classroom: { findFirst: (...a: unknown[]) => mocks.findFirst(...a) },
    auditLog: { create: (...a: unknown[]) => mocks.auditCreate(...a) },
  }),
}));

// The sandbox's ~30 writes have their own tests; here the build either lands
// (the new classroom) or throws.
vi.mock('../classroomSlug.ts', () => ({
  createWithUniqueClassroomSlug: async () => ({ result: await mocks.build() }),
}));

const { provisionExampleClassroom } = await import('../exampleClassroom.service.ts');

const ACTOR = {
  userId: 'u1',
  role: 'OWNER' as const,
  tool: 'web:classroom.create_example',
  impersonatedBy: 'admin-1',
};

beforeEach(() => {
  for (const m of Object.values(mocks)) m.mockReset();
  mocks.findFirst.mockResolvedValue(null);
  mocks.auditCreate.mockResolvedValue({ id: 'audit-1' });
  mocks.build.mockResolvedValue({ id: 'sandbox-1', slug: 'example-tim' });
});

const provision = (actor: typeof ACTOR | null = ACTOR) =>
  provisionExampleClassroom({ ownerUserId: 'u1', ownerLogin: 'tim', timezone: null, actor });

describe('provisionExampleClassroom audit', () => {
  it('records a sandbox it builds, in that sandbox, for its owner', async () => {
    await expect(provision()).resolves.toEqual({
      id: 'sandbox-1',
      slug: 'example-tim',
      audit: { written: 1, missed: 0 },
    });
    expect(mocks.auditCreate).toHaveBeenCalledTimes(1);
    expect(mocks.auditCreate.mock.calls[0][0].data).toEqual({
      user_id: 'u1',
      classroom_id: 'sandbox-1',
      role: 'OWNER',
      resource_type: 'CLASSROOM',
      resource_id: 'sandbox-1',
      action: 'CREATE',
      data: {
        is_example: true,
        tool: 'web:classroom.create_example',
        impersonated_by: 'admin-1',
      },
    });
  });

  it('hands back an existing sandbox with no row', async () => {
    mocks.findFirst.mockResolvedValue({ id: 'sandbox-0', slug: 'example-tim' });
    await expect(provision()).resolves.toEqual({
      id: 'sandbox-0',
      slug: 'example-tim',
      audit: { written: 0, missed: 0 },
    });
    expect(mocks.build).not.toHaveBeenCalled();
    expect(mocks.auditCreate).not.toHaveBeenCalled();
  });

  it('writes none without an actor, or when the build fails', async () => {
    await provision(null);
    mocks.build.mockRejectedValue(new Error('build failed'));
    await expect(provision()).rejects.toThrow('build failed');
    expect(mocks.auditCreate).not.toHaveBeenCalled();
  });
});
