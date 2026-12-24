/**
 * The settings layout's loader: its own OWNER gate, and whether the LTI tab
 * shows (`ltiOpenTo`: platform admins only while `LTI_ADMINS_ONLY`).
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ requireClassroomAdmin: vi.fn() }));

vi.mock('~/utils/routeAuth.server', () => ({
  requireClassroomAdmin: (...a: unknown[]) => mocks.requireClassroomAdmin(...a),
}));
vi.mock('~/hooks/useGitWeb', () => ({ useGitWeb: () => ({ isGitLab: false, terms: {} }) }));
vi.mock('~/components/ui/FolderTabs', () => ({ FolderTabBar: () => null }));
vi.mock('~/components/ui/display/PageTitle', () => ({ default: () => null }));

const { loader } = await import('../route');

const load = () =>
  loader({
    params: { class: 'x' },
    request: new Request('http://x/admin/x/settings/general'),
  } as never) as Promise<{ lti: boolean }>;

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv('PLATFORM_ADMIN_USER_IDS', 'admin-owner');
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('settings tabs', () => {
  it('runs its own OWNER gate', async () => {
    mocks.requireClassroomAdmin.mockResolvedValue({ userId: 'admin-owner' });
    await load();
    expect(mocks.requireClassroomAdmin).toHaveBeenCalledWith(expect.any(Request), 'x', {
      resourceType: 'SETTINGS',
      action: 'view_settings',
    });
  });

  it('passes on the gate’s refusal', async () => {
    const refusal = new Response('Forbidden', { status: 403 });
    mocks.requireClassroomAdmin.mockRejectedValue(refusal);
    await expect(load()).rejects.toBe(refusal);
  });

  it('shows the LTI tab to a platform admin only', async () => {
    mocks.requireClassroomAdmin.mockResolvedValue({ userId: 'admin-owner' });
    expect(await load()).toEqual({ lti: true });
    mocks.requireClassroomAdmin.mockResolvedValue({ userId: 'plain-owner' });
    expect(await load()).toEqual({ lti: false });
  });
});
