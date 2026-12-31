/**
 * The landing page's loader and a confined launch session (an LMS learner's,
 * held to one classroom):
 *
 *   - a live one goes to its own classroom's student side, never the class
 *     picker, whatever `?redirect=` asks for;
 *   - one that no longer stands (getAuthSession ends it and answers null)
 *     gets the sign-in page;
 *   - a refused session read (better-auth's APIError) is signed out, never a
 *     500;
 *   - a whole session still goes to the picker, as before.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  getSession: vi.fn(),
  getAuthSession: vi.fn(),
  userFindUnique: vi.fn(),
}));

vi.mock('@classmoji/auth/server', () => ({
  auth: { api: { getSession: (...a: unknown[]) => mocks.getSession(...a), signOut: vi.fn() } },
  getAuthSession: (...a: unknown[]) => mocks.getAuthSession(...a),
  confinedMarkerOf: (session: { session?: { id?: unknown; lti_classroom_id?: unknown } } | null) =>
    typeof session?.session?.lti_classroom_id === 'string' && typeof session.session.id === 'string'
      ? { sessionId: session.session.id, classroomId: session.session.lti_classroom_id }
      : null,
}));
vi.mock('@classmoji/auth/client', () => ({ authClient: {} }));
vi.mock('@classmoji/database', () => ({
  default: () => ({ user: { findUnique: (...a: unknown[]) => mocks.userFindUnique(...a) } }),
}));
vi.mock('../gitlabSignIn.server', () => ({ loadGitLabSignIn: async () => ({ enabled: false }) }));
vi.mock('../SignInPage', () => ({ default: () => null }));
vi.mock('../GitLabSignIn', () => ({ default: () => null }));

const { loader } = await import('../route.tsx');

const load = (path = '/') =>
  loader({ request: new Request(`http://localhost${path}`) } as never) as Promise<unknown>;

const CONFINED_SESSION = {
  user: { id: 'learner-1', name: 'Ada' },
  session: { id: 'sess-lti', lti_classroom_id: 'class-x' },
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.userFindUnique.mockResolvedValue({ id: 'user-1' });
});

describe('landing loader, confined launch session', () => {
  it('sends a live confined session to its own classroom', async () => {
    mocks.getSession.mockResolvedValue(CONFINED_SESSION);
    mocks.getAuthSession.mockResolvedValue({
      userId: 'learner-1',
      confined: { classroomId: 'class-x', classroomSlug: 'course-x' },
    });

    const res = (await load('/?redirect=%2Fselect-organization')) as Response;
    expect(res.status).toBe(302);
    expect(res.headers.get('Location')).toBe('/student/course-x');
    expect(mocks.getAuthSession).toHaveBeenCalledWith(expect.any(Request), { allowConfined: true });
  });

  it('shows sign-in for a confined session that no longer stands', async () => {
    mocks.getSession.mockResolvedValue(CONFINED_SESSION);
    mocks.getAuthSession.mockResolvedValue(null);

    const data = await load();
    expect(data).not.toBeInstanceOf(Response);
    expect(data).toMatchObject({ redirectPath: null });
  });

  it('passes on the invite page’s wish for email first, and only that value', async () => {
    mocks.getSession.mockResolvedValue(null);
    expect(await load('/?redirect=%2Fjoin%2Fabc&email_first=1')).toMatchObject({
      redirectPath: '/join/abc',
      emailFirst: true,
    });
    expect(await load('/?email_first=no')).toMatchObject({ emailFirst: false });
    expect(await load()).toMatchObject({ emailFirst: false });
  });

  it('treats a refused session read as signed out', async () => {
    mocks.getSession.mockRejectedValue(Object.assign(new Error('no'), { name: 'APIError' }));

    const data = await load();
    expect(data).not.toBeInstanceOf(Response);
    expect(mocks.getAuthSession).not.toHaveBeenCalled();
  });

  it('still throws a failure that is not a refusal', async () => {
    mocks.getSession.mockRejectedValue(new Error('database down'));
    await expect(load()).rejects.toThrow('database down');
  });

  it('is never framed and keeps the loader headers', async () => {
    const { headers } = await import('../route.tsx');
    const loaderHeaders = new Headers({ 'Set-Cookie': 'classmoji.session_token=; Max-Age=0' });
    const out = new Headers(headers({ loaderHeaders } as never));
    expect(out.get('X-Frame-Options')).toBe('DENY');
    expect(out.get('Content-Security-Policy')).toBe("frame-ancestors 'none'");
    expect(out.get('Set-Cookie')).toContain('classmoji.session_token=');
  });

  it('still sends a whole session to the picker', async () => {
    mocks.getSession.mockResolvedValue({ user: { id: 'user-1' }, session: { id: 's-1' } });

    const res = (await load()) as Response;
    expect(res.headers.get('Location')).toBe('/select-organization');
    expect(mocks.getAuthSession).not.toHaveBeenCalled();
  });
});
