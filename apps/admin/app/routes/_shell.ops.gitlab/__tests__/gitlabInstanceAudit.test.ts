import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The Gitlab instance switches (approve, decline, turn on or off, replace
 * credentials) each hand the instance service the platform audit row of the
 * change, which saves the two in ONE transaction (the service's own tests pin
 * that): the row names the admin, the instance and its host, and for
 * credentials the Application ID and that a secret was set, never the secret.
 * A health check, a refused request and a non-admin record nothing.
 */

const mocks = vi.hoisted(() => ({
  requirePlatformAdmin: vi.fn(),
  findUnique: vi.fn(),
  approve: vi.fn(),
  reject: vi.fn(),
  setDisabled: vi.fn(),
  updateCredentials: vi.fn(),
  checkHealth: vi.fn(),
}));

vi.mock('~/utils/db.server', () => ({
  requirePlatformAdmin: (...a: unknown[]) => mocks.requirePlatformAdmin(...a),
  prisma: {
    gitLabInstance: { findUnique: (...a: unknown[]) => mocks.findUnique(...a) },
    platformAuditLog: { create: vi.fn() },
  },
}));
vi.mock('@classmoji/services/gitlab-instance', () => ({
  approve: (...a: unknown[]) => mocks.approve(...a),
  reject: (...a: unknown[]) => mocks.reject(...a),
  setDisabled: (...a: unknown[]) => mocks.setDisabled(...a),
  updateCredentials: (...a: unknown[]) => mocks.updateCredentials(...a),
  checkHealth: (...a: unknown[]) => mocks.checkHealth(...a),
  list: vi.fn(),
  defaultHost: vi.fn(),
}));

const { gitLabInstancesAction } = await import('../route.server');

const post = (fields: Record<string, string>) => {
  const form = new FormData();
  for (const [k, v] of Object.entries(fields)) form.append(k, v);
  return gitLabInstancesAction({
    request: new Request('http://admin.test/ops/gitlab', { method: 'POST', body: form }),
  } as never);
};

/** The platform row the service was handed for the call `fn` saw. */
const rowFor = (fn: ReturnType<typeof vi.fn>) => fn.mock.calls[0].at(-1).audit;

beforeEach(() => {
  for (const m of Object.values(mocks)) m.mockReset();
  mocks.requirePlatformAdmin.mockResolvedValue({ user: { id: 'admin-1' } });
  mocks.findUnique.mockResolvedValue({ host: 'https://gitlab.school.edu' });
  for (const fn of [mocks.approve, mocks.reject, mocks.setDisabled, mocks.updateCredentials]) {
    fn.mockResolvedValue({ id: 'inst-1' });
  }
});

describe('Gitlab instance switches: platform audit rows', () => {
  it('approve: the admin, the instance and its host', async () => {
    await expect(post({ intent: 'approve', instanceId: 'inst-1' })).resolves.toEqual({ ok: true });
    expect(mocks.approve).toHaveBeenCalledWith('inst-1', expect.any(Object));
    expect(rowFor(mocks.approve)).toEqual({
      actor_id: 'admin-1',
      action: 'gitlab_instance.approve',
      target_type: 'gitlab_instance',
      target_id: 'inst-1',
      classroom_id: null,
      data: { host: 'https://gitlab.school.edu' },
    });
  });

  it('decline: named by host, since the instance row goes', async () => {
    await post({ intent: 'reject', instanceId: 'inst-1' });
    expect(rowFor(mocks.reject)).toMatchObject({
      action: 'gitlab_instance.reject',
      target_id: 'inst-1',
      data: { host: 'https://gitlab.school.edu' },
    });
  });

  it('turn off and on: which way', async () => {
    await post({ intent: 'toggle', instanceId: 'inst-1', disabled: 'true' });
    expect(mocks.setDisabled).toHaveBeenCalledWith('inst-1', true, expect.any(Object));
    expect(rowFor(mocks.setDisabled)).toMatchObject({
      action: 'gitlab_instance.toggle',
      data: { host: 'https://gitlab.school.edu', disabled: true },
    });
  });

  it('credentials: the Application ID and that a secret was set, never the secret', async () => {
    await post({
      intent: 'credentials',
      instanceId: 'inst-1',
      clientId: 'app-123',
      clientSecret: 'gloas-very-secret',
    });
    expect(mocks.updateCredentials).toHaveBeenCalledWith(
      'inst-1',
      'app-123',
      'gloas-very-secret',
      expect.any(Object)
    );
    const row = rowFor(mocks.updateCredentials);
    expect(row).toMatchObject({
      action: 'gitlab_instance.credentials',
      data: { host: 'https://gitlab.school.edu', client_id: 'app-123', client_secret_set: true },
    });
    expect(JSON.stringify(row)).not.toContain('gloas-very-secret');
  });

  it('a health check, and credentials missing a part, record nothing', async () => {
    mocks.checkHealth.mockResolvedValue({ reachable: true });
    await post({ intent: 'check', instanceId: 'inst-1' });
    await expect(
      post({ intent: 'credentials', instanceId: 'inst-1', clientId: 'app-123' })
    ).resolves.toEqual({ error: 'Both the Application ID and Secret are needed.' });
    expect(mocks.updateCredentials).not.toHaveBeenCalled();
    expect(mocks.findUnique).not.toHaveBeenCalled();
  });

  it('a change the service refuses answers as before', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    mocks.reject.mockRejectedValue(new Error('approved; turn it off instead'));
    await expect(post({ intent: 'reject', instanceId: 'inst-1' })).resolves.toEqual({
      error: 'Could not update that instance. Try again.',
    });
  });

  it('a non-admin reaches no change', async () => {
    mocks.requirePlatformAdmin.mockRejectedValue(new Response('Forbidden', { status: 403 }));
    await expect(post({ intent: 'approve', instanceId: 'inst-1' })).rejects.toBeInstanceOf(
      Response
    );
    expect(mocks.approve).not.toHaveBeenCalled();
  });
});
