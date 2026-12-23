/**
 * The registration action (issue #396 and the address codes): the address is
 * normalized once (trimmed, lower-cased) and validated before any code is
 * made or sent; the same normalized value is what verify-code and register
 * check; codes are `sign-up` address codes bound to the asking browser (the
 * send sets the binding cookie, the checks read it), verify-code only peeks
 * and register consumes; every intent requires the signed-in session the page
 * requires; and every intent refuses an account that already has a verified
 * address, with a code or an invite token for a new one.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  getAuthSession: vi.fn(),
  isViewingAs: vi.fn(),
  sendCode: vi.fn(),
  checkCode: vi.fn(),
  userFindUnique: vi.fn(),
  userFindFirst: vi.fn(),
  userUpdate: vi.fn(),
  subscriptionCount: vi.fn(),
  claimPendingInvites: vi.fn(),
  requestImpersonator: vi.fn(),
  verifyInviteToken: vi.fn(),
  inviteTokenMatchesEmail: vi.fn(),
}));

const BINDING = 'b'.repeat(43);

vi.mock('@classmoji/auth/server', () => ({
  getAuthSession: (...a: unknown[]) => mocks.getAuthSession(...a),
  isViewingAsAnotherUser: (...a: unknown[]) => mocks.isViewingAs(...a),
}));
vi.mock('@classmoji/database', () => ({
  default: () => ({
    user: {
      findUnique: (...a: unknown[]) => mocks.userFindUnique(...a),
      findFirst: (...a: unknown[]) => mocks.userFindFirst(...a),
      update: (...a: unknown[]) => mocks.userUpdate(...a),
    },
    subscription: { count: (...a: unknown[]) => mocks.subscriptionCount(...a) },
  }),
  GIT_IDENTITY: {},
  whereGitUsername: vi.fn(),
}));
vi.mock('@classmoji/utils', () => ({
  generateId: vi.fn(() => 1),
  gitUsername: vi.fn(() => null),
}));
vi.mock('@classmoji/services', () => ({
  ClassmojiService: {
    classroomInvite: {
      claimPendingInvites: (...a: unknown[]) => mocks.claimPendingInvites(...a),
    },
  },
}));
vi.mock('@classmoji/services/address-code', () => ({
  sendAddressCode: (...a: unknown[]) => mocks.sendCode(...a),
  checkAddressCode: (...a: unknown[]) => mocks.checkCode(...a),
  bindingForSend: () => ({ binding: BINDING, setCookie: `classmoji.address_code=${BINDING}` }),
  readBrowserBinding: (request: Request) =>
    request.headers.get('cookie')?.includes(BINDING) ? BINDING : null,
  requestIp: () => '203.0.113.9',
  addressCodeCheckMessage: (check: { reason: string }) =>
    check.reason === 'too_many_tries'
      ? 'Too many tries. Try again later.'
      : 'Invalid or expired code. Try resending.',
}));
vi.mock('@classmoji/auth/request-impersonator', () => ({
  requestImpersonator: (...a: unknown[]) => mocks.requestImpersonator(...a),
}));
vi.mock('@classmoji/auth/invite-token', () => ({
  verifyInviteToken: (...a: unknown[]) => mocks.verifyInviteToken(...a),
  inviteTokenMatchesEmail: (...a: unknown[]) => mocks.inviteTokenMatchesEmail(...a),
  verifyStaffInviteToken: vi.fn(() => null),
}));

const { action, loader, ALREADY_VERIFIED_MESSAGE } = await import('../registration/route');
const { ACCOUNT_DETAILS_IMPERSONATION_MESSAGE } = await import('~/utils/impersonationSession');

const post = (body: Record<string, unknown>, cookie = `classmoji.address_code=${BINDING}`) =>
  action({
    request: new Request('http://localhost/registration', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify(body),
    }),
    params: {},
    context: {},
  } as never) as Promise<unknown>;

/** A `data()` answer's value and headers, or a plain answer as it is. */
const unwrap = (answer: unknown) => {
  const a = answer as { type?: string; data?: unknown; init?: { headers?: HeadersInit } };
  return a?.type === 'DataWithResponseInit'
    ? { value: a.data, headers: new Headers(a.init?.headers) }
    : { value: answer, headers: new Headers() };
};

const INVALID = { error: 'Please enter a valid email address.' };

beforeEach(() => {
  Object.values(mocks).forEach(m => m.mockReset());
  mocks.getAuthSession.mockResolvedValue({ userId: 'me' });
  mocks.isViewingAs.mockResolvedValue(false);
  mocks.checkCode.mockResolvedValue({ ok: true });
  mocks.userFindUnique.mockResolvedValue({ email: 'github@personal.test', emailVerified: false });
  mocks.userFindFirst.mockResolvedValue(null);
  mocks.userUpdate.mockResolvedValue({ id: 'me' });
  mocks.subscriptionCount.mockResolvedValue(1);
  mocks.sendCode.mockResolvedValue({ sent: true });
  mocks.claimPendingInvites.mockResolvedValue({
    claimed: 0,
    classroomIds: [],
    audit: { written: 0, missed: 0 },
  });
  mocks.requestImpersonator.mockResolvedValue(null);
  mocks.verifyInviteToken.mockReturnValue(null);
  mocks.inviteTokenMatchesEmail.mockReturnValue(false);
});

describe('registration action: send-code', () => {
  it.each([
    ['a number (the issue example)', '1234567'],
    ['a bare username', 'jdoe'],
    ['an empty string', ''],
    ['whitespace only', '   '],
    ['a comma-separated list', 'a@school.edu,b@school.edu'],
    ['a display name', 'Jane <jane@school.edu>'],
    ['consecutive dots', 'jane..doe@school.edu'],
    ['a hyphen-edged domain label', 'jane@-school.edu'],
  ])('rejects %s before mailing anything', async (_label, email) => {
    expect(await post({ intent: 'send-code', email })).toEqual(INVALID);
    expect(mocks.sendCode).not.toHaveBeenCalled();
  });

  it('rejects a missing or non-string email the same way', async () => {
    expect(await post({ intent: 'send-code' })).toEqual(INVALID);
    expect(await post({ intent: 'send-code', email: 1234567 })).toEqual(INVALID);
    expect(mocks.sendCode).not.toHaveBeenCalled();
  });

  it('sends a sign-up code to the trimmed, lower-cased address, bound to this browser', async () => {
    const { value, headers } = unwrap(
      await post({ intent: 'send-code', email: '  Student@School.EDU \n' })
    );
    expect(value).toEqual({ codeSent: true });
    expect(headers.get('Set-Cookie')).toBe(`classmoji.address_code=${BINDING}`);
    expect(mocks.sendCode).toHaveBeenCalledWith({
      purpose: 'sign-up',
      userId: 'me',
      address: 'student@school.edu',
      binding: BINDING,
    });
  });

  it.each(['student+cs52@school.edu', 'jane@mail.dartmouth.edu', 'j.doe@cs.ox.ac.uk'])(
    'accepts %s',
    async email => {
      expect(unwrap(await post({ intent: 'send-code', email })).value).toEqual({ codeSent: true });
      expect(mocks.sendCode.mock.calls[0][0].address).toBe(email);
    }
  );

  it('over the per-address limit: says why and keeps the code step open', async () => {
    mocks.sendCode.mockResolvedValue({ sent: false, reason: 'address_limit', error: 'Too many.' });
    expect(await post({ intent: 'send-code', email: 'student@school.edu' })).toEqual({
      error: 'Too many.',
      codeSent: true,
    });
  });

  it('over the per-user limit: says why, without codeSent', async () => {
    mocks.sendCode.mockResolvedValue({ sent: false, reason: 'user_limit', error: 'Too many.' });
    expect(await post({ intent: 'send-code', email: 'student@school.edu' })).toEqual({
      error: 'Too many.',
    });
  });
});

describe('registration action: verify-code peeks, register consumes', () => {
  it('verify-code checks the normalized address and code with the browser binding, as a peek', async () => {
    expect(
      await post({ intent: 'verify-code', email: ' Student@School.edu ', code: ' 12345678 ' })
    ).toEqual({ verified: true });
    expect(mocks.checkCode).toHaveBeenCalledExactlyOnceWith({
      purpose: 'sign-up',
      userId: 'me',
      address: 'student@school.edu',
      binding: BINDING,
      code: '12345678',
      ip: '203.0.113.9',
      mode: 'peek',
    });
  });

  it('verify-code from another browser checks with no binding (and fails there)', async () => {
    mocks.checkCode.mockResolvedValue({ ok: false, reason: 'wrong' });
    expect(
      await post({ intent: 'verify-code', email: 'student@school.edu', code: '12345678' }, '')
    ).toEqual({ verifyError: 'Invalid or expired code. Try resending.' });
    expect(mocks.checkCode.mock.calls[0][0].binding).toBeNull();
  });

  it('verify-code refuses an invalid address without a check', async () => {
    expect(await post({ intent: 'verify-code', email: 'jdoe', code: '12345678' })).toEqual({
      verifyError: 'Invalid or expired code. Try resending.',
    });
    expect(mocks.checkCode).not.toHaveBeenCalled();
  });

  it('verify-code never passes an absent code through as undefined', async () => {
    mocks.checkCode.mockResolvedValue({ ok: false, reason: 'wrong' });
    await post({ intent: 'verify-code', email: 'student@school.edu' });
    expect(mocks.checkCode.mock.calls[0][0].code).toBe('');
  });

  it('verify-code says when the tries ran out', async () => {
    mocks.checkCode.mockResolvedValue({ ok: false, reason: 'too_many_tries' });
    expect(
      await post({ intent: 'verify-code', email: 'student@school.edu', code: '12345678' })
    ).toEqual({ verifyError: 'Too many tries. Try again later.' });
  });

  it('register consumes the code and stores the normalized address', async () => {
    const res = await post({
      intent: 'register',
      email: ' Student@School.edu ',
      code: '12345678',
      name: 'Student',
    });
    expect(res).toBeInstanceOf(Response);
    expect(mocks.checkCode).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        purpose: 'sign-up',
        address: 'student@school.edu',
        code: '12345678',
        binding: BINDING,
        mode: 'consume',
      })
    );
    expect(mocks.userUpdate.mock.calls[0][0].data).toMatchObject({
      email: 'student@school.edu',
      emailVerified: true,
    });
  });

  it('register refuses a wrong code and writes nothing', async () => {
    mocks.checkCode.mockResolvedValue({ ok: false, reason: 'wrong' });
    expect(
      await post({ intent: 'register', email: 'student@school.edu', code: '1', name: 'S' })
    ).toEqual({
      error: 'Verification code is invalid or expired. Please verify your email again.',
    });
    expect(mocks.userUpdate).not.toHaveBeenCalled();
  });

  it('register with an invite token for exactly this address needs no code', async () => {
    mocks.verifyInviteToken.mockReturnValue({ email: 'student@school.edu' });
    mocks.inviteTokenMatchesEmail.mockReturnValue(true);
    const res = await post({
      intent: 'register',
      email: 'student@school.edu',
      invite_token: 'signed',
      name: 'S',
    });
    expect(res).toBeInstanceOf(Response);
    expect(mocks.checkCode).not.toHaveBeenCalled();
    expect(mocks.userUpdate).toHaveBeenCalledTimes(1);
  });

  it('register claims their invites, each membership recorded for them under the invite tool', async () => {
    await post({ intent: 'register', email: 'student@school.edu', code: '12345678', name: 'S' });
    // The admin comes from this request's session (none: View as is refused above).
    expect(mocks.requestImpersonator).toHaveBeenCalledExactlyOnceWith(expect.any(Request));
    expect(mocks.claimPendingInvites).toHaveBeenCalledExactlyOnceWith('me', {
      tool: 'web:roster.invite_email',
      impersonatedBy: null,
    });
  });

  it('register refuses an invalid address before checking anything', async () => {
    expect(await post({ intent: 'register', email: 'jdoe', code: '12345678' })).toEqual(INVALID);
    expect(mocks.checkCode).not.toHaveBeenCalled();
    expect(mocks.userUpdate).not.toHaveBeenCalled();
  });
});

describe('registration action: an account that already has a verified address', () => {
  beforeEach(() => {
    mocks.userFindUnique.mockResolvedValue({ email: 'me@school.edu', emailVerified: true });
    mocks.verifyInviteToken.mockReturnValue({ email: 'new@school.edu' });
    mocks.inviteTokenMatchesEmail.mockReturnValue(true);
  });

  it.each([
    { intent: 'send-code', email: 'new@school.edu' },
    { intent: 'verify-code', email: 'new@school.edu', code: '12345678' },
    { intent: 'register', email: 'new@school.edu', code: '12345678', name: 'Someone' },
    { intent: 'register', email: 'new@school.edu', invite_token: 'signed', name: 'Someone' },
  ])('refuses $intent and changes nothing', async body => {
    expect(await post(body)).toEqual({ error: ALREADY_VERIFIED_MESSAGE });
    expect(mocks.sendCode).not.toHaveBeenCalled();
    expect(mocks.checkCode).not.toHaveBeenCalled();
    expect(mocks.userUpdate).not.toHaveBeenCalled();
    expect(mocks.claimPendingInvites).not.toHaveBeenCalled();
  });

  it('reads the account by the session user', async () => {
    await post({ intent: 'send-code', email: 'new@school.edu' });
    expect(mocks.userFindUnique.mock.calls[0][0].where).toEqual({ id: 'me' });
  });
});

describe('registration action: session', () => {
  it.each(['send-code', 'verify-code', 'register'])(
    'redirects an anonymous %s to / without touching codes',
    async intent => {
      mocks.getAuthSession.mockResolvedValue(null);
      const res = await post({ intent, email: 'student@school.edu', code: '12345678' });
      expect(res).toBeInstanceOf(Response);
      expect((res as Response).headers.get('Location')).toBe('/');
      expect(mocks.sendCode).not.toHaveBeenCalled();
      expect(mocks.checkCode).not.toHaveBeenCalled();
    }
  );

  it('reads the session as signed out for a confined launch session (no allowConfined)', async () => {
    await post({ intent: 'send-code', email: 'student@school.edu' });
    // Only a whole session reaches the intents: a confined one reads as none.
    expect(mocks.getAuthSession.mock.calls[0]).toHaveLength(1);
  });
});

describe('registration action: an account an LMS launch made', () => {
  beforeEach(() => {
    mocks.userFindUnique.mockResolvedValue({
      email: null,
      emailVerified: false,
      lti_created_at: new Date('2026-12-01T00:00:00Z'),
    });
    mocks.verifyInviteToken.mockReturnValue({ email: 'new@school.edu' });
    mocks.inviteTokenMatchesEmail.mockReturnValue(true);
  });

  it.each([
    { intent: 'send-code', email: 'new@school.edu' },
    { intent: 'verify-code', email: 'new@school.edu', code: '12345678' },
    { intent: 'register', email: 'new@school.edu', code: '12345678', name: 'Someone' },
    { intent: 'register', email: 'new@school.edu', invite_token: 'signed', name: 'Someone' },
  ])('refuses $intent before any code, write or invite claim', async body => {
    expect(await post(body)).toEqual({
      error:
        'This account opens only from an LMS course. It cannot be invited, made staff or given an address.',
    });
    expect(mocks.sendCode).not.toHaveBeenCalled();
    expect(mocks.checkCode).not.toHaveBeenCalled();
    expect(mocks.userUpdate).not.toHaveBeenCalled();
    expect(mocks.claimPendingInvites).not.toHaveBeenCalled();
  });

  it('lets an account with no launch mark register as before', async () => {
    mocks.userFindUnique.mockResolvedValue({
      email: null,
      emailVerified: false,
      lti_created_at: null,
    });
    const res = await post({
      intent: 'register',
      email: 'new@school.edu',
      invite_token: 'signed',
      name: 'Someone',
    });
    expect(res).toBeInstanceOf(Response);
    expect(mocks.userUpdate).toHaveBeenCalled();
    expect(mocks.claimPendingInvites).toHaveBeenCalledWith('me', expect.anything());
  });
});

describe('registration action: while viewing as another user', () => {
  beforeEach(() => {
    mocks.isViewingAs.mockResolvedValue(true);
  });

  it.each([
    { intent: 'send-code', email: 'new@school.edu' },
    { intent: 'verify-code', email: 'new@school.edu', code: '12345678' },
    { intent: 'register', email: 'new@school.edu', code: '12345678', name: 'Someone' },
  ])('refuses $intent and changes nothing', async body => {
    expect(await post(body)).toEqual({ error: ACCOUNT_DETAILS_IMPERSONATION_MESSAGE });
    expect(mocks.sendCode).not.toHaveBeenCalled();
    expect(mocks.checkCode).not.toHaveBeenCalled();
    expect(mocks.userUpdate).not.toHaveBeenCalled();
    expect(mocks.subscriptionCount).not.toHaveBeenCalled();
  });
});

describe('an address another account already has', () => {
  beforeEach(() => mocks.userFindFirst.mockResolvedValue({ id: 'someone-else' }));

  it('is said as soon as the code is right, before the rest of the form', async () => {
    expect(
      await post({ intent: 'verify-code', email: 'student@school.edu', code: '123456' })
    ).toEqual({ emailInUse: true });
  });

  it('is not said for a wrong code', async () => {
    mocks.checkCode.mockResolvedValue({ ok: false, reason: 'wrong' });
    expect(
      await post({ intent: 'verify-code', email: 'student@school.edu', code: '000000' })
    ).toEqual({ verifyError: 'Invalid or expired code. Try resending.' });
    expect(mocks.userFindFirst).not.toHaveBeenCalled();
  });

  it('is said again when the form is sent, with nothing saved', async () => {
    expect(
      await post({ intent: 'register', email: 'student@school.edu', code: '123456', name: 'S' })
    ).toEqual({ emailInUse: true });
    expect(mocks.userUpdate).not.toHaveBeenCalled();
  });
});

describe('an account with a confirmed address and no name', () => {
  const account = { id: 'me', email: 'me@school.edu', emailVerified: true, name: null };
  const load = () => {
    const url = 'http://localhost/registration?next=%2Ffeedback';
    return loader({ request: new Request(url), params: {}, context: {} } as never);
  };
  const location = (res: unknown) => (res instanceof Response ? res.headers.get('Location') : null);

  it('is asked for the name only', async () => {
    mocks.userFindUnique.mockResolvedValue(account);
    expect(await load()).toMatchObject({ confirmedEmail: 'me@school.edu', name: null });
  });

  it('with a name, goes on', async () => {
    mocks.userFindUnique.mockResolvedValue({ ...account, name: 'Me' });
    expect(location(await load())).toBe('/feedback');
  });

  it('saves the name on the signed-in account, trimmed, and goes on', async () => {
    mocks.userFindUnique.mockResolvedValue(account);
    const res = await post({ intent: 'set-name', name: '  Ada Lovelace ', next: '/feedback' });
    expect(location(res)).toBe('/feedback');
    expect(mocks.userUpdate).toHaveBeenCalledExactlyOnceWith({
      where: { id: 'me' },
      data: { name: 'Ada Lovelace' },
    });
  });

  it.each([['   '], [undefined], [42], ['x'.repeat(201)]])('refuses %j', async name => {
    mocks.userFindUnique.mockResolvedValue(account);
    expect(await post({ intent: 'set-name', name })).toEqual({ error: 'Enter your full name.' });
    expect(mocks.userUpdate).not.toHaveBeenCalled();
  });

  it('does not take a name for an address that is not confirmed', async () => {
    mocks.userFindUnique.mockResolvedValue({ ...account, emailVerified: false });
    expect(await post({ intent: 'set-name', name: 'Ada' })).toEqual({
      error: 'Confirm your email first.',
    });
    expect(mocks.userUpdate).not.toHaveBeenCalled();
  });
});
