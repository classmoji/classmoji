import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  getAuthSession: vi.fn(),
  requireAuth: vi.fn(),
}));

vi.mock('@classmoji/auth/server', () => ({
  getAuthSession: (...a: unknown[]) => mocks.getAuthSession(...a),
  requireAuth: (...a: unknown[]) => mocks.requireAuth(...a),
}));

import { accountSession, requireAccountSession } from '../confinedSession.server';
import { checkAuth } from '../helpers';

const request = () => new Request('http://localhost/settings');
const MESSAGE = 'Open this class from your LMS, or sign in.';

const confined = {
  userId: 'learner',
  confined: { classroomId: 'class-x', classroomSlug: 'x', userId: 'learner' },
};

/** A bare read sees no session for a confined one; an opted-in read sees it. */
const holdConfinedSession = () => {
  mocks.getAuthSession.mockImplementation(async (_r: Request, opts?: { allowConfined?: boolean }) =>
    opts?.allowConfined ? confined : null
  );
  mocks.requireAuth.mockRejectedValue(new Response('Unauthorized', { status: 401 }));
};

const thrown = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (error: unknown) {
    return error;
  }
  throw new Error('did not throw');
};

beforeEach(() => {
  mocks.getAuthSession.mockReset();
  mocks.requireAuth.mockReset();
});

describe('accountSession', () => {
  it('returns a whole session as a bare read does', async () => {
    mocks.getAuthSession.mockResolvedValue({ userId: 'u1' });
    await expect(accountSession(request())).resolves.toEqual({ userId: 'u1' });
  });

  it('returns null when signed out', async () => {
    mocks.getAuthSession.mockResolvedValue(null);
    await expect(accountSession(request())).resolves.toBeNull();
  });

  it('refuses a confined session with the message', async () => {
    holdConfinedSession();
    const error = await thrown(accountSession(request()));
    expect(error).toBeInstanceOf(Response);
    expect((error as Response).status).toBe(403);
    expect(await (error as Response).text()).toBe(MESSAGE);
  });
});

describe('requireAccountSession', () => {
  it('returns a whole session', async () => {
    mocks.requireAuth.mockResolvedValue({ userId: 'u1' });
    await expect(requireAccountSession(request())).resolves.toEqual({ userId: 'u1' });
  });

  it('keeps the 401 when signed out', async () => {
    mocks.requireAuth.mockRejectedValue(new Response('Unauthorized', { status: 401 }));
    mocks.getAuthSession.mockResolvedValue(null);
    const error = await thrown(requireAccountSession(request()));
    expect((error as Response).status).toBe(401);
  });

  it('refuses a confined session with the message', async () => {
    holdConfinedSession();
    const error = await thrown(requireAccountSession(request()));
    expect((error as Response).status).toBe(403);
    expect(await (error as Response).text()).toBe(MESSAGE);
  });
});

describe('checkAuth', () => {
  it('refuses a confined session before the wrapped method runs', async () => {
    holdConfinedSession();
    const method = vi.fn();
    const error = await thrown(
      Promise.resolve(checkAuth(method)({ request: request(), params: {} }))
    );
    expect((error as Response).status).toBe(403);
    expect(await (error as Response).text()).toBe(MESSAGE);
    expect(method).not.toHaveBeenCalled();
  });

  it('still sends a signed-out caller to /', async () => {
    mocks.getAuthSession.mockResolvedValue(null);
    const error = await thrown(
      Promise.resolve(checkAuth(vi.fn())({ request: request(), params: {} }))
    );
    expect((error as Response).status).toBe(302);
    expect((error as Response).headers.get('Location')).toBe('/');
  });
});
