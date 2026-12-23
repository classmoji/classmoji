/**
 * Unit tests for the Teaching Staff mutations.
 *
 * Two things are being pinned here.
 *
 * THE GATE. The route's loader reads at the teaching-team tier so an assistant
 * can see the team. These writes carry their OWN OWNER gate and must keep it:
 * React Router runs the matched leaf action first, so nothing about sitting
 * under /admin gates them, and the client-side confirmation on a co-owner
 * is decoration — this gate is what actually stands behind it.
 *
 * THE MESSAGES. The route used to collapse every failure into one
 * "Failed to…" string, which hid the only useful part: each StaffServiceError
 * code is a different thing for the instructor to go and fix.
 *
 * THE ACTOR. Each intent hands the staff service the owner as the gate
 * resolved them (with the admin viewing as them, read from this request) and
 * its own tool name; the service writes the row, the route none.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

class FakeStaffServiceError extends Error {
  code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'StaffServiceError';
    this.code = code;
  }
}

const mocks = vi.hoisted(() => ({
  requireClassroomAdmin: vi.fn(),
  requireClassroomTeachingTeam: vi.fn(),
  assertClassroomMutationAllowed: vi.fn(),
  findUsersByRole: vi.fn(),
  inviteStaff: vi.fn(),
  cancelInvites: vi.fn(),
  recordRefusal: vi.fn(),
  updateStaff: vi.fn(),
  removeStaff: vi.fn(),
  waitForRunCompletion: vi.fn(),
  recordStaffRemoval: vi.fn(),
  requestImpersonator: vi.fn(),
  auditRecord: vi.fn(),
  staffRemovalAppliesBlock: vi.fn(),
}));

vi.mock('@classmoji/auth/request-impersonator', () => ({
  requestImpersonator: (...a: unknown[]) => mocks.requestImpersonator(...a),
}));

vi.mock('~/utils/routeAuth.server', () => ({
  requireClassroomAdmin: (...a: unknown[]) => mocks.requireClassroomAdmin(...a),
  requireClassroomTeachingTeam: (...a: unknown[]) => mocks.requireClassroomTeachingTeam(...a),
  assertClassroomMutationAllowed: (...a: unknown[]) => mocks.assertClassroomMutationAllowed(...a),
}));

vi.mock('@classmoji/services', () => ({
  ClassmojiService: {
    classroomMembership: { findUsersByRole: (...a: unknown[]) => mocks.findUsersByRole(...a) },
    staffInvite: {
      inviteStaff: (...a: unknown[]) => mocks.inviteStaff(...a),
      cancelInvites: (...a: unknown[]) => mocks.cancelInvites(...a),
    },
    staff: {
      updateStaff: (...a: unknown[]) => mocks.updateStaff(...a),
      recordStaffRemoval: (...a: unknown[]) => mocks.recordStaffRemoval(...a),
    },
    audit: { record: (...a: unknown[]) => mocks.auditRecord(...a) },
    ltiBlock: {
      staffRemovalAppliesBlock: (...a: unknown[]) => mocks.staffRemovalAppliesBlock(...a),
    },
  },
  ungradedCountsBeforeSettling: () => ({}),
  ungradedOutcomeCounts: () => ({}),
  // Removal goes through the shared entry point (startStaffRemoval);
  // `mocks.removeStaff` stands in for it. The ungraded-slot choices, settled
  // after the run succeeds, are pinned in routes/__tests__/staffRemoveUngraded.test.ts.
  HelperService: {
    startStaffRemoval: (...a: unknown[]) => mocks.removeStaff(...a),
    settleUngradedSlots: vi.fn(),
  },
  StaffServiceError: FakeStaffServiceError,
}));

vi.mock('@classmoji/auth/invite-token', () => ({ signStaffInviteToken: () => 'token' }));
vi.mock('@classmoji/auth/refusal-audit', () => ({
  recordMutationRefusal: vi.fn(),
  recordRefusal: (...a: unknown[]) => mocks.recordRefusal(...a),
}));

vi.mock('~/utils/helpers', () => ({
  waitForRunCompletion: (...a: unknown[]) => mocks.waitForRunCompletion(...a),
}));

vi.mock('~/constants', () => ({
  ActionTypes: { SAVE_USER: 'save-user', REMOVE_USER: 'remove-user' },
}));

const { action } = await import('../action');

/** The owner, as the gate resolved them, under the intent's tool name. */
const actor = (tool: string, impersonatedBy: string | null = null) => ({
  userId: 'owner-1',
  role: 'OWNER',
  tool,
  impersonatedBy,
});

const WRITTEN = { written: 1, missed: 0 };
const INVITED = { status: 'invited', inviteId: 'inv-1', emailSent: true, audit: WRITTEN };
const INVITE = { email: 'ada@x.edu', role: 'ASSISTANT' };

const CLASS_SLUG = 'cs52-26f';
const CLASSROOM = { id: 'class-1', slug: CLASS_SLUG, status: 'ACTIVE' };

/**
 * The fetcher posts JSON and names the branch in the query string
 * (`action: '?/inviteStaff'`), which is how namedAction routes it.
 */
const runRaw = (name: string, body: string, method = 'POST') =>
  action({
    params: { class: CLASS_SLUG },
    request: new Request(`http://localhost/admin/${CLASS_SLUG}/staff?/${name}`, {
      method,
      body,
      headers: { 'Content-Type': 'application/json' },
    }),
  } as unknown as Parameters<typeof action>[0]) as Promise<{
    error?: string;
    success?: string;
    action?: string;
  }>;

const run = (name: string, body: Record<string, unknown>, method = 'POST') =>
  runRaw(name, JSON.stringify(body), method);

beforeEach(() => {
  for (const m of Object.values(mocks)) m.mockReset();
  mocks.requireClassroomAdmin.mockResolvedValue({
    userId: 'owner-1',
    classroom: CLASSROOM,
    membership: { id: 'm-1', role: 'OWNER' },
  });
  mocks.inviteStaff.mockResolvedValue(INVITED);
  mocks.cancelInvites.mockResolvedValue({ cancelled: 1, audit: WRITTEN });
  mocks.removeStaff.mockResolvedValue({
    userId: 'user-1',
    login: 'ada',
    role: 'ASSISTANT',
    runId: 'run-1',
  });
  mocks.recordStaffRemoval.mockResolvedValue({ written: 1, missed: 0 });
  mocks.requestImpersonator.mockResolvedValue(null);
  mocks.staffRemovalAppliesBlock.mockResolvedValue(null);
});

// ─── The gate ───────────────────────────────────────────────────────────────

describe('staff action — authorization', () => {
  it('gates on OWNER itself rather than inheriting from the route', async () => {
    await run('inviteStaff', INVITE);

    expect(mocks.requireClassroomAdmin).toHaveBeenCalledWith(expect.any(Request), CLASS_SLUG, {
      resourceType: 'STAFF',
      action: 'manage_staff',
    });
    // The loader's wider gate must not be what admits a mutation.
    expect(mocks.requireClassroomTeachingTeam).not.toHaveBeenCalled();
  });

  it('refuses a non-owner before touching the service', async () => {
    mocks.requireClassroomAdmin.mockRejectedValue(new Response('Forbidden', { status: 403 }));

    await expect(run('inviteStaff', { ...INVITE, role: 'OWNER' })).rejects.toBeInstanceOf(Response);
    expect(mocks.inviteStaff).not.toHaveBeenCalled();
  });

  it('honours the classroom status guard', async () => {
    await run('inviteStaff', INVITE);

    expect(mocks.assertClassroomMutationAllowed).toHaveBeenCalledWith({
      status: 'ACTIVE',
      role: 'OWNER',
    });
  });
});

// ─── Inviting at a role ─────────────────────────────────────────────────────

describe('staff action — inviteStaff', () => {
  it.each([
    ['ASSISTANT', 'an assistant'],
    ['TEACHER', 'a teacher'],
    ['OWNER', 'a co-owner'],
  ] as const)('invites %s and says so', async (role, noun) => {
    const result = await run('inviteStaff', { email: ' Ada@X.edu ', role, name: ' Ada ' });

    expect(mocks.inviteStaff).toHaveBeenCalledExactlyOnceWith({
      classroomId: 'class-1',
      email: 'ada@x.edu',
      role,
      name: 'Ada',
      signLink: expect.any(Function),
      actor: actor('web:staff.invite'),
    });
    expect(result).toEqual({ action: 'save-user', success: `Invited ada@x.edu as ${noun}` });
  });

  it.each([['STUDENT'], [undefined], [['OWNER']]])('refuses the role %s', async role => {
    const result = await run('inviteStaff', { email: 'ada@x.edu', role });

    expect(mocks.inviteStaff).not.toHaveBeenCalled();
    expect(result.error).toBe('Pick a role for this staff member.');
  });

  it.each([['ada'], [''], [undefined], [{ x: 1 }], ['a@x.edu, b@x.edu']])(
    'refuses %s as an address',
    async email => {
      const result = await run('inviteStaff', { email, role: 'ASSISTANT' });

      expect(mocks.inviteStaff).not.toHaveBeenCalled();
      expect(result.error).toBe('Please enter a valid email address.');
    }
  );

  it('no longer takes a username', async () => {
    await run('inviteStaff', { login: 'ada', role: 'ASSISTANT' });
    expect(mocks.inviteStaff).not.toHaveBeenCalled();
  });

  it('treats an absent, blank or non-string name as none', async () => {
    for (const name of [undefined, '  ', 42]) await run('inviteStaff', { ...INVITE, name });
    expect(mocks.inviteStaff.mock.calls.map(([input]) => input.name)).toEqual([null, null, null]);
  });

  it('says an address that was already invited got the email again', async () => {
    mocks.inviteStaff.mockResolvedValue({ ...INVITED, status: 'resent' });
    expect((await run('inviteStaff', INVITE)).success).toBe(
      'Sent the invitation to ada@x.edu again'
    );
  });

  it('names someone who is on the staff at that role already', async () => {
    mocks.inviteStaff.mockResolvedValue({ status: 'already_member', member: 'Ada Lovelace' });
    expect((await run('inviteStaff', { ...INVITE, role: 'TEACHER' })).error).toBe(
      'Ada Lovelace is already a teacher in this class.'
    );
  });

  it('says the invitation is saved when its email could not be queued', async () => {
    mocks.inviteStaff.mockResolvedValue({ ...INVITED, emailSent: false });
    const result = await run('inviteStaff', INVITE);
    expect(result.success).toBeUndefined();
    expect(result.error).toBe(
      'The invitation is saved, but the email was not sent. Use Resend to try again.'
    );
  });
});

describe('staff action — cancelInvite', () => {
  it('cancels it, scoped to this classroom', async () => {
    const result = await run('cancelInvite', { inviteId: 'inv-1' });

    expect(mocks.cancelInvites).toHaveBeenCalledExactlyOnceWith(
      'class-1',
      { ids: ['inv-1'] },
      actor('web:staff.cancel_invite')
    );
    expect(result.success).toBe('Invitation cancelled');
  });

  it('says so when it is no longer open, and takes no id that is not one', async () => {
    mocks.cancelInvites.mockResolvedValue({ cancelled: 0, audit: { written: 0, missed: 0 } });
    expect((await run('cancelInvite', { inviteId: { not: 'x' } })).error).toBe(
      'That invitation is no longer open. Reload the page.'
    );
    expect(mocks.cancelInvites.mock.calls[0][1]).toEqual({ ids: [] });
  });
});

describe('staff action — viewing as an owner', () => {
  beforeEach(() => {
    mocks.requireClassroomAdmin.mockResolvedValue({
      userId: 'owner-1',
      classroom: CLASSROOM,
      membership: { id: 'm-1', role: 'OWNER' },
      impersonatedBy: 'admin-1',
    });
  });

  it.each([
    ['inviteStaff', INVITE],
    ['cancelInvite', { inviteId: 'inv-1' }],
    ['removeStaff', { login: 'ada', role: 'ASSISTANT', cancelInviteIds: ['inv-1'] }],
  ])('%s is refused and the refusal recorded', async (name, body) => {
    const result = await run(name, body);

    expect(result.error).toBe('Staff invitations are not available while viewing as another user.');
    expect(mocks.recordRefusal).toHaveBeenCalledExactlyOnceWith(
      expect.any(Request),
      { userId: 'owner-1', classroom: CLASSROOM, role: 'OWNER', impersonatedBy: 'admin-1' },
      { tool: 'web:admin.staff', reason: 'impersonating' }
    );
    for (const m of ['inviteStaff', 'cancelInvites', 'removeStaff'] as const) {
      expect(mocks[m]).not.toHaveBeenCalled();
    }
  });
});

// ─── Each failure gets its own sentence ─────────────────────────────────────

describe('staff action — service errors map to their own messages', () => {
  const cases: [string, string][] = [
    ['invalid_email', 'Please enter a valid email address.'],
    ['invite_too_soon', 'That invitation was just sent. Wait a minute before sending it again.'],
    [
      'classroom_closed',
      'This class does not take new staff: it is archived, or it is the Example Course.',
    ],
    [
      'too_many_invites',
      'This class has too many invitations. Cancel some before inviting more people.',
    ],
  ];

  it.each(cases)('inviteStaff maps %s', async (code, message) => {
    mocks.inviteStaff.mockRejectedValue(new FakeStaffServiceError(code, 'raw service text'));
    expect((await run('inviteStaff', INVITE)).error).toBe(message);
  });

  it.each([
    ['staff_not_found', 'That person no longer holds that role in this class — reload the page.'],
    [
      'no_org_configured',
      'This classroom has no linked Github organization, so staff cannot be managed yet.',
    ],
  ])('updateStaff maps %s', async (code, message) => {
    mocks.updateStaff.mockRejectedValue(new FakeStaffServiceError(code, 'raw service text'));
    const result = await run('updateStaff', { login: 'ada', role: 'TEACHER', isGrader: true });
    expect(result.error).toBe(message);
  });

  it('removeStaff explains that the last owner cannot be removed', async () => {
    // The service pre-checks the owner count before triggering the removal
    // task, so this arrives here rather than failing invisibly in the worker.
    mocks.removeStaff.mockRejectedValue(
      new FakeStaffServiceError('last_owner', '[staff] ada is the only owner')
    );

    const result = await run('removeStaff', { login: 'ada', role: 'OWNER' }, 'DELETE');

    expect(result.error).toBe(
      'This is the only owner who has accepted. Another owner has to accept their invite before this one can be removed.'
    );
  });

  it('updateStaff explains that the grader flag does not apply to owners', async () => {
    mocks.updateStaff.mockRejectedValue(
      new FakeStaffServiceError('grader_flag_invalid', '[staff] is_grader applies to...')
    );

    const result = await run('updateStaff', { login: 'ada', role: 'OWNER', isGrader: true }, 'PUT');

    expect(result.error).toBe(
      'The grader flag applies to assistants and teachers only — owners do not join the grading pool.'
    );
  });

  it('keeps the generic message for anything that is not a service error', async () => {
    // A crash or an outage is not a caller mistake, so it must not be dressed
    // up as one.
    mocks.inviteStaff.mockRejectedValue(new TypeError('socket hang up'));

    const result = await run('inviteStaff', INVITE);

    expect(result.error).toBe('Could not send the invitation. Please try again.');
  });
});

// ─── The role travels with the login ────────────────────────────────────────

describe('staff action — role-scoped update and removal', () => {
  it('updates the grader flag on the row role, not a guessed one', async () => {
    await run('updateStaff', { login: 'ada', role: 'TEACHER', isGrader: true }, 'PUT');

    expect(mocks.updateStaff).toHaveBeenCalledWith({
      classroomId: 'class-1',
      login: 'ada',
      role: 'TEACHER',
      isGrader: true,
      actor: actor('web:staff.update'),
    });
  });

  it('removes at the row role, and sends only the login and the role', async () => {
    // The client used to post the whole row; the service resolves the target
    // from the DB, so the row is not an input.
    await run('removeStaff', { login: 'ada', role: 'OWNER' }, 'DELETE');

    expect(mocks.removeStaff).toHaveBeenCalledWith({
      classroomId: 'class-1',
      login: 'ada',
      role: 'OWNER',
      // No ungraded-slot choice was posted: the service keeps them.
      ungradedSubmissions: null,
      // The signed-in owner, never a posted value: a plan-owner hand-off this
      // removal causes is audited as them.
      actor: actor('web:staff.remove'),
    });
    expect(mocks.waitForRunCompletion).toHaveBeenCalledWith('run-1');
  });

  it('cancels the invitations the owner chose, once the removal went through', async () => {
    const body = { login: 'ada', role: 'ASSISTANT', cancelInviteIds: ['inv-1', 'inv-2', 7] };
    await run('removeStaff', body, 'DELETE');
    expect(mocks.cancelInvites).toHaveBeenCalledExactlyOnceWith(
      'class-1',
      { ids: ['inv-1', 'inv-2'] },
      actor('web:staff.cancel_invite')
    );

    mocks.cancelInvites.mockClear();
    mocks.removeStaff.mockRejectedValue(new FakeStaffServiceError('last_owner', 'raw'));
    await run('removeStaff', body, 'DELETE');
    await run('removeStaff', { login: 'ada', role: 'ASSISTANT' }, 'DELETE');
    expect(mocks.cancelInvites).not.toHaveBeenCalled();
  });

  it('says who is gone and what is left when the invitations could not be cancelled', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    mocks.cancelInvites.mockRejectedValue(new Error('db down'));
    const result = await run(
      'removeStaff',
      { login: 'ada', role: 'ASSISTANT', cancelInviteIds: ['inv-1'] },
      'DELETE'
    );
    logged.mockRestore();
    expect(result).toEqual({
      action: 'remove-user',
      error:
        'Staff member removed. Their open invitation was not cancelled, so they could still accept it: cancel it in the list.',
    });
    // The removal's own row is still written.
    expect(mocks.recordStaffRemoval).toHaveBeenCalledTimes(1);
  });

  it('says when the role was the last one holding off their removal as a student', async () => {
    mocks.waitForRunCompletion.mockResolvedValue({ status: 'COMPLETED' });
    const plain = await run('removeStaff', { login: 'ada', role: 'ASSISTANT' }, 'DELETE');
    expect(plain).toMatchObject({ success: 'Staff member removed' });

    mocks.staffRemovalAppliesBlock.mockResolvedValue('applies');
    const noted = await run('removeStaff', { login: 'ada', role: 'ASSISTANT' }, 'DELETE');
    expect(noted).toMatchObject({
      success:
        "Staff member removed. They were removed as a student earlier, so they can't rejoin as " +
        'a student until you let them back in from Students.',
    });
    // Their removal as a student never finished: said as such, not as "removed earlier".
    mocks.staffRemovalAppliesBlock.mockResolvedValue('applies_enrolled');
    const enrolled = await run('removeStaff', { login: 'ada', role: 'ASSISTANT' }, 'DELETE');
    expect(enrolled).toMatchObject({
      success:
        "Staff member removed. They're still on the roster as a student, and their LMS launches " +
        'are now blocked. Remove them as a student, or let them back in, from Students.',
    });
    // A run not known to have completed: the role may not be gone yet, so nothing is "now blocked".
    mocks.waitForRunCompletion.mockResolvedValue(undefined);
    const running = await run('removeStaff', { login: 'ada', role: 'ASSISTANT' }, 'DELETE');
    expect(running).toMatchObject({
      success:
        "Staff member removed. They're still on the roster as a student, and once the role is " +
        'gone, their LMS launches will be blocked. Remove them as a student, or let them back ' +
        'in, from Students.',
    });
    // Read for the removed user and role in this classroom only.
    expect(mocks.staffRemovalAppliesBlock).toHaveBeenCalledWith({
      classroomId: 'class-1',
      userId: 'user-1',
      role: 'ASSISTANT',
    });
  });

  it('refuses a made-up role on removal', async () => {
    const result = await run('removeStaff', { login: 'ada', role: 'STUDENT' }, 'DELETE');

    expect(mocks.removeStaff).not.toHaveBeenCalled();
    expect(result.error).toBe('That is not a teaching-staff role.');
  });
});

// ─── The rest of the body gets the same treatment as the role ───────────────

describe('staff action — the sibling body fields', () => {
  /**
   * `role` was validated and its siblings were not, so a login or a grader flag
   * of the wrong type reached the service and threw — a 500 through the route
   * error boundary rather than the inline callout the role branch produces. The
   * whole body is client input; all of it is checked the same way.
   */

  it('refuses a grader flag that is not a boolean', async () => {
    // It lands in a Prisma boolean column, so anything else fails in the driver.
    const result = await run(
      'updateStaff',
      { login: 'ada', role: 'TEACHER', isGrader: 'yes' },
      'PUT'
    );

    expect(mocks.updateStaff).not.toHaveBeenCalled();
    expect(result.error).toBe('The grader flag has to be yes or no.');
  });

  it('refuses a missing grader flag rather than writing a guess', async () => {
    const result = await run('updateStaff', { login: 'ada', role: 'TEACHER' }, 'PUT');

    expect(mocks.updateStaff).not.toHaveBeenCalled();
    expect(result.error).toBeTruthy();
  });

  it('refuses a bad login on update and on removal too', async () => {
    const updated = await run('updateStaff', { role: 'TEACHER', isGrader: true }, 'PUT');
    const removed = await run('removeStaff', { role: 'TEACHER' }, 'DELETE');

    expect(mocks.updateStaff).not.toHaveBeenCalled();
    expect(mocks.removeStaff).not.toHaveBeenCalled();
    expect(updated.error).toBe('Could not tell which staff member that was — reload the page.');
    expect(removed.error).toBe('Could not tell which staff member that was — reload the page.');
  });
});

describe('staff action — an unreadable body', () => {
  it('answers a callout instead of throwing into the error boundary', async () => {
    const result = await runRaw('inviteStaff', 'not json at all');

    expect(mocks.inviteStaff).not.toHaveBeenCalled();
    expect(result.error).toBe('Could not read that request. Reload the page and try again.');
  });

  it('treats valid JSON that is not an object the same way', async () => {
    // `JSON.parse('5')` succeeds; reading `.role` off it does not throw, it just
    // yields undefined, and the branch would then have blamed the role.
    const result = await runRaw('inviteStaff', '5');

    expect(mocks.inviteStaff).not.toHaveBeenCalled();
    expect(result.error).toBe('Could not read that request. Reload the page and try again.');
  });

  it('names the branch the client is waiting on, so its callout resolves', async () => {
    // notify() opens a persistent progress callout keyed by ActionTypes and the
    // response closes it by the same key. A mismatch leaves it spinning.
    const created = await runRaw('inviteStaff', '{');
    const removed = await runRaw('removeStaff', '{', 'DELETE');

    expect(created.action).toBe('save-user');
    expect(removed.action).toBe('remove-user');
  });

  it('names it from the fetcher request React Router hands the action', async () => {
    // The browser posts to `staff.data?/removeStaff`, and React Router 8 passes
    // that request through as sent (7.x re-encoded the query to
    // `?%2FremoveStaff=`, so this branch answered save-user).
    const removed = (await action({
      params: { class: CLASS_SLUG },
      request: new Request(`http://localhost/admin/${CLASS_SLUG}/staff.data?/removeStaff`, {
        method: 'DELETE',
        body: '{',
        headers: { 'Content-Type': 'application/json' },
      }),
      url: new URL(`http://localhost/admin/${CLASS_SLUG}/staff?%2FremoveStaff=`),
    } as unknown as Parameters<typeof action>[0])) as { action?: string };

    expect(removed.action).toBe('remove-user');
  });
});

// ─── Who the rows are recorded for ──────────────────────────────────────────

describe('staff action — the actor each intent hands the service', () => {
  const INTENTS = [
    {
      name: 'inviteStaff',
      body: INVITE,
      method: 'POST',
      tool: 'web:staff.invite',
      service: () => mocks.inviteStaff,
      answer: { success: 'Invited ada@x.edu as an assistant', action: 'save-user' },
    },
    {
      name: 'updateStaff',
      body: { login: 'ada', role: 'ASSISTANT', isGrader: false },
      method: 'PUT',
      tool: 'web:staff.update',
      service: () => mocks.updateStaff,
      answer: { success: 'Staff member updated', action: 'save-user' },
    },
    {
      name: 'removeStaff',
      body: { login: 'ada', role: 'ASSISTANT' },
      method: 'DELETE',
      tool: 'web:staff.remove',
      service: () => mocks.removeStaff,
      answer: { success: 'Staff member removed', action: 'remove-user' },
    },
  ];

  it.each(INTENTS)(
    '$name: the owner and its tool, no row of its own, the same answer',
    async ({ name, body, method, tool, service, answer }) => {
      const result = await run(name, body, method);
      expect(result).toEqual(answer);
      expect(service().mock.calls[0][0]).toMatchObject({ actor: actor(tool) });
      expect(mocks.auditRecord).not.toHaveBeenCalled();
    }
  );

  it.each(INTENTS)(
    '$name under View as: the actor names the admin',
    async ({ name, body, method, tool, service }) => {
      mocks.requestImpersonator.mockResolvedValue('admin-1');
      await run(name, body, method);
      expect(service().mock.calls[0][0]).toMatchObject({ actor: actor(tool, 'admin-1') });
    }
  );

  it('the removal row is the service’s, for the same actor', async () => {
    await run('removeStaff', { login: 'ada', role: 'ASSISTANT' }, 'DELETE');
    expect(mocks.recordStaffRemoval).toHaveBeenCalledExactlyOnceWith(actor('web:staff.remove'), {
      classroomId: 'class-1',
      userId: 'user-1',
      role: 'ASSISTANT',
      choice: undefined,
      removal: 'in_progress',
      ungraded: null,
    });
  });

  it('a gate refusal (a non-owner, or one viewing as a non-owner) reaches no service', async () => {
    mocks.requireClassroomAdmin.mockRejectedValue(new Response('Forbidden', { status: 403 }));
    for (const intent of INTENTS) {
      await expect(run(intent.name, intent.body, intent.method)).rejects.toBeInstanceOf(Response);
    }
    expect(mocks.inviteStaff).not.toHaveBeenCalled();
    expect(mocks.updateStaff).not.toHaveBeenCalled();
    expect(mocks.removeStaff).not.toHaveBeenCalled();
    expect(mocks.recordStaffRemoval).not.toHaveBeenCalled();
  });
});
