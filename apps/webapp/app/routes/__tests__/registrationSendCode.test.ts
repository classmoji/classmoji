/**
 * Issue #396: the registration action mailed a verification code to whatever
 * string was posted. These pin the fix: the address is normalized once
 * (trimmed, lower-cased) and validated before any code is created or sent, the
 * same normalized value is what verify-code and the register step look up, and
 * every intent requires the signed-in session the page itself requires (an
 * anonymous POST could otherwise mail codes to arbitrary addresses).
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  getAuthSession: vi.fn(),
  isViewingAs: vi.fn(),
  sendCode: vi.fn(),
  isCodeValid: vi.fn(),
  consumeCode: vi.fn(),
  userFindFirst: vi.fn(),
  userFindUnique: vi.fn(),
  userUpdate: vi.fn(),
  subscriptionCount: vi.fn(),
  claimPendingInvites: vi.fn(),
  requestImpersonator: vi.fn(),
}));

vi.mock('@classmoji/auth/server', () => ({
  getAuthSession: (...a: unknown[]) => mocks.getAuthSession(...a),
  isViewingAsAnotherUser: (...a: unknown[]) => mocks.isViewingAs(...a),
}));
vi.mock('@classmoji/database', () => ({
  default: () => ({
    user: {
      findFirst: (...a: unknown[]) => mocks.userFindFirst(...a),
      findUnique: (...a: unknown[]) => mocks.userFindUnique(...a),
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
vi.mock('@classmoji/auth/request-impersonator', () => ({
  requestImpersonator: (...a: unknown[]) => mocks.requestImpersonator(...a),
}));
vi.mock('@classmoji/auth/invite-token', () => ({
  verifyInviteToken: vi.fn(() => null),
  verifyStaffInviteToken: vi.fn(() => null),
  inviteTokenMatchesEmail: vi.fn(() => false),
}));
vi.mock('~/utils/emailVerification.server', () => ({
  sendEmailVerificationCode: (...a: unknown[]) => mocks.sendCode(...a),
  isEmailVerificationCodeValid: (...a: unknown[]) => mocks.isCodeValid(...a),
  consumeEmailVerificationCode: (...a: unknown[]) => mocks.consumeCode(...a),
}));

const { action, loader } = await import('../registration/route');
const { ACCOUNT_DETAILS_IMPERSONATION_MESSAGE } = await import('~/utils/impersonationSession');

const post = (body: Record<string, unknown>) =>
  action({
    request: new Request('http://localhost/registration', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }),
    params: {},
    context: {},
  } as never) as Promise<unknown>;

const INVALID = { error: 'Please enter a valid email address.' };

beforeEach(() => {
  Object.values(mocks).forEach(m => m.mockReset());
  mocks.getAuthSession.mockResolvedValue({ userId: 'me' });
  mocks.isViewingAs.mockResolvedValue(false);
  mocks.isCodeValid.mockResolvedValue(true);
  mocks.consumeCode.mockResolvedValue(true);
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

  it('sends to the trimmed, lower-cased address', async () => {
    expect(await post({ intent: 'send-code', email: '  Student@School.EDU \n' })).toEqual({
      codeSent: true,
    });
    expect(mocks.sendCode).toHaveBeenCalledWith('student@school.edu', 'me');
  });

  it.each(['student+cs52@school.edu', 'jane@mail.dartmouth.edu', 'j.doe@cs.ox.ac.uk'])(
    'accepts %s',
    async email => {
      expect(await post({ intent: 'send-code', email })).toEqual({ codeSent: true });
      expect(mocks.sendCode).toHaveBeenCalledWith(email, 'me');
    }
  );
});

describe('registration action: send-code throttling', () => {
  it('turns a cooldown into the friendly error and keeps the code step open', async () => {
    mocks.sendCode.mockResolvedValue({
      sent: false,
      reason: 'cooldown',
      error: 'Please wait a minute before requesting another code.',
      codePending: true,
    });
    expect(await post({ intent: 'send-code', email: 'student@school.edu' })).toEqual({
      error: 'Please wait a minute before requesting another code.',
      codeSent: true,
    });
  });

  it('turns the per-user cap into an error, without codeSent when no code is live', async () => {
    mocks.sendCode.mockResolvedValue({
      sent: false,
      reason: 'user-cap',
      error: 'Too many verification codes requested. Please try again in an hour.',
      codePending: false,
    });
    expect(await post({ intent: 'send-code', email: 'student@school.edu' })).toEqual({
      error: 'Too many verification codes requested. Please try again in an hour.',
    });
  });
});

describe('registration action: verify-code and register use the same normalized address', () => {
  it('verify-code looks up the normalized address and trimmed code', async () => {
    expect(
      await post({ intent: 'verify-code', email: ' Student@School.edu ', code: ' 123456 ' })
    ).toEqual({ verified: true });
    expect(mocks.isCodeValid).toHaveBeenCalledWith('student@school.edu', '123456');
  });

  it('verify-code refuses an invalid address without a lookup', async () => {
    expect(await post({ intent: 'verify-code', email: 'jdoe', code: '123456' })).toEqual({
      verifyError: 'Invalid or expired code. Try resending.',
    });
    expect(mocks.isCodeValid).not.toHaveBeenCalled();
  });

  it('verify-code never passes an absent code through as undefined', async () => {
    mocks.isCodeValid.mockResolvedValue(false);
    await post({ intent: 'verify-code', email: 'student@school.edu' });
    expect(mocks.isCodeValid).toHaveBeenCalledWith('student@school.edu', '');
  });

  it('register consumes and stores the normalized address', async () => {
    const res = await post({
      intent: 'register',
      email: ' Student@School.edu ',
      code: '123456',
      name: 'Student',
    });
    expect(res).toBeInstanceOf(Response);
    expect(mocks.consumeCode).toHaveBeenCalledWith('student@school.edu', '123456');
    expect(mocks.userUpdate.mock.calls[0][0].data.email).toBe('student@school.edu');
  });

  it('register claims their invites, each membership recorded for them under the invite tool', async () => {
    await post({ intent: 'register', email: 'student@school.edu', code: '123456', name: 'S' });
    // The admin comes from this request's session (none: View as is refused above).
    expect(mocks.requestImpersonator).toHaveBeenCalledExactlyOnceWith(expect.any(Request));
    expect(mocks.claimPendingInvites).toHaveBeenCalledExactlyOnceWith('me', {
      tool: 'web:roster.invite_email',
      impersonatedBy: null,
    });
  });

  it('register refuses an invalid address before consuming anything', async () => {
    expect(await post({ intent: 'register', email: 'jdoe', code: '123456' })).toEqual(INVALID);
    expect(mocks.consumeCode).not.toHaveBeenCalled();
    expect(mocks.userUpdate).not.toHaveBeenCalled();
  });
});

describe('registration action: session', () => {
  it.each(['send-code', 'verify-code', 'register'])(
    'redirects an anonymous %s to / without touching codes',
    async intent => {
      mocks.getAuthSession.mockResolvedValue(null);
      const res = await post({ intent, email: 'student@school.edu', code: '123456' });
      expect(res).toBeInstanceOf(Response);
      expect((res as Response).headers.get('Location')).toBe('/');
      expect(mocks.sendCode).not.toHaveBeenCalled();
      expect(mocks.isCodeValid).not.toHaveBeenCalled();
      expect(mocks.consumeCode).not.toHaveBeenCalled();
    }
  );
});

describe('registration action: while viewing as another user', () => {
  beforeEach(() => {
    mocks.isViewingAs.mockResolvedValue(true);
  });

  it.each([
    { intent: 'send-code', email: 'new@school.edu' },
    { intent: 'verify-code', email: 'new@school.edu', code: '123456' },
    { intent: 'register', email: 'new@school.edu', code: '123456', name: 'Someone' },
  ])('refuses $intent and changes nothing', async body => {
    expect(await post(body)).toEqual({ error: ACCOUNT_DETAILS_IMPERSONATION_MESSAGE });
    expect(mocks.sendCode).not.toHaveBeenCalled();
    expect(mocks.isCodeValid).not.toHaveBeenCalled();
    expect(mocks.consumeCode).not.toHaveBeenCalled();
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
    mocks.isCodeValid.mockResolvedValue(false);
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
