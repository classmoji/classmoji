/**
 * Unit tests for staff_add / staff_update / staff_remove.
 *
 * Security focus: the classroomId handed to every service call comes from the
 * ToolContext, never from args; granting OWNER — full control of the classroom,
 * including deleting it — cannot happen without an explicit confirm; the
 * service's caller-fixable failures map onto the right ToolError kinds (an
 * unknown/foreign staff member is the uniform scopedNotFound, so a probe cannot
 * enumerate another classroom's staff); and no mutation is left un-audited.
 * staff_add and staff_update hand the service their actor (`serviceActor`),
 * which writes the row (pinned in @classmoji/services' peopleAudit
 * integration test); staff_remove's rows go through the real row builders of
 * `@classmoji/services/staff-audit` over this test's audit writer, so the
 * rows below are the ones the tool writes. Every audit row carries the ROLE,
 * which is the point of the record.
 *
 * Staff are invited by email: no answer may say whether the address has an
 * account, and none of the invitation calls is allowed under View as.
 *
 * `@classmoji/services` is mocked (factory idiom) INCLUDING StaffServiceError,
 * so the handlers' `instanceof` mapping runs against the same class the test
 * throws — no real GitHub invites and no Trigger.dev runs.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ToolContext } from '../../mcp/registry.ts';

const mocks = vi.hoisted(() => ({
  inviteStaff: vi.fn(),
  cancelInvites: vi.fn(),
  listInvites: vi.fn(),
  updateStaff: vi.fn(),
  removeStaff: vi.fn(),
  auditCreate: vi.fn(),
  waitForRunOutcome: vi.fn(),
  settleUngradedSlots: vi.fn(),
  previewLeftoverSlots: vi.fn(),
  countStrandedSlots: vi.fn(),
  staffRemovalAppliesBlock: vi.fn(),
}));

vi.mock('@classmoji/services', () => {
  // Same shape as the real service error; the tools branch on `instanceof`, so
  // the class the handler imports must be the class the test constructs.
  class StaffServiceError extends Error {
    code: string;
    ungradedCount?: number;
    constructor(code: string, message: string, details: { ungradedCount?: number } = {}) {
      super(message);
      this.name = 'StaffServiceError';
      this.code = code;
      this.ungradedCount = details.ungradedCount;
    }
  }
  return {
    StaffServiceError,
    ClassmojiService: {
      staffInvite: {
        inviteStaff: (...a: unknown[]) => mocks.inviteStaff(...a),
        cancelInvites: (...a: unknown[]) => mocks.cancelInvites(...a),
        listInvites: (...a: unknown[]) => mocks.listInvites(...a),
      },
      staff: {
        updateStaff: (...a: unknown[]) => mocks.updateStaff(...a),
        previewLeftoverSlots: (...a: unknown[]) => mocks.previewLeftoverSlots(...a),
        countStrandedSlots: (...a: unknown[]) => mocks.countStrandedSlots(...a),
        // The real rows, over this test's audit writer.
        recordStaffRemoval: (actor: never, record: never) =>
          vi
            .importActual<typeof import('@classmoji/services/staff-audit')>(
              '@classmoji/services/staff-audit'
            )
            .then(m => m.recordStaffRemovalWith(r => mocks.auditCreate(r), actor, record)),
        recordLeftoverSettled: (actor: never, record: never) =>
          vi
            .importActual<typeof import('@classmoji/services/staff-audit')>(
              '@classmoji/services/staff-audit'
            )
            .then(m => m.recordLeftoverSettledWith(r => mocks.auditCreate(r), actor, record)),
      },
      ltiBlock: {
        staffRemovalAppliesBlock: (...a: unknown[]) => mocks.staffRemovalAppliesBlock(...a),
      },
      audit: {
        create: (...a: unknown[]) => mocks.auditCreate(...a),
        record: (row: unknown) =>
          import('../../__tests__/support/auditRecord.ts').then(m =>
            m.recordThrough(r => mocks.auditCreate(r))(row)
          ),
      },
    },
    // staff_remove goes through the shared removal entry point
    // (startStaffRemoval); `mocks.removeStaff` stands in for it. Slots are
    // settled separately, after the removal run has succeeded.
    HelperService: {
      startStaffRemoval: (...a: unknown[]) => mocks.removeStaff(...a),
      settleUngradedSlots: (...a: unknown[]) => mocks.settleUngradedSlots(...a),
    },
    waitForRunOutcome: (...a: unknown[]) => mocks.waitForRunOutcome(...a),
  };
});

const { StaffServiceError } = await import('@classmoji/services');
const {
  staffAddTool,
  staffUpdateTool,
  staffRemoveTool,
  staffAddArgsSchema,
  staffRemoveArgsSchema,
} = await import('../staff.ts');

const CTX: ToolContext = {
  viewer: { userId: 'owner-1', clientId: 'c', scopes: new Set(['read', 'write']) },
  classroom: {
    classroomId: 'class-1',
    role: 'OWNER',
    status: 'ACTIVE',
    membership: { id: 'm-1', role: 'OWNER' },
    classroom: { settings: {} },
  },
} as unknown as ToolContext;

/** The actor the tools hand the services: the caller, as `serviceActor` builds it. */
const ACTOR = (tool: string) => ({
  userId: 'owner-1',
  role: 'OWNER',
  tool,
  impersonatedBy: null,
  clientId: 'c',
  via: 'mcp',
});
/** A service's answer about the row it owed: written. */
const WRITTEN = { written: 1, missed: 0 };
const NONE = { written: 0, missed: 0 };

function parse(result: { content: Array<{ text: string }> }) {
  return JSON.parse(result.content[0].text);
}

/** The audit row the handler wrote (first call). */
function auditRow() {
  return mocks.auditCreate.mock.calls[0][0] as {
    action: string;
    classroom_id: string;
    resource_type: string;
    resource_id?: string | null;
    data: Record<string, unknown>;
  };
}

beforeEach(() => {
  for (const m of Object.values(mocks)) m.mockReset();
  mocks.auditCreate.mockResolvedValue(undefined);
  mocks.listInvites.mockResolvedValue([]);
  mocks.staffRemovalAppliesBlock.mockResolvedValue(null);
});

const INVITE_ID = '11111111-1111-4111-8111-111111111111';
const VIEWED_AS: ToolContext = {
  ...CTX,
  viewer: { ...CTX.viewer, impersonatedBy: 'admin-1' },
} as ToolContext;

describe('staff_add', () => {
  const ARGS = {
    classroom: 'org/w26',
    email: 'ann@x.edu',
    role: 'ASSISTANT' as const,
    name: 'Ann',
  };

  beforeEach(() => {
    mocks.inviteStaff.mockResolvedValue({
      status: 'invited',
      inviteId: INVITE_ID,
      emailSent: true,
      audit: WRITTEN,
    });
  });

  it.each(['ASSISTANT', 'TEACHER', 'OWNER'] as const)(
    'invites %s in the ctx classroom',
    async role => {
      const payload = parse(
        await staffAddTool.handler({ ...ARGS, role, confirm: true as const }, CTX)
      );
      expect(payload).toEqual({
        success: true,
        status: 'invited',
        role,
        email_sent: true,
        message: expect.any(String),
      });
      // classroomId comes from ctx, never from args.
      expect(mocks.inviteStaff).toHaveBeenCalledExactlyOnceWith({
        classroomId: 'class-1',
        email: 'ann@x.edu',
        role,
        name: 'Ann',
        signLink: expect.any(Function),
        actor: ACTOR('staff_add'),
      });
      expect(mocks.auditCreate).not.toHaveBeenCalled();
    }
  );

  it('inviting an address again resends; a member at that role is named', async () => {
    mocks.inviteStaff.mockResolvedValueOnce({
      status: 'resent',
      inviteId: INVITE_ID,
      emailSent: true,
      audit: WRITTEN,
    });
    expect(parse(await staffAddTool.handler(ARGS, CTX))).toMatchObject({
      status: 'resent',
      email_sent: true,
    });
    mocks.inviteStaff.mockResolvedValueOnce({ status: 'already_member', member: 'Ann Lee' });
    const named = parse(await staffAddTool.handler(ARGS, CTX));
    expect(named).toMatchObject({ status: 'already_member' });
    expect(named.message).toContain('Ann Lee already holds the ASSISTANT role');
  });

  it('says the invitation is saved when its email could not be queued', async () => {
    mocks.inviteStaff.mockResolvedValue({
      status: 'invited',
      inviteId: INVITE_ID,
      emailSent: false,
      audit: WRITTEN,
    });
    const payload = parse(await staffAddTool.handler(ARGS, CTX));
    expect(payload).toMatchObject({ status: 'invited', email_sent: false });
    expect(payload.message).toContain('could not be sent');
  });

  it.each([
    ['invite_too_soon', 'INVITE_TOO_SOON'],
    ['classroom_closed', 'CLASSROOM_CLOSED'],
    ['too_many_invites', 'TOO_MANY_INVITATIONS'],
  ] as const)('maps %s to invalid_params', async (code, toolCode) => {
    mocks.inviteStaff.mockRejectedValue(new StaffServiceError(code, '[staff] raw'));
    await expect(staffAddTool.handler(ARGS, CTX)).rejects.toMatchObject({
      kind: 'invalid_params',
      code: toolCode,
      message: expect.not.stringContaining('[staff]'),
    });
  });

  it.each(['ann', '', 'a@x.edu, b@x.edu'])('refuses %s as an address', email => {
    expect(staffAddArgsSchema.safeParse({ ...ARGS, email }).success).toBe(false);
  });

  it('takes no username any more', () => {
    expect(staffAddArgsSchema.safeParse({ ...ARGS, login: 'ann' }).success).toBe(false);
    expect(Object.keys(staffAddTool.inputSchema)).not.toContain('login');
  });

  it('is refused under View as', async () => {
    await expect(staffAddTool.handler(ARGS, VIEWED_AS)).rejects.toMatchObject({
      kind: 'forbidden',
      code: 'IMPERSONATED',
      refusal: 'impersonating',
    });
    expect(mocks.inviteStaff).not.toHaveBeenCalled();
  });

  it('carries a tighter rate-limit bucket than the default (each call can email)', () => {
    expect(staffAddTool.rateLimit).toEqual({ capacity: 5, refillPerSecond: 0.05 });
  });

  it('lets an unexpected service failure through for the generic wrapper', async () => {
    mocks.inviteStaff.mockRejectedValue(new Error('boom'));
    await expect(staffAddTool.handler(ARGS, CTX)).rejects.toThrow('boom');
  });

  describe('the OWNER confirm gate', () => {
    const base = { classroom: 'org/w26', email: 'pat@x.edu' };

    it('requires confirm:true in the schema when — and only when — role is OWNER', () => {
      // Granting OWNER hands over full control of the classroom, including
      // deleting it, so it must be an explicit act. Every other role is
      // unaffected: the field is optional for them.
      expect(staffAddArgsSchema.safeParse({ ...base, role: 'OWNER' }).success).toBe(false);
      expect(staffAddArgsSchema.safeParse({ ...base, role: 'OWNER', confirm: true }).success).toBe(
        true
      );
      expect(staffAddArgsSchema.safeParse({ ...base, role: 'ASSISTANT' }).success).toBe(true);
      expect(staffAddArgsSchema.safeParse({ ...base, role: 'TEACHER' }).success).toBe(true);
      // confirm on a non-OWNER role is harmless, never required.
      expect(
        staffAddArgsSchema.safeParse({ ...base, role: 'ASSISTANT', confirm: true }).success
      ).toBe(true);
    });

    it('refuses an OWNER grant with no confirm before calling the service', async () => {
      await expect(
        staffAddTool.handler({ ...base, role: 'OWNER' } as never, CTX)
      ).rejects.toMatchObject({ kind: 'invalid_params' });
      expect(mocks.inviteStaff).not.toHaveBeenCalled();
      expect(mocks.auditCreate).not.toHaveBeenCalled();
    });
  });
});

describe('staff_update', () => {
  const ARGS = {
    classroom: 'org/w26',
    login: 'ta-ann',
    role: 'ASSISTANT' as const,
    is_grader: true,
  };

  it('flips is_grader via the service using ctx classroomId and audits the update', async () => {
    mocks.updateStaff.mockResolvedValue({
      membership: { id: 'm-2', user_id: 'ta-1', is_grader: true },
      changed: true,
      audit: WRITTEN,
    });

    const payload = parse(await staffUpdateTool.handler(ARGS, CTX));
    expect(payload).toMatchObject({
      success: true,
      login: 'ta-ann',
      role: 'ASSISTANT',
      is_grader: true,
    });
    // Allow-list: the membership row the service returns must not leak out.
    expect(Object.keys(payload).sort()).toEqual(['is_grader', 'login', 'role', 'success']);

    expect(mocks.updateStaff).toHaveBeenCalledWith({
      classroomId: 'class-1',
      login: 'ta-ann',
      role: 'ASSISTANT',
      isGrader: true,
      // The service records a change of the flag for the caller.
      actor: ACTOR('staff_update'),
    });
    expect(mocks.auditCreate).not.toHaveBeenCalled();
  });

  it('a flag already at that value: the same answer, and the service records nothing', async () => {
    mocks.updateStaff.mockResolvedValue({
      membership: { id: 'm-2', user_id: 'ta-1', is_grader: true },
      changed: false,
      audit: NONE,
    });

    const payload = parse(await staffUpdateTool.handler(ARGS, CTX));
    expect(payload).toEqual({ success: true, login: 'ta-ann', role: 'ASSISTANT', is_grader: true });
    expect(mocks.auditCreate).not.toHaveBeenCalled();
  });

  it('updates a TEACHER membership the same way', async () => {
    mocks.updateStaff.mockResolvedValue({
      membership: { id: 'm-3', user_id: 'u-9', is_grader: true },
      changed: true,
      audit: WRITTEN,
    });

    const payload = parse(
      await staffUpdateTool.handler({ ...ARGS, login: 'pat', role: 'TEACHER' }, CTX)
    );

    expect(mocks.updateStaff).toHaveBeenCalledWith(
      expect.objectContaining({ login: 'pat', role: 'TEACHER', isGrader: true })
    );
    expect(payload).toMatchObject({ success: true, role: 'TEACHER', is_grader: true });
  });

  it('maps the OWNER grader-flag rejection to invalid_params with the reason', async () => {
    mocks.updateStaff.mockRejectedValue(
      new StaffServiceError('grader_flag_invalid', '[staff] is_grader applies to ASSISTANT/TEACHER')
    );

    await expect(staffUpdateTool.handler({ ...ARGS, role: 'OWNER' }, CTX)).rejects.toMatchObject({
      kind: 'invalid_params',
      message:
        'is_grader applies to ASSISTANT and TEACHER only — owners do not join the grading pool ' +
        '(they can still be assigned to a submission by hand with grader_assign)',
    });
    expect(mocks.auditCreate).not.toHaveBeenCalled();
  });

  it('refuses someone who does not hold that role here (uniform scopedNotFound)', async () => {
    mocks.updateStaff.mockRejectedValue(
      new StaffServiceError('staff_not_found', '[staff] not an assistant')
    );

    await expect(staffUpdateTool.handler(ARGS, CTX)).rejects.toMatchObject({
      kind: 'not_found',
      message: 'Staff member not found in this classroom',
    });
    expect(mocks.auditCreate).not.toHaveBeenCalled();
  });
});

describe('staff_remove on an open invitation', () => {
  const CANCEL = {
    classroom: 'org/w26',
    email: 'ann@x.edu',
    role: 'TEACHER' as const,
    confirm: true as const,
  };

  it('cancels it, and removes nobody', async () => {
    mocks.cancelInvites.mockResolvedValue({ cancelled: 1, audit: WRITTEN });
    expect(parse(await staffRemoveTool.handler(CANCEL, CTX))).toMatchObject({
      success: true,
      invitation_cancelled: true,
      role: 'TEACHER',
    });
    expect(mocks.cancelInvites).toHaveBeenCalledExactlyOnceWith(
      'class-1',
      { email: 'ann@x.edu', role: 'TEACHER' },
      ACTOR('staff_remove')
    );
    expect(mocks.removeStaff).not.toHaveBeenCalled();
  });

  it('answers the uniform not-found when there is none', async () => {
    mocks.cancelInvites.mockResolvedValue({ cancelled: 0, audit: NONE });
    await expect(staffRemoveTool.handler(CANCEL, CTX)).rejects.toMatchObject({
      kind: 'not_found',
      message: 'Invitation not found in this classroom',
    });
  });

  it('is refused under View as', async () => {
    await expect(staffRemoveTool.handler(CANCEL, VIEWED_AS)).rejects.toMatchObject({
      code: 'IMPERSONATED',
    });
    expect(mocks.cancelInvites).not.toHaveBeenCalled();
  });

  it('takes a member or an invitation, never both or neither', () => {
    const { email: _email, ...rest } = CANCEL;
    expect(staffRemoveArgsSchema.safeParse(CANCEL).success).toBe(true);
    expect(staffRemoveArgsSchema.safeParse({ ...rest, login: 'ann' }).success).toBe(true);
    expect(staffRemoveArgsSchema.safeParse({ ...CANCEL, login: 'ann' }).success).toBe(false);
    expect(staffRemoveArgsSchema.safeParse(rest).success).toBe(false);
  });

  it('a removal names the open invitations that read as that person’s', async () => {
    mocks.removeStaff.mockResolvedValue({
      runId: 'run-1',
      userId: 'ta-1',
      login: 'ann-lee',
      name: 'Ann Lee',
      role: 'ASSISTANT',
      choice: null,
      heldUngradedCount: 0,
      ungradedCount: 0,
    });
    const invite = { role: 'TEACHER', name: null, state: 'invited', sentAt: null };
    mocks.listInvites.mockResolvedValue([
      { id: 'i-1', email: 'ann.lee@x.edu', ...invite },
      { id: 'i-2', email: 'someone@x.edu', ...invite, name: 'Ann Lee' },
      { id: 'i-3', email: 'bob@x.edu', ...invite },
    ]);
    const payload = parse(
      await staffRemoveTool.handler(
        { classroom: 'org/w26', login: 'ann-lee', role: 'ASSISTANT', confirm: true },
        CTX
      )
    );
    expect(payload.open_invitations).toEqual([
      {
        name: null,
        email: 'ann.lee@x.edu',
        role: 'TEACHER',
        state: 'invited',
        matched_by: 'address',
      },
      {
        name: 'Ann Lee',
        email: 'someone@x.edu',
        role: 'TEACHER',
        state: 'invited',
        matched_by: 'name',
      },
    ]);
    // Those addresses are the owner's read: one VIEW row, by count.
    const views = mocks.auditCreate.mock.calls.filter(([r]) => r.action === 'VIEW');
    expect(views).toHaveLength(1);
    expect(views[0][0]).toMatchObject({
      resource_type: 'STAFF',
      data: { tool: 'staff_remove', invitations: 2 },
    });
    expect(JSON.stringify(views)).not.toContain('x.edu');
    expect(mocks.cancelInvites).not.toHaveBeenCalled();
  });
});

describe('staff_remove', () => {
  const ARGS = {
    classroom: 'org/w26',
    login: 'ta-ann',
    role: 'ASSISTANT' as const,
    confirm: true as const,
  };

  it('queues the removal without waiting for the run and audits the DELETE', async () => {
    mocks.removeStaff.mockResolvedValue({
      userId: 'ta-1',
      login: 'ta-ann',
      role: 'ASSISTANT',
      runId: 'run-1',
    });

    const payload = parse(await staffRemoveTool.handler(ARGS, CTX));
    // queued:true — the service awaited the ENQUEUE only; unlike the web route
    // we never waitForRunCompletion, and the run id is not surfaced.
    expect(payload).toMatchObject({
      success: true,
      queued: true,
      login: 'ta-ann',
      user_id: 'ta-1',
      role: 'ASSISTANT',
    });
    // Allow-list: run_id in particular must NOT be here — the run is an
    // internal handle the caller has no way to poll.
    expect(Object.keys(payload).sort()).toEqual([
      'login',
      'message',
      'queued',
      'role',
      'success',
      'user_id',
    ]);

    expect(mocks.removeStaff).toHaveBeenCalledWith({
      classroomId: 'class-1',
      login: 'ta-ann',
      role: 'ASSISTANT',
      ungradedSubmissions: null,
      requireChoice: true,
      // The caller, so a plan-owner hand-off this causes is audited as them.
      actor: ACTOR('staff_remove'),
    });

    // The whole row, as staging's staff_remove wrote it.
    expect(mocks.auditCreate.mock.calls).toEqual([
      [
        {
          user_id: 'owner-1',
          classroom_id: 'class-1',
          role: 'OWNER',
          resource_type: 'STAFF',
          resource_id: 'ta-1',
          action: 'DELETE',
          data: {
            via: 'mcp',
            client_id: 'c',
            tool: 'staff_remove',
            value: 'ASSISTANT:none',
            user_id: 'ta-1',
            login: 'ta-ann',
            role: 'ASSISTANT',
            removal: 'queued',
          },
        },
      ],
    ]);
  });

  it('says when the role was the last one holding off their removal as a student', async () => {
    mocks.removeStaff.mockResolvedValue({
      userId: 'ta-1',
      login: 'ta-ann',
      role: 'ASSISTANT',
      runId: 'run-1',
    });
    mocks.staffRemovalAppliesBlock.mockResolvedValue('applies');

    const payload = parse(await staffRemoveTool.handler(ARGS, CTX));
    expect(payload).toMatchObject({ success: true, launch_block_applies: true });
    expect(payload).not.toHaveProperty('still_enrolled');
    expect(payload.message).toContain('removed as a student earlier');
    expect(payload.message).toContain('until you lift the block with roster_block_lift.');
    // Read for that user and role in this classroom only.
    expect(mocks.staffRemovalAppliesBlock).toHaveBeenCalledWith({
      classroomId: 'class-1',
      userId: 'ta-1',
      role: 'ASSISTANT',
    });

    // Their removal as a student never finished: said as such, with still_enrolled.
    mocks.staffRemovalAppliesBlock.mockResolvedValue('applies_enrolled');
    const enrolled = parse(await staffRemoveTool.handler(ARGS, CTX));
    expect(enrolled).toMatchObject({ launch_block_applies: true, still_enrolled: true });
    expect(enrolled.message).toContain("They're still on the roster as a student");
    expect(enrolled.message).toContain('roster_remove_student');
    expect(enrolled.message).not.toContain('removed as a student earlier');

    // A failed read leaves the note out; the removal is still answered.
    mocks.staffRemovalAppliesBlock.mockRejectedValue(new Error('db down'));
    const quiet = parse(await staffRemoveTool.handler(ARGS, CTX));
    expect(quiet).toMatchObject({ success: true, queued: true });
    expect(quiet).not.toHaveProperty('launch_block_applies');
  });

  it('keeps every staff description under 1,500 bytes', () => {
    for (const tool of [staffAddTool, staffUpdateTool, staffRemoveTool]) {
      expect(Buffer.byteLength(tool.description, 'utf8'), tool.name).toBeLessThan(1500);
    }
  });

  it.each(['ASSISTANT', 'TEACHER', 'OWNER'] as const)(
    'passes role %s through to the service and records it in the audit row',
    async role => {
      mocks.removeStaff.mockResolvedValue({
        userId: 'u-9',
        login: 'pat',
        role,
        runId: 'run-2',
      });

      const payload = parse(await staffRemoveTool.handler({ ...ARGS, login: 'pat', role }, CTX));

      // The requested role reaches the service — it is what decides WHICH
      // membership row of a multi-role user is removed.
      expect(mocks.removeStaff).toHaveBeenCalledWith({
        classroomId: 'class-1',
        login: 'pat',
        role,
        ungradedSubmissions: null,
        requireChoice: true,
        actor: ACTOR('staff_remove'),
      });
      expect(payload).toMatchObject({ success: true, queued: true, role });
      // The role is the whole point of the record.
      expect(auditRow().data).toMatchObject({ tool: 'staff_remove', login: 'pat', role });
    }
  );

  it('refuses an unknown / cross-classroom staff member and audits nothing', async () => {
    mocks.removeStaff.mockRejectedValue(
      new StaffServiceError('staff_not_found', '[staff] user nope not found')
    );

    await expect(staffRemoveTool.handler(ARGS, CTX)).rejects.toMatchObject({
      kind: 'not_found',
      message: 'Staff member not found in this classroom',
    });
    expect(mocks.auditCreate).not.toHaveBeenCalled();
  });

  it('maps last_owner to invalid_params naming the reason', async () => {
    // The service refuses BEFORE queueing anything, so this is a real refusal
    // and not a failure that would have surfaced inside the background task.
    mocks.removeStaff.mockRejectedValue(
      new StaffServiceError('last_owner', '[staff] ada is the only owner')
    );

    await expect(staffRemoveTool.handler({ ...ARGS, role: 'OWNER' }, CTX)).rejects.toMatchObject({
      kind: 'invalid_params',
      message:
        'This is the only owner who has accepted. Another owner has to accept before this one can be removed',
    });
    expect(mocks.auditCreate).not.toHaveBeenCalled();
  });

  it('requires confirm:true in the schema (destructive gate)', () => {
    // The registry validates inputSchema before the handler runs, so the gate
    // lives in the schema: only the literal `true` is accepted.
    const confirm = staffRemoveTool.inputSchema.confirm;
    expect(confirm.safeParse(true).success).toBe(true);
    expect(confirm.safeParse(false).success).toBe(false);
    expect(confirm.safeParse(undefined).success).toBe(false);
  });

  it.each([false, undefined, 'yes'])(
    're-checks confirm in the handler as well (%s never reaches the service)',
    async confirm => {
      // Same belt-and-braces as staff_add: the gate is enforced by the handler
      // itself, not only by the validation the SDK runs ahead of it.
      await expect(
        staffRemoveTool.handler({ ...ARGS, confirm } as never, CTX)
      ).rejects.toMatchObject({ kind: 'invalid_params' });
      expect(mocks.removeStaff).not.toHaveBeenCalled();
      expect(mocks.auditCreate).not.toHaveBeenCalled();
    }
  );

  it('carries the same tight rate-limit bucket as staff_add (each call can revoke org access)', () => {
    expect(staffRemoveTool.rateLimit).toEqual({ capacity: 5, refillPerSecond: 0.05 });
  });

  it('accepts only the three staff roles in the exported schema', () => {
    const base = { classroom: 'org/w26', login: 'pat', confirm: true };
    for (const role of ['ASSISTANT', 'TEACHER', 'OWNER']) {
      expect(staffRemoveArgsSchema.safeParse({ ...base, role }).success).toBe(true);
    }
    expect(staffRemoveArgsSchema.safeParse({ ...base, role: 'STUDENT' }).success).toBe(false);
  });

  it('accepts only the three staff roles (never STUDENT)', () => {
    const role = staffRemoveTool.inputSchema.role;
    for (const value of ['ASSISTANT', 'TEACHER', 'OWNER']) {
      expect(role.safeParse(value).success).toBe(true);
    }
    expect(role.safeParse('STUDENT').success).toBe(false);
  });
});

describe('staff_remove — ungraded submissions', () => {
  const ARGS = {
    classroom: 'org/w26',
    login: 'ta-ann',
    role: 'ASSISTANT' as const,
    confirm: true as const,
  };

  const REMOVAL = { userId: 'ta-1', login: 'ta-ann', role: 'ASSISTANT', runId: 'run-1' };

  const outcome = (over: Record<string, unknown>) => ({
    choice: 'reassign',
    total: 9,
    reassigned: [],
    unassigned: 0,
    alreadyCovered: 0,
    kept: 0,
    failed: 0,
    queued: false,
    fallback: null,
    audit: NONE,
    ...over,
  });

  /**
   * The one STAFF row the call wrote, whole: who wrote it, about whom, and
   * every `data` key (staging's staff_remove wrote these same rows itself).
   */
  const expectOneStaffRow = (action: 'DELETE' | 'UPDATE', data: Record<string, unknown>) =>
    expect(mocks.auditCreate.mock.calls).toEqual([
      [
        {
          user_id: 'owner-1',
          classroom_id: 'class-1',
          role: 'OWNER',
          resource_type: 'STAFF',
          resource_id: 'ta-1',
          action,
          data,
        },
      ],
    ]);

  it('refuses without a choice, with the count and the three options, and audits nothing', async () => {
    mocks.removeStaff.mockRejectedValue(
      new StaffServiceError('ungraded_choice_required', '[staff] 9 ungraded', {
        ungradedCount: 9,
      } as never)
    );

    const error = await staffRemoveTool.handler(ARGS, CTX).catch(e => e);
    expect(error).toMatchObject({
      kind: 'invalid_params',
      code: 'UNGRADED_CHOICE_REQUIRED',
      data: { ungraded_count: 9, options: ['reassign', 'unassign', 'keep'] },
    });
    expect(error.message).toContain('9 ungraded submissions');
    expect(error.message).toContain('ungraded_submissions');
    // The tool always asks the shared entry point to refuse rather than keep.
    expect(mocks.removeStaff.mock.calls[0][0]).toMatchObject({
      ungradedSubmissions: null,
      requireChoice: true,
    });
    expect(mocks.auditCreate).not.toHaveBeenCalled();
  });

  /** A started removal with `count` ungraded slots at stake and `choice` to apply. */
  const started = (count: number, choice: string | null, held = count) => ({
    ...REMOVAL,
    name: 'Ann Grader',
    ungradedCount: count,
    heldUngradedCount: held,
    choice,
  });

  const withChoice = (choice: string) => ({ ...ARGS, ungraded_submissions: choice }) as never;

  it('reassign: waits for the removal, THEN settles, and reports reassigned_to per login', async () => {
    const order: string[] = [];
    mocks.removeStaff.mockResolvedValue(started(9, 'reassign'));
    mocks.waitForRunOutcome.mockImplementation(async () => {
      order.push('wait');
      return { outcome: 'completed' };
    });
    mocks.settleUngradedSlots.mockImplementation(async () => {
      order.push('settle');
      return outcome({
        reassigned: [
          { graderId: 'u-bob', login: 'ta-bob', count: 5 },
          { graderId: 'u-cat', login: 'ta-cat', count: 4 },
        ],
      });
    });

    const payload = parse(await staffRemoveTool.handler(withChoice('reassign'), CTX));

    expect(order).toEqual(['wait', 'settle']);
    expect(mocks.removeStaff.mock.calls[0][0]).toMatchObject({ ungradedSubmissions: 'reassign' });
    expect(mocks.waitForRunOutcome).toHaveBeenCalledWith('run-1', {
      timeoutMs: expect.any(Number),
    });
    // Budgeted from handler entry: ~45 s in all, minus the reserve for settling.
    const { timeoutMs } = mocks.waitForRunOutcome.mock.calls[0][1];
    expect(timeoutMs).toBeGreaterThan(30_000);
    expect(timeoutMs).toBeLessThanOrEqual(33_000);
    expect(mocks.settleUngradedSlots).toHaveBeenCalledWith({
      classroomId: 'class-1',
      graderId: 'ta-1',
      choice: 'reassign',
      departingName: 'Ann Grader',
      expectedCount: 9,
      // Each move is recorded as its grader rows, for the caller.
      actor: ACTOR('staff_remove'),
    });
    expect(payload).toMatchObject({ success: true, queued: false, removal_completed: true });
    expect(payload.ungraded_submissions).toEqual({
      choice: 'reassign',
      total: 9,
      reassigned_to: { 'ta-bob': 5, 'ta-cat': 4 },
      unassigned: 0,
      kept: 0,
      failed: 0,
      queued: false,
    });

    expectOneStaffRow('DELETE', {
      via: 'mcp',
      client_id: 'c',
      tool: 'staff_remove',
      value: 'ASSISTANT:reassign',
      user_id: 'ta-1',
      login: 'ta-ann',
      role: 'ASSISTANT',
      // The run's own row says completed; this one adds the outcome.
      removal: 'settled',
      ungraded_submissions: {
        choice: 'reassign',
        total: 9,
        reassigned_to: { 'ta-bob': 5, 'ta-cat': 4 },
        unassigned: 0,
        kept: 0,
        failed: 0,
        queued: false,
      },
    });
  });

  it('reassign with no other grader reports the fallback', async () => {
    mocks.removeStaff.mockResolvedValue(started(2, 'reassign'));
    mocks.waitForRunOutcome.mockResolvedValue({ outcome: 'completed' });
    mocks.settleUngradedSlots.mockResolvedValue(
      outcome({ total: 2, unassigned: 2, fallback: 'no_eligible_graders' })
    );
    const payload = parse(await staffRemoveTool.handler(withChoice('reassign'), CTX));
    expect(payload.ungraded_submissions).toMatchObject({
      unassigned: 2,
      reassigned_to: {},
      fallback: 'no_eligible_graders',
    });
  });

  it('reassign: a planned grader who left the pool shows up as unassigned with the reason', async () => {
    mocks.removeStaff.mockResolvedValue(started(3, 'reassign'));
    mocks.waitForRunOutcome.mockResolvedValue({ outcome: 'completed' });
    mocks.settleUngradedSlots.mockResolvedValue(
      outcome({
        total: 3,
        reassigned: [{ graderId: 'u-bob', login: 'ta-bob', count: 2 }],
        unassigned: 1,
        unassignedIneligible: 1,
      })
    );
    const payload = parse(await staffRemoveTool.handler(withChoice('reassign'), CTX));
    expect(payload.ungraded_submissions).toMatchObject({
      unassigned: 1,
      unassigned_grader_ineligible: 1,
      failed: 0,
    });
  });

  it('unassign: reports the unassigned count (covered slots included)', async () => {
    mocks.removeStaff.mockResolvedValue(started(3, 'unassign'));
    mocks.waitForRunOutcome.mockResolvedValue({ outcome: 'completed' });
    mocks.settleUngradedSlots.mockResolvedValue(
      outcome({ choice: 'unassign', total: 3, unassigned: 2, alreadyCovered: 1 })
    );
    const payload = parse(await staffRemoveTool.handler(withChoice('unassign'), CTX));
    expect(payload.ungraded_submissions).toMatchObject({ choice: 'unassign', unassigned: 3 });
    expectOneStaffRow('DELETE', {
      via: 'mcp',
      client_id: 'c',
      tool: 'staff_remove',
      value: 'ASSISTANT:unassign',
      user_id: 'ta-1',
      login: 'ta-ann',
      role: 'ASSISTANT',
      // The run's own row says completed; this one adds the outcome.
      removal: 'settled',
      ungraded_submissions: {
        choice: 'unassign',
        total: 3,
        reassigned_to: {},
        unassigned: 3,
        kept: 0,
        failed: 0,
        queued: false,
      },
    });
  });

  it('keep: reports the kept count', async () => {
    mocks.removeStaff.mockResolvedValue(started(4, 'keep'));
    mocks.waitForRunOutcome.mockResolvedValue({ outcome: 'completed' });
    mocks.settleUngradedSlots.mockResolvedValue(outcome({ choice: 'keep', total: 4, kept: 4 }));
    const payload = parse(await staffRemoveTool.handler(withChoice('keep'), CTX));
    expect(payload.ungraded_submissions).toMatchObject({ choice: 'keep', kept: 4 });
    expectOneStaffRow('DELETE', {
      via: 'mcp',
      client_id: 'c',
      tool: 'staff_remove',
      value: 'ASSISTANT:keep',
      user_id: 'ta-1',
      login: 'ta-ann',
      role: 'ASSISTANT',
      // The run's own row says completed; this one adds the outcome.
      removal: 'settled',
      ungraded_submissions: {
        choice: 'keep',
        total: 4,
        reassigned_to: {},
        unassigned: 0,
        kept: 4,
        failed: 0,
        queued: false,
      },
    });
  });

  it('a removal still running after the wait: removal_pending, nothing moved', async () => {
    mocks.removeStaff.mockResolvedValue(started(9, 'reassign'));
    mocks.waitForRunOutcome.mockResolvedValue({ outcome: 'timeout', status: 'EXECUTING' });

    const payload = parse(await staffRemoveTool.handler(withChoice('reassign'), CTX));

    expect(mocks.settleUngradedSlots).not.toHaveBeenCalled();
    expect(payload).toMatchObject({
      success: true,
      removal_pending: true,
      ungraded_submissions: { pending: true, count: 9 },
    });
    expect(payload.message).toContain('NOT changed');
    expect(payload.message).toContain('call staff_remove again');
    expectOneStaffRow('DELETE', {
      via: 'mcp',
      client_id: 'c',
      tool: 'staff_remove',
      value: 'ASSISTANT:reassign',
      user_id: 'ta-1',
      login: 'ta-ann',
      role: 'ASSISTANT',
      // A follow-up marker: kept on this tool's rows.
      removal: 'pending',
      ungraded_submissions: { choice: 'reassign', pending: true, count: 9 },
    });
  });

  it('a removal that failed: an error, nothing moved', async () => {
    mocks.removeStaff.mockResolvedValue(started(9, 'reassign'));
    mocks.waitForRunOutcome.mockResolvedValue({ outcome: 'failed', status: 'CRASHED' });

    await expect(staffRemoveTool.handler(withChoice('reassign'), CTX)).rejects.toMatchObject({
      kind: 'internal',
    });
    expect(mocks.settleUngradedSlots).not.toHaveBeenCalled();
    expectOneStaffRow('DELETE', {
      via: 'mcp',
      client_id: 'c',
      tool: 'staff_remove',
      value: 'ASSISTANT:reassign',
      user_id: 'ta-1',
      login: 'ta-ann',
      role: 'ASSISTANT',
      removal: 'failed',
      ungraded_submissions: { choice: 'reassign', total: 9, moved: 0 },
    });
  });

  it('no ungraded slots held: no wait, no param needed, no ungraded_submissions field', async () => {
    mocks.removeStaff.mockResolvedValue(started(0, null));
    const payload = parse(await staffRemoveTool.handler(ARGS, CTX));
    expect(mocks.waitForRunOutcome).not.toHaveBeenCalled();
    expect(payload).toMatchObject({ queued: true });
    expect(payload).not.toHaveProperty('ungraded_submissions');
    expectOneStaffRow('DELETE', {
      via: 'mcp',
      client_id: 'c',
      tool: 'staff_remove',
      value: 'ASSISTANT:none',
      user_id: 'ta-1',
      login: 'ta-ann',
      role: 'ASSISTANT',
      removal: 'queued',
    });
  });

  it('slots held but not at stake (another grader role remains): waits, moves nothing', async () => {
    mocks.removeStaff.mockResolvedValue(started(0, null, 9));
    mocks.waitForRunOutcome.mockResolvedValue({ outcome: 'completed' });
    const payload = parse(await staffRemoveTool.handler(ARGS, CTX));
    expect(mocks.waitForRunOutcome).toHaveBeenCalled();
    expect(mocks.settleUngradedSlots).not.toHaveBeenCalled();
    expect(payload).toMatchObject({ removal_completed: true });
    expect(payload).not.toHaveProperty('ungraded_submissions');
    // Nothing at stake and nothing to add: the run's row records the removal.
    expect(mocks.auditCreate).not.toHaveBeenCalled();
  });

  it('TEACHER then ASSISTANT back to back: the second call is asked about the slots', async () => {
    // One person, both roles, both grading, nine ungraded slots. The fake
    // entry point answers from `roles`; the removal run deletes the row it was
    // queued for, and only once it has been waited on.
    let roles = ['TEACHER', 'ASSISTANT'];
    const pendingRuns = new Map<string, string>();
    mocks.removeStaff.mockImplementation(
      async (a: { role: string; ungradedSubmissions: string | null }) => {
        const atStake = roles.some(r => r !== a.role) ? 0 : 9;
        if (atStake > 0 && !a.ungradedSubmissions) {
          throw new StaffServiceError('ungraded_choice_required', '[staff] 9', {
            ungradedCount: 9,
          } as never);
        }
        const runId = `run-${a.role}`;
        pendingRuns.set(runId, a.role);
        return {
          ...REMOVAL,
          role: a.role,
          runId,
          name: null,
          ungradedCount: atStake,
          heldUngradedCount: 9,
          choice: atStake > 0 ? a.ungradedSubmissions : null,
        };
      }
    );
    mocks.waitForRunOutcome.mockImplementation(async (runId: string) => {
      roles = roles.filter(r => r !== pendingRuns.get(runId));
      return { outcome: 'completed' };
    });
    mocks.settleUngradedSlots.mockResolvedValue(
      outcome({ reassigned: [{ graderId: 'u-bob', login: 'ta-bob', count: 9 }] })
    );

    // 1. Removing TEACHER: nothing at stake, but they hold slots → it waits.
    await staffRemoveTool.handler({ ...ARGS, role: 'TEACHER' }, CTX);
    expect(roles).toEqual(['ASSISTANT']);

    // 2. Removing ASSISTANT right after: the first removal is done, so the
    //    slots are at stake and the caller must choose.
    await expect(
      staffRemoveTool.handler({ ...ARGS, role: 'ASSISTANT' }, CTX)
    ).rejects.toMatchObject({ code: 'UNGRADED_CHOICE_REQUIRED' });

    // 3. With the choice, they are settled.
    const payload = parse(
      await staffRemoveTool.handler(
        { ...ARGS, role: 'ASSISTANT', ungraded_submissions: 'reassign' } as never,
        CTX
      )
    );
    expect(payload.ungraded_submissions).toMatchObject({ reassigned_to: { 'ta-bob': 9 } });
  });

  it('after removal_pending, calling again once the role is gone settles the leftover slots', async () => {
    mocks.removeStaff.mockRejectedValue(
      new StaffServiceError('staff_not_found', '[staff] no such role')
    );
    mocks.previewLeftoverSlots.mockResolvedValue({
      userId: 'ta-1',
      login: 'ta-ann',
      name: 'Ann Grader',
      ungradedCount: 9,
    });
    mocks.settleUngradedSlots.mockResolvedValue(
      outcome({ reassigned: [{ graderId: 'u-bob', login: 'ta-bob', count: 9 }] })
    );

    const payload = parse(await staffRemoveTool.handler(withChoice('reassign'), CTX));

    // The service gate: role gone + an open removal row for THIS role (< 24h).
    expect(mocks.previewLeftoverSlots).toHaveBeenCalledWith({
      classroomId: 'class-1',
      login: 'ta-ann',
      role: 'ASSISTANT',
    });
    expect(mocks.settleUngradedSlots).toHaveBeenCalledWith(
      expect.objectContaining({ classroomId: 'class-1', graderId: 'ta-1', choice: 'reassign' })
    );
    expect(payload).toMatchObject({
      removal_already_done: true,
      role: 'ASSISTANT',
      ungraded_submissions: { reassigned_to: { 'ta-bob': 9 } },
    });
    expectOneStaffRow('UPDATE', {
      via: 'mcp',
      client_id: 'c',
      tool: 'staff_remove',
      value: 'leftover:ASSISTANT:reassign',
      user_id: 'ta-1',
      login: 'ta-ann',
      role: 'ASSISTANT',
      removal: 'already_done',
      ungraded_submissions: {
        choice: 'reassign',
        total: 9,
        reassigned_to: { 'ta-bob': 9 },
        unassigned: 0,
        kept: 0,
        failed: 0,
        queued: false,
      },
    });
  });

  it('a follow-up with keep changes nothing and records nothing', async () => {
    mocks.removeStaff.mockRejectedValue(
      new StaffServiceError('staff_not_found', '[staff] no such role')
    );
    mocks.previewLeftoverSlots.mockResolvedValue({
      userId: 'ta-1',
      login: 'ta-ann',
      name: 'Ann Grader',
      ungradedCount: 9,
    });

    const payload = parse(await staffRemoveTool.handler(withChoice('keep'), CTX));

    expect(payload).toMatchObject({
      success: true,
      changed: false,
      message: 'Nothing changed; their ungraded submissions stay assigned to them.',
    });
    expect(mocks.settleUngradedSlots).not.toHaveBeenCalled();
    expect(mocks.auditCreate).not.toHaveBeenCalled();
  });

  it('a follow-up for someone who still holds the role, or with no open removal, is not-found', async () => {
    // Both are refused inside staff.previewLeftoverSlots (pinned in the
    // services suite); here: its refusal is the uniform not-found and nothing
    // moves.
    for (const reason of ['still holds the role', 'no pending removal row']) {
      mocks.removeStaff.mockRejectedValue(
        new StaffServiceError('staff_not_found', '[staff] no such role')
      );
      mocks.previewLeftoverSlots.mockRejectedValue(
        new StaffServiceError('staff_not_found', reason)
      );
      await expect(staffRemoveTool.handler(withChoice('unassign'), CTX)).rejects.toMatchObject({
        kind: 'not_found',
        message: 'Staff member not found in this classroom',
      });
    }
    expect(mocks.settleUngradedSlots).not.toHaveBeenCalled();
    expect(mocks.auditCreate).not.toHaveBeenCalled();
  });

  it('too little budget left after the wait: nothing moved, the follow-up is left open', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      mocks.removeStaff.mockResolvedValue(started(9, 'reassign'));
      mocks.waitForRunOutcome.mockImplementation(async (_runId: string, { timeoutMs }) => {
        // The run finished right at the end of the wait window.
        vi.setSystemTime(Date.now() + timeoutMs + 5_000);
        return { outcome: 'completed' };
      });

      const payload = parse(await staffRemoveTool.handler(withChoice('reassign'), CTX));

      expect(mocks.settleUngradedSlots).not.toHaveBeenCalled();
      expect(payload).toMatchObject({
        removal_completed: true,
        ungraded_submissions: { choice: 'reassign', pending: true, count: 9 },
      });
      expect(payload.message).toContain('call staff_remove again');
      expectOneStaffRow('DELETE', {
        via: 'mcp',
        client_id: 'c',
        tool: 'staff_remove',
        value: 'ASSISTANT:reassign',
        user_id: 'ta-1',
        login: 'ta-ann',
        role: 'ASSISTANT',
        removal: 'settled',
        settle_deferred: true,
        ungraded_submissions: { choice: 'reassign', pending: true, count: 9 },
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('nothing at stake at the start but stranded after the wait: needs_decision', async () => {
    mocks.removeStaff.mockResolvedValue(started(0, null, 9));
    mocks.waitForRunOutcome.mockResolvedValue({ outcome: 'completed' });
    mocks.countStrandedSlots.mockResolvedValue(9);

    const payload = parse(await staffRemoveTool.handler(ARGS, CTX));

    expect(mocks.countStrandedSlots).toHaveBeenCalledWith('class-1', 'ta-1');
    expect(mocks.settleUngradedSlots).not.toHaveBeenCalled();
    expect(payload).toMatchObject({
      removal_completed: true,
      ungraded_submissions: { needs_decision: true, count: 9 },
    });
    expectOneStaffRow('DELETE', {
      via: 'mcp',
      client_id: 'c',
      tool: 'staff_remove',
      value: 'ASSISTANT:none',
      user_id: 'ta-1',
      login: 'ta-ann',
      role: 'ASSISTANT',
      // The run's own row says completed; this one adds the outcome.
      removal: 'settled',
      needs_decision: true,
      ungraded_submissions: { needs_decision: true, count: 9 },
    });
  });

  it('TEACHER and ASSISTANT removed in parallel: both finish needing a decision, then one follow-up settles', async () => {
    let roles = ['TEACHER', 'ASSISTANT'];
    const audits: Array<Record<string, unknown>> = [];
    mocks.auditCreate.mockImplementation(async (row: { data: Record<string, unknown> }) => {
      audits.push(row.data);
    });
    // Each call starts while the OTHER role is still there: nothing at stake.
    mocks.removeStaff.mockImplementation(async (a: { role: string }) => {
      if (!roles.includes(a.role)) throw new StaffServiceError('staff_not_found', 'gone');
      return {
        ...REMOVAL,
        role: a.role,
        runId: `run-${a.role}`,
        name: 'Ann Grader',
        ungradedCount: 0,
        heldUngradedCount: 9,
        choice: null,
      };
    });
    // Both runs finish once both calls are waiting.
    let release!: () => void;
    const bothWaiting = new Promise<void>(resolve => (release = resolve));
    let waiting = 0;
    mocks.waitForRunOutcome.mockImplementation(async () => {
      if (++waiting === 2) {
        roles = [];
        release();
      }
      await bothWaiting;
      return { outcome: 'completed' };
    });
    mocks.countStrandedSlots.mockImplementation(async () => (roles.length === 0 ? 9 : 0));

    const [teacher, assistant] = (
      await Promise.all([
        staffRemoveTool.handler({ ...ARGS, role: 'TEACHER' }, CTX),
        staffRemoveTool.handler({ ...ARGS, role: 'ASSISTANT' }, CTX),
      ])
    ).map(parse);

    for (const reply of [teacher, assistant]) {
      expect(reply.ungraded_submissions).toEqual({ needs_decision: true, count: 9 });
    }
    expect(audits.map(a => [a.role, a.needs_decision])).toEqual([
      ['TEACHER', true],
      ['ASSISTANT', true],
    ]);

    // The follow-up (either role) is accepted by the leftover gate and settles.
    mocks.previewLeftoverSlots.mockResolvedValue({
      userId: 'ta-1',
      login: 'ta-ann',
      name: 'Ann Grader',
      ungradedCount: 9,
    });
    mocks.settleUngradedSlots.mockResolvedValue(
      outcome({ reassigned: [{ graderId: 'u-bob', login: 'ta-bob', count: 9 }] })
    );
    const followUp = parse(
      await staffRemoveTool.handler(
        { ...ARGS, role: 'ASSISTANT', ungraded_submissions: 'reassign' } as never,
        CTX
      )
    );
    expect(mocks.previewLeftoverSlots).toHaveBeenCalledWith({
      classroomId: 'class-1',
      login: 'ta-ann',
      role: 'ASSISTANT',
    });
    expect(followUp).toMatchObject({
      removal_already_done: true,
      ungraded_submissions: { reassigned_to: { 'ta-bob': 9 } },
    });
  });

  it('without a choice, a missing role stays the uniform not-found', async () => {
    mocks.removeStaff.mockRejectedValue(
      new StaffServiceError('staff_not_found', '[staff] no such role')
    );
    await expect(staffRemoveTool.handler(ARGS, CTX)).rejects.toMatchObject({
      kind: 'not_found',
    });
    expect(mocks.previewLeftoverSlots).not.toHaveBeenCalled();
  });

  it('with a choice but nothing left over, still the uniform not-found', async () => {
    mocks.removeStaff.mockRejectedValue(
      new StaffServiceError('staff_not_found', '[staff] no such role')
    );
    mocks.previewLeftoverSlots.mockRejectedValue(
      new StaffServiceError('staff_not_found', '[staff] nothing left')
    );
    await expect(staffRemoveTool.handler(withChoice('reassign'), CTX)).rejects.toMatchObject({
      kind: 'not_found',
      message: 'Staff member not found in this classroom',
    });
    expect(mocks.settleUngradedSlots).not.toHaveBeenCalled();
    expect(mocks.auditCreate).not.toHaveBeenCalled();
  });

  it('accepts only the three choices', () => {
    const field = staffRemoveTool.inputSchema.ungraded_submissions;
    for (const value of ['reassign', 'unassign', 'keep', undefined]) {
      expect(field.safeParse(value).success).toBe(true);
    }
    expect(field.safeParse('spread').success).toBe(false);
  });

  it('stays destructive and keeps its description under 1,500 bytes', () => {
    expect(staffRemoveTool.annotations).toMatchObject({ destructive: true });
    expect(Buffer.byteLength(staffRemoveTool.description, 'utf8')).toBeLessThan(1500);
  });
});
