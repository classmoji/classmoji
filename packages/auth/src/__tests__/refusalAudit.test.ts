/**
 * The ACCESS_DENIED rows of refusals made after a classroom gate
 * (refusalAudit.ts): one fixed-shape row (the caller's role, CLASSROOM on the
 * classroom, `{ tool, reason }`, `impersonated_by` under View as), written only
 * when the refusal happens, identical for a repeat, and never in the way of
 * the refusal itself.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  record: vi.fn(),
  nonMember: vi.fn(),
  getAuthSession: vi.fn(),
}));

vi.mock('@classmoji/services/audit', async importOriginal => ({
  ...(await importOriginal<typeof import('@classmoji/services/audit')>()),
  record: (...a: unknown[]) => mocks.record(...a),
  recordNonMemberRefusal: (...a: unknown[]) => mocks.nonMember(...a),
}));
vi.mock('../server.ts', () => ({
  getAuthSession: (...a: unknown[]) => mocks.getAuthSession(...a),
}));

const {
  recordMemberOrNonMemberRefusal,
  recordMutationRefusal,
  recordRefusal,
  recordReturnedRefusal,
  refusalRecorded,
} = await import('../refusalAudit.ts');
const { rememberSessionImpersonator } = await import('../requestImpersonator.ts');

const CLASS_X = { id: 'class-x', status: 'ACTIVE' };
const LOCKED_X = { id: 'class-x', status: 'LOCKED' };
const UNPUBLISHED_Y = { id: 'class-y', status: 'UNPUBLISHED' };

/** A request whose session the gate already read: the user's own, or View as by `admin`. */
function request(admin?: string) {
  const req = new Request('http://localhost/admin/x/settings', { method: 'POST' });
  rememberSessionImpersonator(
    req,
    admin ? { userId: 'u', session: { session: { impersonatedBy: admin } } } : { userId: 'u' }
  );
  return req;
}

const row = (over: Record<string, unknown> = {}) => ({
  user_id: 'teacher-1',
  classroom_id: 'class-x',
  role: 'TEACHER',
  resource_type: 'CLASSROOM',
  resource_id: 'class-x',
  action: 'ACCESS_DENIED',
  data: { tool: 'web:x', reason: 'classroom_locked' },
  ...over,
});

beforeEach(() => {
  mocks.record.mockReset();
  mocks.record.mockResolvedValue({ written: true });
  mocks.getAuthSession.mockReset();
  mocks.nonMember.mockReset();
});

describe('recordMutationRefusal', () => {
  it('a non-owner in a LOCKED classroom: one classroom_locked row', async () => {
    await recordMutationRefusal(
      request(),
      { userId: 'teacher-1', classroom: LOCKED_X, role: 'TEACHER' },
      'web:x'
    );
    expect(mocks.record).toHaveBeenCalledExactlyOnceWith(row());
  });

  it('a non-owner in an UNPUBLISHED classroom: classroom_unpublished, in that classroom', async () => {
    await recordMutationRefusal(
      request(),
      { userId: 'stu-1', classroom: UNPUBLISHED_Y, role: 'STUDENT' },
      'web:x'
    );
    expect(mocks.record).toHaveBeenCalledExactlyOnceWith(
      row({
        user_id: 'stu-1',
        classroom_id: 'class-y',
        resource_id: 'class-y',
        role: 'STUDENT',
        data: { tool: 'web:x', reason: 'classroom_unpublished' },
      })
    );
  });

  it('writes nothing when the gate will let the caller through', async () => {
    await recordMutationRefusal(
      request(),
      { userId: 'o', classroom: LOCKED_X, role: 'OWNER' },
      't'
    );
    await recordMutationRefusal(
      request(),
      { userId: 't', classroom: CLASS_X, role: 'TEACHER' },
      't'
    );
    await recordMutationRefusal(
      request(),
      { userId: 't', classroom: LOCKED_X, role: undefined },
      't'
    );
    expect(mocks.record).not.toHaveBeenCalled();
    expect(mocks.getAuthSession).not.toHaveBeenCalled();
  });

  it('reads the caller from the session when the route does not hold it', async () => {
    mocks.getAuthSession.mockResolvedValue({ userId: 'teacher-1' });
    await recordMutationRefusal(request(), { classroom: LOCKED_X, role: 'TEACHER' }, 'web:x');
    expect(mocks.record).toHaveBeenCalledExactlyOnceWith(row());
  });

  it('under View as, carries the admin (from the session, or as the gate handed it back)', async () => {
    await recordMutationRefusal(
      request('admin-1'),
      { userId: 'teacher-1', classroom: LOCKED_X, role: 'TEACHER' },
      'web:x'
    );
    await recordMutationRefusal(
      request(),
      { userId: 'teacher-1', classroom: LOCKED_X, role: 'TEACHER', impersonatedBy: 'admin-2' },
      'web:x'
    );
    expect(mocks.record.mock.calls.map(c => c[0])).toEqual([
      row({ data: { tool: 'web:x', reason: 'classroom_locked', impersonated_by: 'admin-1' } }),
      row({ data: { tool: 'web:x', reason: 'classroom_locked', impersonated_by: 'admin-2' } }),
    ]);
  });

  it('a repeat is the identical row (the audit service counts it on the first)', async () => {
    const caller = { userId: 'teacher-1', classroom: LOCKED_X, role: 'TEACHER' };
    await recordMutationRefusal(request(), caller, 'web:x');
    await recordMutationRefusal(request(), caller, 'web:x');
    expect(mocks.record.mock.calls[1][0]).toEqual(mocks.record.mock.calls[0][0]);
  });

  it('never throws: a failed write, or a failed session read, leaves the refusal to the gate', async () => {
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => {});
    mocks.record.mockRejectedValue(new Error('database away'));
    await expect(
      recordMutationRefusal(
        request(),
        { userId: 'teacher-1', classroom: LOCKED_X, role: 'TEACHER' },
        'web:x'
      )
    ).resolves.toBeUndefined();
    mocks.getAuthSession.mockRejectedValue(new Error('session store away'));
    await expect(
      recordMutationRefusal(request(), { classroom: LOCKED_X, role: 'TEACHER' }, 'web:x')
    ).resolves.toBeUndefined();
    quiet.mockRestore();
  });
});

describe('refusalRecorded', () => {
  const caller = { userId: 'teacher-1', classroom: CLASS_X, role: 'TEACHER' };

  it('records a thrown 403 Response and throws the same object on', async () => {
    const refused = new Response('This feature requires a Pro subscription', { status: 403 });
    const thrown = await refusalRecorded(request(), caller, { tool: 'web:x', reason: 'plan' }, () =>
      Promise.reject(refused)
    ).catch((e: unknown) => e);
    expect(thrown).toBe(refused);
    expect(mocks.record).toHaveBeenCalledExactlyOnceWith(
      row({ data: { tool: 'web:x', reason: 'plan' } })
    );
  });

  it('passes an answer, or any other failure, on without a row', async () => {
    await expect(
      refusalRecorded(request(), caller, { tool: 'web:x', reason: 'plan' }, () => 'ok')
    ).resolves.toBe('ok');
    const fault = new Error('database away');
    await expect(
      refusalRecorded(request(), caller, { tool: 'web:x', reason: 'plan' }, () => {
        throw fault;
      })
    ).rejects.toBe(fault);
    const notFound = new Response('Not found', { status: 404 });
    await expect(
      refusalRecorded(request(), caller, { tool: 'web:x', reason: 'plan' }, () =>
        Promise.reject(notFound)
      )
    ).rejects.toBe(notFound);
    expect(mocks.record).not.toHaveBeenCalled();
  });
});

describe('recordReturnedRefusal and recordRefusal', () => {
  const caller = { userId: 'owner-1', classroom: CLASS_X, role: 'OWNER' };

  it('records a returned 403 and hands back the same object; a 409 writes nothing', async () => {
    const refused = Response.json({ error: 'limit' }, { status: 403 });
    expect(
      await recordReturnedRefusal(request(), caller, { tool: 'web:y', reason: 'plan' }, refused)
    ).toBe(refused);
    const conflict = Response.json({ error: 'no owner' }, { status: 409 });
    expect(
      await recordReturnedRefusal(request(), caller, { tool: 'web:y', reason: 'plan' }, conflict)
    ).toBe(conflict);
    expect(mocks.record.mock.calls.map(c => c[0])).toEqual([
      row({ user_id: 'owner-1', role: 'OWNER', data: { tool: 'web:y', reason: 'plan' } }),
    ]);
  });

  it('names the record when given one, and writes nothing without a role', async () => {
    await recordRefusal(
      request(),
      { ...caller, role: 'TEACHER' },
      { tool: 'web:z', reason: 'not_owner', resourceType: 'QUIZ_ATTEMPT', resourceId: 'att-1' }
    );
    await recordRefusal(request(), { ...caller, role: null }, { tool: 'web:z', reason: 'role' });
    expect(mocks.record.mock.calls.map(c => c[0])).toEqual([
      row({
        user_id: 'owner-1',
        resource_type: 'QUIZ_ATTEMPT',
        resource_id: 'att-1',
        data: { tool: 'web:z', reason: 'not_owner' },
      }),
    ]);
  });
});

describe('recordMemberOrNonMemberRefusal', () => {
  it("a member's row, or the day's non-member row, or nothing for an anonymous caller", async () => {
    await recordMemberOrNonMemberRefusal(
      request(),
      { userId: 'stu-1', classroom: CLASS_X, role: 'STUDENT' },
      { tool: 'pages.edit', reason: 'role' }
    );
    await recordMemberOrNonMemberRefusal(
      request('admin-1'),
      { userId: 'stranger', classroom: CLASS_X, role: null },
      { tool: 'pages.edit', reason: 'role' }
    );
    await recordMemberOrNonMemberRefusal(
      request(),
      { userId: null, classroom: CLASS_X, role: null },
      { tool: 'pages.view', reason: 'role' }
    );
    expect(mocks.record.mock.calls.map(c => c[0])).toEqual([
      row({ user_id: 'stu-1', role: 'STUDENT', data: { tool: 'pages.edit', reason: 'role' } }),
    ]);
    expect(mocks.nonMember.mock.calls).toEqual([
      [{ userId: 'stranger', classroomId: 'class-x', impersonatedBy: 'admin-1' }],
    ]);
  });

  it('never throws when the non-member write fails', async () => {
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => {});
    mocks.nonMember.mockRejectedValue(new Error('database away'));
    await expect(
      recordMemberOrNonMemberRefusal(
        request(),
        { userId: 'stranger', classroom: CLASS_X, role: null },
        { tool: 'pages.view', reason: 'role' }
      )
    ).resolves.toBeUndefined();
    quiet.mockRestore();
  });
});
