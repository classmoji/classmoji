/**
 * Unit tests for the account email change (issue #343 and the address codes).
 * Pins the contract: only the signed-in user's own row is written, through
 * ClassmojiService.user.update (which claims pending invites), never to an
 * address another account holds, and:
 *
 *   - an account with a verified address changes it only with BOTH a
 *     `change-current` code (sent to the current address, keyed also by the
 *     new one) and a `change-new` code (sent to the new address);
 *   - an account with no verified address sets its first with the new
 *     address's code only;
 *   - both codes are bound to the asking browser (the send sets the cookie);
 *   - a change deletes the user's other pending codes, writes the user's own
 *     `address.change` platform row (ids only) and mails the old address;
 *   - an address another account takes meanwhile is answered as taken: before
 *     the codes are used when the second check sees it, and after the write
 *     refuses it (the unique index);
 *   - nothing of it runs while viewing as the user.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const BINDING = 'b'.repeat(43);

const mocks = vi.hoisted(() => ({
  requireAuth: vi.fn(),
  isViewingAs: vi.fn(),
  isSessionOpen: vi.fn(),
  setPassword: vi.fn(),
  userFindFirst: vi.fn(),
  userFindUnique: vi.fn(),
  userUpdate: vi.fn(),
  sendCode: vi.fn(),
  checkCode: vi.fn(),
  burn: vi.fn(),
  notice: vi.fn(),
  allowEmailChangeStep: vi.fn(),
  platformAudit: vi.fn(),
}));

vi.mock('@classmoji/auth/server', () => ({
  requireAuth: (...a: unknown[]) => mocks.requireAuth(...a),
  // Signed out: no confined launch session either.
  getAuthSession: async () => null,
  isViewingAsAnotherUser: (...a: unknown[]) => mocks.isViewingAs(...a),
  isSessionOpen: (...a: unknown[]) => mocks.isSessionOpen(...a),
  auth: { api: { setPassword: (...a: unknown[]) => mocks.setPassword(...a) } },
}));
vi.mock('@classmoji/database', () => ({
  default: () => ({
    user: {
      findFirst: (...a: unknown[]) => mocks.userFindFirst(...a),
      findUnique: (...a: unknown[]) => mocks.userFindUnique(...a),
    },
  }),
}));
vi.mock('@classmoji/services', () => ({
  ClassmojiService: { user: { update: (...a: unknown[]) => mocks.userUpdate(...a) } },
}));
vi.mock('@classmoji/services/audit', () => ({
  recordPlatformAudit: (...a: unknown[]) => mocks.platformAudit(...a),
}));
vi.mock('@classmoji/services/address-code', () => ({
  sendAddressCode: (...a: unknown[]) => mocks.sendCode(...a),
  checkAddressCode: (...a: unknown[]) => mocks.checkCode(...a),
  burnPendingAddressCodes: (...a: unknown[]) => mocks.burn(...a),
  sendAddressChangedNotice: (...a: unknown[]) => mocks.notice(...a),
  bindingForSend: () => ({ binding: BINDING, setCookie: `classmoji.address_code=${BINDING}` }),
  readBrowserBinding: (request: Request) =>
    request.headers.get('cookie')?.includes(BINDING) ? BINDING : null,
  requestIp: () => null,
  addressCodeCheckMessage: () => 'Too many tries. Try again later.',
}));
// The per-user count itself is tested against a real database
// (_user.settings.general/__tests__/emailChangeLimit.integration.test.ts).
vi.mock('~/utils/emailChangeRate.server', () => ({
  allowEmailChangeStep: (...a: unknown[]) => mocks.allowEmailChangeStep(...a),
  EMAIL_CHANGE_LIMIT_MESSAGE: 'Too many attempts. Try again later.',
}));
vi.mock('~/store', () => ({ default: () => ({ user: null }) }));
vi.mock('@classmoji/auth/request-impersonator', () => ({ requestImpersonator: async () => null }));

const { action } = await import('../_user.settings.general/route');
const { ACCOUNT_DETAILS_IMPERSONATION_MESSAGE } = await import('~/utils/impersonationSession');

const post = (body: Record<string, unknown>) =>
  action({
    request: new Request('http://localhost/settings/general', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: `classmoji.address_code=${BINDING}` },
      body: JSON.stringify(body),
    }),
    params: {},
    context: {},
  } as never) as Promise<unknown>;

/** A `data()` answer's value and headers, or a plain answer as it is. */
const unwrap = (answer: unknown) => {
  const a = answer as { type?: string; data?: unknown; init?: { headers?: HeadersInit } };
  return a?.type === 'DataWithResponseInit'
    ? { value: a.data as Record<string, unknown>, headers: new Headers(a.init?.headers) }
    : { value: answer as Record<string, unknown>, headers: new Headers() };
};

/** Answers each check by purpose and the code it is handed. */
const codesAre = (right: { 'change-new'?: string; 'change-current'?: string }) =>
  mocks.checkCode.mockImplementation(
    async (c: { purpose: 'change-new' | 'change-current'; code: unknown }) =>
      right[c.purpose] !== undefined && c.code === right[c.purpose]
        ? { ok: true }
        : { ok: false, reason: 'wrong' }
  );

const CHANGE = {
  intent: 'change-email',
  email: 'new@school.edu',
  code: '22222222',
  current_code: '11111111',
};

beforeEach(() => {
  Object.values(mocks).forEach(m => m.mockReset());
  mocks.requireAuth.mockResolvedValue({ userId: 'me' });
  mocks.isViewingAs.mockResolvedValue(false);
  mocks.isSessionOpen.mockResolvedValue(true);
  mocks.setPassword.mockResolvedValue({ status: true });
  mocks.userFindFirst.mockResolvedValue(null);
  mocks.userFindUnique.mockResolvedValue({ email: 'Old@School.edu', emailVerified: true });
  mocks.sendCode.mockResolvedValue({ sent: true });
  codesAre({ 'change-new': '22222222', 'change-current': '11111111' });
  mocks.burn.mockResolvedValue(0);
  mocks.notice.mockResolvedValue(undefined);
  mocks.allowEmailChangeStep.mockResolvedValue(true);
  mocks.platformAudit.mockResolvedValue({ written: true });
});

describe('settings.general action: change email', () => {
  it('changes nothing once the session has ended, and leaves the code unused', async () => {
    mocks.isSessionOpen.mockResolvedValue(false);
    expect(await post({ intent: 'change-email', email: 'new@school.edu', code: '123456' })).toEqual(
      { error: 'Your session has ended. Sign in again and retry.' }
    );
    expect(mocks.checkCode).not.toHaveBeenCalled();
    expect(mocks.userUpdate).not.toHaveBeenCalled();
  });
});

describe('settings.general action: send-code', () => {
  it('rejects a malformed address before doing anything', async () => {
    expect(await post({ intent: 'send-code', email: 'not-an-email' })).toEqual({
      error: 'Please enter a valid email address.',
    });
    expect(mocks.sendCode).not.toHaveBeenCalled();
  });

  it('refuses an address held by another account, case-insensitively, excluding self', async () => {
    mocks.userFindFirst.mockResolvedValue({ id: 'someone-else' });
    const result = unwrap(await post({ intent: 'send-code', email: 'Taken@School.edu' })).value;
    expect(result.error).toMatch(/already in use/);
    expect(mocks.userFindFirst.mock.calls[0][0].where).toEqual({
      email: { equals: 'taken@school.edu', mode: 'insensitive' },
      NOT: { id: 'me' },
    });
    expect(mocks.sendCode).not.toHaveBeenCalled();
  });

  it('with a verified address: a change-new code to the new one, a change-current code to the current one naming the new', async () => {
    const { value, headers } = unwrap(
      await post({ intent: 'send-code', email: '  New@School.edu ' })
    );
    expect(value).toEqual({ codeSent: true, currentCodeSentTo: 'old@school.edu' });
    expect(headers.get('Set-Cookie')).toBe(`classmoji.address_code=${BINDING}`);
    expect(mocks.sendCode.mock.calls).toEqual([
      [{ purpose: 'change-new', userId: 'me', address: 'new@school.edu', binding: BINDING }],
      [
        {
          purpose: 'change-current',
          userId: 'me',
          address: 'old@school.edu',
          newAddress: 'new@school.edu',
          binding: BINDING,
        },
      ],
    ]);
  });

  it('without a verified address: only the new address gets a code', async () => {
    mocks.userFindUnique.mockResolvedValue({ email: 'typed@school.edu', emailVerified: false });
    const { value } = unwrap(await post({ intent: 'send-code', email: 'new@school.edu' }));
    expect(value).toEqual({ codeSent: true, currentCodeSentTo: null });
    expect(mocks.sendCode).toHaveBeenCalledTimes(1);
    expect(mocks.sendCode.mock.calls[0][0].purpose).toBe('change-new');
  });

  it('refuses the address the account already has', async () => {
    expect(await post({ intent: 'send-code', email: 'old@school.edu' })).toEqual({
      error: 'That is already your address.',
    });
    expect(mocks.sendCode).not.toHaveBeenCalled();
  });

  it('turns a send over its limit into the error, keeping the code step for the address limit', async () => {
    mocks.sendCode.mockResolvedValue({ sent: false, reason: 'address_limit', error: 'Too many.' });
    expect(await post({ intent: 'send-code', email: 'new@school.edu' })).toEqual({
      error: 'Too many.',
      codeSent: true,
    });
    mocks.sendCode.mockResolvedValue({ sent: false, reason: 'user_limit', error: 'Too many.' });
    expect(await post({ intent: 'send-code', email: 'other@school.edu' })).toEqual({
      error: 'Too many.',
    });
  });
});

describe('settings.general action: change-email with a verified address', () => {
  it('takes both codes, bound to this browser, then uses both up and writes via the service', async () => {
    expect(await post(CHANGE)).toEqual({ changed: true });
    const checks = mocks.checkCode.mock.calls.map(([c]) => [c.purpose, c.code, c.mode]);
    expect(checks).toEqual([
      ['change-new', '22222222', 'peek'],
      ['change-current', '11111111', 'peek'],
      ['change-new', '22222222', 'consume'],
      ['change-current', '11111111', 'consume'],
    ]);
    for (const [c] of mocks.checkCode.mock.calls) expect(c.binding).toBe(BINDING);
    expect(mocks.checkCode.mock.calls[1][0]).toMatchObject({
      address: 'old@school.edu',
      newAddress: 'new@school.edu',
    });
    expect(mocks.userUpdate).toHaveBeenCalledExactlyOnceWith(
      'me',
      { email: 'new@school.edu', emailVerified: true },
      { inviteClaim: { tool: 'web:roster.invite_email', impersonatedBy: null } }
    );
    expect(mocks.burn).toHaveBeenCalledExactlyOnceWith('me');
    expect(mocks.notice).toHaveBeenCalledExactlyOnceWith('old@school.edu', 'new@school.edu');
    expect(mocks.platformAudit).toHaveBeenCalledExactlyOnceWith({
      actor_id: 'me',
      action: 'address.change',
      target_type: 'user',
      target_id: 'me',
      classroom_id: null,
      data: { tool: 'web:settings.address_change', first_address: false },
    });
    expect(JSON.stringify(mocks.platformAudit.mock.calls)).not.toContain('school.edu');
  });

  it('is refused without the current address’s code', async () => {
    const result = (await post({ ...CHANGE, current_code: '' })) as { error: string };
    expect(result.error).toMatch(/current address/);
    expect(mocks.userUpdate).not.toHaveBeenCalled();
    expect(mocks.notice).not.toHaveBeenCalled();
    expect(mocks.platformAudit).not.toHaveBeenCalled();
  });

  it('is refused without the new address’s code', async () => {
    const result = (await post({ ...CHANGE, code: '' })) as { error: string };
    expect(result.error).toMatch(/new address/);
    expect(mocks.userUpdate).not.toHaveBeenCalled();
  });

  it('uses neither code up when one of them is wrong', async () => {
    await post({ ...CHANGE, current_code: '99999999' });
    expect(mocks.checkCode.mock.calls.every(([c]) => c.mode === 'peek')).toBe(true);
  });

  it('a change-current code for A does not complete a change to B (keyed by the new address)', async () => {
    mocks.checkCode.mockImplementation(async (c: { purpose: string; newAddress?: string }) =>
      c.purpose === 'change-current' && c.newAddress !== 'a@school.edu'
        ? { ok: false, reason: 'wrong' }
        : { ok: true }
    );
    const result = (await post({ ...CHANGE, email: 'b@school.edu' })) as { error: string };
    expect(result.error).toMatch(/current address/);
    expect(mocks.userUpdate).not.toHaveBeenCalled();
    expect(await post({ ...CHANGE, email: 'a@school.edu' })).toEqual({ changed: true });
  });

  it('refuses an address another account holds before checking any code', async () => {
    mocks.userFindFirst.mockResolvedValue({ id: 'someone-else' });
    expect(await post(CHANGE)).toEqual({
      error: 'This email is already in use by another account.',
    });
    expect(mocks.checkCode).not.toHaveBeenCalled();
  });

  it('an address taken while the codes were checked is refused before either code is used', async () => {
    // Free at the first check, taken by the second.
    mocks.userFindFirst.mockResolvedValueOnce(null).mockResolvedValueOnce({ id: 'someone-else' });
    expect(await post(CHANGE)).toEqual({
      error: 'This email is already in use by another account.',
    });
    expect(mocks.checkCode.mock.calls.every(([c]) => c.mode === 'peek')).toBe(true);
    expect(mocks.userUpdate).not.toHaveBeenCalled();
  });

  it('an address taken between the last check and the write is answered as taken, not a failure', async () => {
    mocks.userUpdate.mockRejectedValueOnce(Object.assign(new Error('unique'), { code: 'P2002' }));
    expect(await post(CHANGE)).toEqual({
      error: 'This email is already in use by another account.',
    });
    expect(mocks.burn).not.toHaveBeenCalled();
    expect(mocks.platformAudit).not.toHaveBeenCalled();
    expect(mocks.notice).not.toHaveBeenCalled();
    // Any other failure still fails the request.
    mocks.userUpdate.mockRejectedValueOnce(new Error('database down'));
    await expect(post(CHANGE)).rejects.toThrow('database down');
  });

  it('a failed notice does not fail the change', async () => {
    mocks.notice.mockRejectedValue(new Error('mailer down'));
    expect(await post(CHANGE)).toEqual({ changed: true });
  });
});

describe('settings.general action: change-email without a verified address', () => {
  beforeEach(() => {
    mocks.userFindUnique.mockResolvedValue({ email: 'typed@school.edu', emailVerified: false });
    codesAre({ 'change-new': '22222222' });
  });

  it('sets the first address with the new address’s code only, and mails no old address', async () => {
    expect(
      await post({ intent: 'change-email', email: 'new@school.edu', code: '22222222' })
    ).toEqual({
      changed: true,
    });
    expect(mocks.checkCode.mock.calls.map(([c]) => c.purpose)).toEqual([
      'change-new',
      'change-new',
    ]);
    expect(mocks.userUpdate).toHaveBeenCalledTimes(1);
    expect(mocks.notice).not.toHaveBeenCalled();
    expect(mocks.platformAudit.mock.calls[0][0]).toMatchObject({
      action: 'address.change',
      data: { tool: 'web:settings.address_change', first_address: true },
    });
  });

  it('is refused with a wrong code', async () => {
    const result = (await post({ intent: 'change-email', email: 'new@school.edu', code: '0' })) as {
      error: string;
    };
    expect(result.error).toMatch(/invalid or expired/);
    expect(mocks.userUpdate).not.toHaveBeenCalled();
  });
});

describe('settings.general action: other intents and the limit', () => {
  it('saves a trimmed School ID on the signed-in user, and clears it when emptied', async () => {
    expect(await post({ intent: 'update-school-id', school_id: '  F004567 ' })).toEqual({
      schoolIdSaved: true,
    });
    expect(mocks.userUpdate).toHaveBeenCalledWith('me', { school_id: 'F004567' });
    expect(await post({ intent: 'update-school-id', school_id: '   ' })).toEqual({
      schoolIdSaved: true,
    });
    expect(mocks.userUpdate).toHaveBeenLastCalledWith('me', { school_id: null });
  });

  it('refuses an over-long School ID without writing', async () => {
    const result = (await post({ intent: 'update-school-id', school_id: 'x'.repeat(65) })) as {
      error: string;
    };
    expect(result.error).toMatch(/64 characters/);
    expect(mocks.userUpdate).not.toHaveBeenCalled();
  });

  it('counts each of the two email change steps for the signed-in user, and nothing else', async () => {
    await post({ intent: 'send-code', email: 'new@school.edu' });
    await post(CHANGE);
    expect(mocks.allowEmailChangeStep.mock.calls).toEqual([['me'], ['me']]);
    await post({ intent: 'send-code', email: 'not-an-email' });
    await post({ intent: 'update-school-id', school_id: 'F004567' });
    await post({ intent: 'nothing', email: 'new@school.edu' });
    expect(mocks.allowEmailChangeStep).toHaveBeenCalledTimes(2);
  });

  it.each([{ intent: 'send-code', email: 'new@school.edu' }, CHANGE])(
    'over the limit, refuses $intent and runs nothing of it',
    async body => {
      mocks.allowEmailChangeStep.mockResolvedValue(false);
      expect(await post(body)).toEqual({
        error: 'Too many attempts. Try again later.',
        limited: true,
      });
      expect(mocks.userFindFirst).not.toHaveBeenCalled();
      expect(mocks.sendCode).not.toHaveBeenCalled();
      expect(mocks.checkCode).not.toHaveBeenCalled();
      expect(mocks.userUpdate).not.toHaveBeenCalled();
    }
  );

  it('requires a session', async () => {
    mocks.requireAuth.mockRejectedValue(new Response(null, { status: 401 }));
    await expect(post({ intent: 'send-code', email: 'new@school.edu' })).rejects.toBeInstanceOf(
      Response
    );
  });

  it('adds a password through better-auth with the request headers', async () => {
    expect(await post({ intent: 'set-password', password: 'long-enough' })).toEqual({
      passwordSet: true,
    });
    expect(mocks.setPassword.mock.calls[0][0].body).toEqual({ newPassword: 'long-enough' });
  });
});

describe('settings.general action: while viewing as another user', () => {
  beforeEach(() => {
    mocks.isViewingAs.mockResolvedValue(true);
  });

  it.each([
    { intent: 'set-password', password: 'long-enough' },
    { intent: 'send-code', email: 'new@school.edu' },
    CHANGE,
    { intent: 'update-school-id', school_id: 'F004567' },
  ])('refuses $intent and changes nothing', async body => {
    expect(await post(body)).toEqual({ error: ACCOUNT_DETAILS_IMPERSONATION_MESSAGE });
    expect(mocks.setPassword).not.toHaveBeenCalled();
    expect(mocks.sendCode).not.toHaveBeenCalled();
    expect(mocks.checkCode).not.toHaveBeenCalled();
    expect(mocks.userUpdate).not.toHaveBeenCalled();
    expect(mocks.userFindFirst).not.toHaveBeenCalled();
    expect(mocks.allowEmailChangeStep).not.toHaveBeenCalled();
    expect(mocks.notice).not.toHaveBeenCalled();
  });

  it('asks with the request headers, after the session check', async () => {
    await post({ intent: 'send-code', email: 'new@school.edu' });
    const [headers] = mocks.isViewingAs.mock.calls[0];
    expect(headers).toBeInstanceOf(Headers);
    expect(mocks.requireAuth).toHaveBeenCalledTimes(1);
  });
});
