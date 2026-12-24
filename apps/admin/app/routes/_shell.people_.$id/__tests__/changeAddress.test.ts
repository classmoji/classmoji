import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Change address (a lost inbox), on a person's page. Platform admins only.
 * Refused, in the admin's words, for a launch-only account, anyone with staff
 * powers anywhere (platform admins included) and an address another account
 * holds; nothing is written then. Otherwise the platform row is written
 * first (the admin and the person by id, nothing typed), and only then is
 * the link sent: a row that cannot be written means no link.
 */

const mocks = vi.hoisted(() => ({
  requirePlatformAdmin: vi.fn(),
  auditCreate: vi.fn(),
  supportChangeRefusal: vi.fn(),
  issueSupportChange: vi.fn(),
  order: [] as string[],
}));

vi.mock('~/utils/db.server', () => ({
  requirePlatformAdmin: (...a: unknown[]) => mocks.requirePlatformAdmin(...a),
  prisma: {
    platformAuditLog: {
      create: (...a: unknown[]) => {
        mocks.order.push('audit');
        return mocks.auditCreate(...a);
      },
    },
  },
}));

vi.mock('@classmoji/services/address-code', async importOriginal => {
  const actual = await importOriginal<typeof import('@classmoji/services/address-code')>();
  return {
    SupportChangeError: actual.SupportChangeError,
    supportChangeRefusal: (...a: unknown[]) => mocks.supportChangeRefusal(...a),
    issueSupportChange: (...a: unknown[]) => {
      mocks.order.push('issue');
      return mocks.issueSupportChange(...a);
    },
  };
});

vi.mock('@classmoji/services/staff-powers', () => ({ userHoldsStaffPowers: vi.fn() }));

const { SupportChangeError } = await import('@classmoji/services/address-code');
const { personAction } = await import('../route.server');
const { CHANGE_ADDRESS_REFUSALS } = await import('~/utils/changeAddress');

const post = (fields: Record<string, string>, id = 'user-1') => {
  const form = new FormData();
  for (const [k, v] of Object.entries(fields)) form.append(k, v);
  const request = new Request(`http://admin.test/people/${id}`, { method: 'POST', body: form });
  return personAction({
    request,
    url: new URL(request.url),
    params: { id },
    context: {},
  } as never) as Promise<Record<string, unknown>>;
};

const change = (newAddress = 'New@Example.edu ') => post({ intent: 'change-address', newAddress });

beforeEach(() => {
  vi.clearAllMocks();
  mocks.order.length = 0;
  mocks.requirePlatformAdmin.mockResolvedValue({ user: { id: 'admin-1' } });
  mocks.auditCreate.mockResolvedValue({ id: 'row-1' });
  mocks.supportChangeRefusal.mockResolvedValue(null);
  mocks.issueSupportChange.mockResolvedValue({
    newAddress: 'new@example.edu',
    expiresAt: new Date('2026-12-14T00:00:00Z'),
  });
});

describe('Change address', () => {
  it('refuses anyone who is not a platform admin, writing and sending nothing', async () => {
    mocks.requirePlatformAdmin.mockRejectedValue(new Response('Forbidden', { status: 403 }));
    await expect(change()).rejects.toMatchObject({ status: 403 });
    expect(mocks.supportChangeRefusal).not.toHaveBeenCalled();
    expect(mocks.auditCreate).not.toHaveBeenCalled();
    expect(mocks.issueSupportChange).not.toHaveBeenCalled();
  });

  it.each([
    ['launch_only'],
    ['staff_powers'],
    ['address_taken'],
    ['invalid_address'],
    ['same_address'],
    ['not_found'],
  ] as const)('answers %s in words and writes and sends nothing', async code => {
    mocks.supportChangeRefusal.mockResolvedValue(code);
    expect(await change()).toEqual({ error: CHANGE_ADDRESS_REFUSALS[code] });
    expect(mocks.auditCreate).not.toHaveBeenCalled();
    expect(mocks.issueSupportChange).not.toHaveBeenCalled();
  });

  it('checks the person from the URL, never one the form names', async () => {
    await post({ intent: 'change-address', newAddress: 'a@b.edu', userId: 'someone-else' });
    expect(mocks.supportChangeRefusal).toHaveBeenCalledWith({
      userId: 'user-1',
      newAddress: 'a@b.edu',
    });
    expect(mocks.issueSupportChange).toHaveBeenCalledWith({
      userId: 'user-1',
      newAddress: 'a@b.edu',
    });
  });

  it('writes the platform row first, ids only, then sends the link', async () => {
    const answer = await change();
    expect(mocks.order).toEqual(['audit', 'issue']);
    expect(mocks.auditCreate).toHaveBeenCalledWith({
      data: {
        actor_id: 'admin-1',
        action: 'address.support_change.issue',
        target_type: 'user',
        target_id: 'user-1',
        classroom_id: null,
        data: {},
      },
    });
    expect(JSON.stringify(mocks.auditCreate.mock.calls)).not.toMatch(/example\.edu/i);
    expect(answer).toMatchObject({ ok: true, sentTo: 'new@example.edu' });
  });

  it('sends no link when the platform row cannot be written', async () => {
    mocks.auditCreate.mockRejectedValue(new Error('database down'));
    await expect(change()).rejects.toThrow('database down');
    expect(mocks.issueSupportChange).not.toHaveBeenCalled();
  });

  it('answers a refusal the send itself finds (the address taken meanwhile)', async () => {
    mocks.issueSupportChange.mockRejectedValue(new SupportChangeError('address_taken'));
    expect(await change()).toEqual({ error: CHANGE_ADDRESS_REFUSALS.address_taken });
  });

  it('answers a failed send without its message', async () => {
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => {});
    mocks.issueSupportChange.mockRejectedValue(new Error('trigger: secret key abc'));
    expect(await change()).toEqual({ error: 'Could not send the link. Try again.' });
    quiet.mockRestore();
  });

  it('ignores an unknown intent', async () => {
    expect(await post({ intent: 'ban' })).toEqual({ error: 'Unknown action.' });
    expect(mocks.auditCreate).not.toHaveBeenCalled();
  });
});
