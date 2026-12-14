import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * "Undo all LMS links", on a person's page. Platform admins only: anyone else
 * is refused before anything runs. The pairing service ends the person's
 * Classmoji-accounts pairings in every classroom and writes its platform row
 * in the same transaction (pinned by the service's database test); this pins
 * the route: the admin and the person come from the gate and the URL, a
 * refusal is answered in the admin's words, and nothing else is read from the
 * form.
 */

const mocks = vi.hoisted(() => ({
  requirePlatformAdmin: vi.fn(),
  undoPairingEverywhere: vi.fn(),
}));

vi.mock('~/utils/db.server', () => ({
  requirePlatformAdmin: (...a: unknown[]) => mocks.requirePlatformAdmin(...a),
  prisma: {},
}));

vi.mock('@classmoji/services/lti-pairing', () => {
  class LtiPairingRefusal extends Error {
    constructor(readonly code: string) {
      super(code);
    }
  }
  return {
    LtiPairingRefusal,
    pairingsForAdmin: vi.fn(),
    undoPairingEverywhere: (...a: unknown[]) => mocks.undoPairingEverywhere(...a),
  };
});

vi.mock('@classmoji/services/address-code', () => ({
  SupportChangeError: class extends Error {},
  supportChangeRefusal: vi.fn(),
  issueSupportChange: vi.fn(),
}));
vi.mock('@classmoji/services/staff-powers', () => ({ userHoldsStaffPowers: vi.fn() }));

const { LtiPairingRefusal } = await import('@classmoji/services/lti-pairing');
const { personAction } = await import('../route.server');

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

beforeEach(() => {
  vi.clearAllMocks();
  mocks.requirePlatformAdmin.mockResolvedValue({ user: { id: 'admin-1' } });
  mocks.undoPairingEverywhere.mockResolvedValue({
    classrooms: 2,
    endedSessions: 1,
    linkedAccounts: 1,
  });
});

describe('Undo all LMS links', () => {
  it('refuses anyone who is not a platform admin, undoing nothing', async () => {
    mocks.requirePlatformAdmin.mockRejectedValue(new Response('Forbidden', { status: 403 }));
    await expect(post({ intent: 'undo-lti-links' })).rejects.toMatchObject({ status: 403 });
    expect(mocks.undoPairingEverywhere).not.toHaveBeenCalled();
  });

  it('undoes the person of the URL for the signed-in admin, whatever else the form says', async () => {
    const answer = await post({ intent: 'undo-lti-links', userId: 'someone-else', adminId: 'x' });
    expect(mocks.undoPairingEverywhere).toHaveBeenCalledWith({
      userId: 'user-1',
      adminId: 'admin-1',
    });
    expect(answer).toEqual({ ok: true, undone: 2 });
  });

  it('answers a launch-only account and a person with no links in words', async () => {
    mocks.undoPairingEverywhere.mockRejectedValueOnce(
      new LtiPairingRefusal('launch_only' as never)
    );
    expect((await post({ intent: 'undo-lti-links' })).error).toMatch(/LMS launch made/);
    mocks.undoPairingEverywhere.mockRejectedValueOnce(new LtiPairingRefusal('not_paired' as never));
    expect((await post({ intent: 'undo-lti-links' })).error).toMatch(/no LMS links/);
  });

  it('answers a failure without saying it happened', async () => {
    mocks.undoPairingEverywhere.mockRejectedValueOnce(new Error('database down'));
    expect(await post({ intent: 'undo-lti-links' })).toEqual({
      error: 'Could not undo the LMS links. Try again.',
    });
  });
});
