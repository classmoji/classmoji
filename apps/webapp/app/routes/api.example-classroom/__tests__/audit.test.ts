/**
 * The example sandbox is recorded by the provisioner (CLASSROOM / CREATE in
 * the new sandbox, only when it builds one): the route hands it the caller as
 * the actor, as the sandbox's OWNER, under `web:classroom.create_example`,
 * with the platform admin viewing as them. The answer is the slug, as before;
 * an anonymous call reaches nothing.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  requireAuth: vi.fn(),
  getAuthSession: vi.fn(),
  requestImpersonator: vi.fn(),
  provision: vi.fn(),
}));

vi.mock('@classmoji/auth/server', () => ({
  requireAuth: (...a: unknown[]) => mocks.requireAuth(...a),
  getAuthSession: (...a: unknown[]) => mocks.getAuthSession(...a),
}));
vi.mock('@classmoji/auth/request-impersonator', () => ({
  requestImpersonator: (...a: unknown[]) => mocks.requestImpersonator(...a),
}));
vi.mock('@classmoji/database', async () => ({
  ...(await vi.importActual<typeof import('@classmoji/database/gitIdentity')>(
    '@classmoji/database/gitIdentity'
  )),
  default: () => ({
    user: {
      findUnique: vi.fn(async () => ({
        accounts: [{ provider_id: 'github', account_id: '1', username: 'tim' }],
      })),
    },
  }),
}));
vi.mock('@classmoji/services', () => ({
  provisionExampleClassroom: (...a: unknown[]) => mocks.provision(...a),
}));

const { action } = await import('../route');

const post = () =>
  action({
    request: new Request('http://x/api/example-classroom', { method: 'POST' }),
  } as never) as Promise<Response>;

beforeEach(() => {
  for (const m of Object.values(mocks)) m.mockReset();
  mocks.requireAuth.mockResolvedValue({ userId: 'u1' });
  mocks.requestImpersonator.mockResolvedValue(null);
  mocks.provision.mockResolvedValue({
    id: 'c1',
    slug: 'example-tim',
    audit: { written: 1, missed: 0 },
  });
});

describe('POST /api/example-classroom audit', () => {
  it('hands the provisioner its caller as the OWNER actor, and answers the slug only', async () => {
    const res = await post();
    expect(mocks.provision).toHaveBeenCalledWith(
      expect.objectContaining({
        ownerUserId: 'u1',
        actor: {
          userId: 'u1',
          role: 'OWNER',
          tool: 'web:classroom.create_example',
          impersonatedBy: null,
        },
      })
    );
    await expect(res.json()).resolves.toEqual({ slug: 'example-tim' });
  });

  it('names the platform admin viewing as the caller', async () => {
    mocks.requestImpersonator.mockResolvedValue('admin-1');
    await post();
    expect(mocks.provision.mock.calls[0][0].actor).toMatchObject({
      userId: 'u1',
      impersonatedBy: 'admin-1',
    });
  });

  it('an anonymous call provisions nothing', async () => {
    mocks.requireAuth.mockRejectedValue(new Response('Unauthorized', { status: 401 }));
    mocks.getAuthSession.mockResolvedValue(null);
    const error = await post().catch((e: unknown) => e);
    expect((error as Response).status).toBe(401);
    expect(mocks.provision).not.toHaveBeenCalled();
  });

  it('refuses an LMS launch session with the message, and provisions nothing', async () => {
    mocks.requireAuth.mockRejectedValue(new Response('Unauthorized', { status: 401 }));
    mocks.getAuthSession.mockImplementation(
      async (_r: Request, opts?: { allowConfined?: boolean }) =>
        opts?.allowConfined
          ? { userId: 'learner', confined: { classroomId: 'c-x', classroomSlug: 'x' } }
          : null
    );
    const error = await post().catch((e: unknown) => e);
    expect((error as Response).status).toBe(403);
    await expect((error as Response).text()).resolves.toBe(
      'Open this class from your LMS, or sign in.'
    );
    expect(mocks.provision).not.toHaveBeenCalled();
  });
});
