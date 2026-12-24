import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Settings → Connected accounts, "This isn't me" on a linked LMS account:
 *   - the loader lists the session user's own linked identities, and no key;
 *   - the action takes an Account row id, looks it up among the session
 *     user's own (another user's id answers as unknown) and reports that key
 *     everywhere for the session user, tool `web:settings.lti_report`;
 *   - refused while viewing as another user, before anything is read;
 *   - the service's refusal reaches the person in words.
 */

const mocks = vi.hoisted(() => ({
  requireAccountSession: vi.fn(),
  isViewingAs: vi.fn(),
  linkedIdentitiesForUser: vi.fn(),
  linkedKeyOf: vi.fn(),
  reportEverywhere: vi.fn(),
}));

class LtiPairingRefusal extends Error {
  constructor(readonly code: string) {
    super('This account was made by an LMS launch, so its LMS link cannot be undone.');
  }
}

vi.mock('~/utils/confinedSession.server', () => ({
  requireAccountSession: (...a: unknown[]) => mocks.requireAccountSession(...a),
}));
vi.mock('@classmoji/auth/server', () => ({
  isViewingAsAnotherUser: (...a: unknown[]) => mocks.isViewingAs(...a),
}));
vi.mock('@classmoji/auth/client', () => ({ authClient: {} }));
vi.mock('@classmoji/database', () => ({
  default: () => ({
    account: { findMany: async () => [] },
    gitLabInstance: { count: async () => 0 },
  }),
}));
vi.mock('@classmoji/services', () => ({
  ClassmojiService: {
    gitlabInstance: { defaultConfigured: () => false, hostFor: vi.fn() },
    ltiPairing: {
      LtiPairingRefusal,
      linkedIdentitiesForUser: (...a: unknown[]) => mocks.linkedIdentitiesForUser(...a),
      linkedKeyOf: (...a: unknown[]) => mocks.linkedKeyOf(...a),
      reportEverywhere: (...a: unknown[]) => mocks.reportEverywhere(...a),
    },
  },
}));
vi.mock('~/utils/connectGitAccount', () => ({
  connectDefaultGitlab: vi.fn(),
  connectGitlabInstance: vi.fn(),
}));

const { action, loader } = await import('../route.tsx');

type DataResult = { data: { error?: string }; init: { status?: number } | null };

const post = (fields: Record<string, string>) => {
  const body = new FormData();
  for (const [k, v] of Object.entries(fields)) body.set(k, v);
  return action({
    request: new Request('http://localhost/settings/connections', { method: 'POST', body }),
  } as never) as Promise<unknown>;
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.requireAccountSession.mockResolvedValue({ userId: 'user-a' });
  mocks.isViewingAs.mockResolvedValue(false);
  mocks.linkedKeyOf.mockResolvedValue('platform-1|sub-1');
  mocks.reportEverywhere.mockResolvedValue({ classrooms: 2, linkedAccount: true });
  mocks.linkedIdentitiesForUser.mockResolvedValue([
    { id: 'acct-1', platformName: 'Canvas', classrooms: ['Course X'], since: new Date(0) },
  ]);
});

describe('settings connections: linked LMS accounts', () => {
  it("lists the session user's own linked identities", async () => {
    const data = (await loader({
      request: new Request('http://localhost/settings/connections'),
    } as never)) as { lmsIdentities: unknown; viewingAs: boolean };
    expect(mocks.linkedIdentitiesForUser).toHaveBeenCalledWith('user-a');
    expect(data.lmsIdentities).toEqual([
      { id: 'acct-1', platformName: 'Canvas', classrooms: ['Course X'], since: new Date(0) },
    ]);
    expect(JSON.stringify(data)).not.toContain('sub-1');
    expect(data.viewingAs).toBe(false);
  });

  it("reports the session user's own linked account everywhere", async () => {
    const result = await post({ intent: 'report-lti-identity', account_id: 'acct-1' });
    expect(mocks.linkedKeyOf).toHaveBeenCalledWith('user-a', 'acct-1');
    expect(mocks.reportEverywhere).toHaveBeenCalledWith({
      userId: 'user-a',
      userKey: 'platform-1|sub-1',
      tool: 'web:settings.lti_report',
    });
    expect(result).toEqual({ reported: true });
  });

  it("answers another user's Account id as unknown, reporting nothing", async () => {
    mocks.linkedKeyOf.mockResolvedValueOnce(null);
    const result = (await post({
      intent: 'report-lti-identity',
      account_id: 'acct-of-user-b',
    })) as DataResult;
    expect(mocks.linkedKeyOf).toHaveBeenCalledWith('user-a', 'acct-of-user-b');
    expect(result.init?.status).toBe(404);
    expect(mocks.reportEverywhere).not.toHaveBeenCalled();
  });

  it('is refused while viewing as another user, before anything is read', async () => {
    mocks.isViewingAs.mockResolvedValueOnce(true);
    const result = (await post({
      intent: 'report-lti-identity',
      account_id: 'acct-1',
    })) as DataResult;
    expect(result.init?.status).toBe(403);
    expect(mocks.linkedKeyOf).not.toHaveBeenCalled();
    expect(mocks.reportEverywhere).not.toHaveBeenCalled();
  });

  it("answers the service's refusal in words", async () => {
    mocks.reportEverywhere.mockRejectedValueOnce(new LtiPairingRefusal('launch_only'));
    const result = (await post({
      intent: 'report-lti-identity',
      account_id: 'acct-1',
    })) as DataResult;
    expect(result.init?.status).toBe(409);
    expect(result.data.error).toMatch(/made by an LMS launch/);
  });

  it('refuses an intent it does not know', async () => {
    const result = (await post({ intent: 'something-else' })) as DataResult;
    expect(result.init?.status).toBe(400);
    expect(mocks.reportEverywhere).not.toHaveBeenCalled();
  });
});
