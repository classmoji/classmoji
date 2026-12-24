/**
 * Unit tests for roster_add_student / roster_remove_student.
 *
 * Security focus: add never trusts a request classroom_id (uses ctx); remove
 * resolves the target from the DB and builds the removal-task payload ENTIRELY
 * server-side (closing the web route's client-supplied `data.user` hole), and
 * refuses unknown / cross-classroom / non-student targets with scopedNotFound.
 * Add hands the roster service its actor, which writes the row; remove writes
 * the request row itself and carries its actor in the run payload, for the
 * completion row the run writes (both pinned in @classmoji/services'
 * peopleAudit integration test).
 * @classmoji/tasks and @trigger.dev/sdk are mocked — no real emails or GitHub.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ToolContext } from '../../mcp/registry.ts';

const mocks = vi.hoisted(() => ({
  addStudents: vi.fn(),
  findByGitUsername: vi.fn(),
  userFindUnique: vi.fn(),
  findByClassroomAndUser: vi.fn(),
  classroomFindById: vi.fn(),
  auditCreate: vi.fn(),
  batchTrigger: vi.fn(),
  taskTrigger: vi.fn(),
  writeBlockForRemoval: vi.fn(),
  recordBlockWrite: vi.fn(),
  hasCourseLink: vi.fn(async (_classroomId: string) => false),
}));

// The payload builder is pure and has no dependencies, so the REAL one is used
// here (via its own subpath) rather than a stub — what this file pins is that
// the task payload is the narrowed one.
const { buildRemoveUserPayload } = await import('@classmoji/services/remove-user-payload');
const { StudentRemovalRefusal } = await import('@classmoji/services/lti-block');

vi.mock('@classmoji/services/lti-gradebook', () => ({
  hasCourseLink: (id: string) => mocks.hasCourseLink(id),
}));

vi.mock('@classmoji/services', () => ({
  ClassmojiService: {
    roster: { addStudents: (...a: unknown[]) => mocks.addStudents(...a) },
    ltiBlock: {
      writeBlockForRemoval: (...a: unknown[]) => mocks.writeBlockForRemoval(...a),
      recordBlockWrite: (...a: unknown[]) => mocks.recordBlockWrite(...a),
      StudentRemovalRefusal,
    },
    user: { findByGitUsername: (...a: unknown[]) => mocks.findByGitUsername(...a) },
    classroomMembership: {
      findByClassroomAndUser: (...a: unknown[]) => mocks.findByClassroomAndUser(...a),
    },
    classroom: { findById: (...a: unknown[]) => mocks.classroomFindById(...a) },
    audit: {
      create: (...a: unknown[]) => mocks.auditCreate(...a),
      record: (row: unknown) =>
        import('../../__tests__/support/auditRecord.ts').then(m =>
          m.recordThrough(r => mocks.auditCreate(r))(row)
        ),
    },
  },
  buildRemoveUserPayload,
}));

// The removal reads the target's git identity (their Github account username).
vi.mock('@classmoji/database', async () => ({
  ...(await vi.importActual<typeof import('@classmoji/database/gitIdentity')>(
    '@classmoji/database/gitIdentity'
  )),
  default: () => ({ user: { findUnique: (...a: unknown[]) => mocks.userFindUnique(...a) } }),
}));

vi.mock('@classmoji/tasks', () => ({
  default: { sendBatchEmailTask: { trigger: (...a: unknown[]) => mocks.batchTrigger(...a) } },
}));

vi.mock('@trigger.dev/sdk', () => ({
  tasks: { trigger: (...a: unknown[]) => mocks.taskTrigger(...a) },
}));

const { rosterAddStudentTool, rosterRemoveStudentTool, REMOVAL_TRIGGER_TIMEOUT_MS } =
  await import('../roster.ts');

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
const WRITTEN = { written: 1, missed: 0 };

function parse(result: { content: Array<{ text: string }> }) {
  return JSON.parse(result.content[0].text);
}

beforeEach(() => {
  for (const m of Object.values(mocks)) m.mockReset();
  mocks.auditCreate.mockResolvedValue(undefined);
  mocks.taskTrigger.mockResolvedValue({ id: 'run-1' });
  mocks.batchTrigger.mockResolvedValue(undefined);
  mocks.writeBlockForRemoval.mockResolvedValue({ written: 1, keys: 0 });
  mocks.recordBlockWrite.mockResolvedValue({ written: 1, missed: 0 });
});

describe('roster_add_student', () => {
  const ARGS = {
    classroom: 'org/w26',
    students: [{ email: 'a@x.edu', name: 'A' }, { email: 'b@x.edu' }],
  };

  it('adds via the service using ctx classroomId and triggers the returned emails', async () => {
    mocks.addStudents.mockResolvedValue({
      addedExistingUsers: 1,
      invitedNewUsers: 1,
      alreadyEnrolled: [],
      invalid: [],
      emails: [{ payload: { to: 'a@x.edu', template: { id: 'roster-added', variables: {} } } }],
      activations: [],
      audit: WRITTEN,
    });

    const payload = parse(await rosterAddStudentTool.handler(ARGS, CTX));
    expect(payload).toMatchObject({ added: 1, invited: 1, total: 2 });

    // classroomId comes from ctx, never from args.
    expect(mocks.addStudents).toHaveBeenCalledWith({
      classroomId: 'class-1',
      students: ARGS.students,
      signInvite: expect.any(Function),
      // The service records the add for the caller.
      actor: ACTOR('roster_add_student'),
    });
    // One batched request for the whole roster, not one per recipient.
    expect(mocks.batchTrigger).toHaveBeenCalledTimes(1);
    expect(mocks.batchTrigger).toHaveBeenCalledWith({
      emails: [{ to: 'a@x.edu', template: { id: 'roster-added', variables: {} } }],
    });
    // The tool writes no row of its own.
    expect(mocks.auditCreate).not.toHaveBeenCalled();
  });

  it('does not batch-trigger when the service returns no emails', async () => {
    mocks.addStudents.mockResolvedValue({
      addedExistingUsers: 0,
      invitedNewUsers: 0,
      alreadyEnrolled: [],
      invalid: [],
      emails: [],
      activations: [],
      audit: WRITTEN,
    });
    await rosterAddStudentTool.handler(ARGS, CTX);
    expect(mocks.batchTrigger).not.toHaveBeenCalled();
  });

  it('audits the mutation even if the email trigger fails afterwards', async () => {
    mocks.addStudents.mockResolvedValue({
      addedExistingUsers: 1,
      invitedNewUsers: 0,
      alreadyEnrolled: [],
      invalid: [],
      emails: [{ payload: { to: 'a@x.edu', template: { id: 'roster-added', variables: {} } } }],
      activations: [],
      audit: WRITTEN,
    });
    mocks.batchTrigger.mockRejectedValue(new Error('trigger down'));

    await expect(rosterAddStudentTool.handler(ARGS, CTX)).rejects.toThrow('trigger down');
    // The service wrote its row before it returned, so BEFORE the failing
    // email send — the mutation is not stranded.
    expect(mocks.addStudents.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.batchTrigger.mock.invocationCallOrder[0]
    );
  });

  it('reports students already in the class separately from added and invited', async () => {
    mocks.addStudents.mockResolvedValue({
      addedExistingUsers: 0,
      invitedNewUsers: 1,
      alreadyEnrolled: ['a@x.edu'],
      invalid: [],
      emails: [{ payload: { to: 'b@x.edu', template: { id: 'roster-invited', variables: {} } } }],
      activations: [],
      audit: WRITTEN,
    });

    const payload = parse(await rosterAddStudentTool.handler(ARGS, CTX));
    expect(payload).toEqual({
      success: true,
      added: 0,
      invited: 1,
      already_enrolled: ['a@x.edu'],
      invalid: [],
      total: 2,
    });
    // Only the invitee is emailed.
    expect(mocks.batchTrigger).toHaveBeenCalledWith({
      emails: [{ to: 'b@x.edu', template: { id: 'roster-invited', variables: {} } }],
    });
  });

  it("refuses an address Resend would reject, by the web form's rule", async () => {
    // One such `to` fails the whole invitation batch. zod's own email format
    // is a different rule; the tool uses the shared one.
    const { students } = rosterAddStudentTool.inputSchema as unknown as {
      students: {
        element: {
          shape: { email: { safeParse: (v: string) => { success: boolean; data?: string } } };
        };
      };
    };
    const { email } = students.element.shape;
    expect(email.safeParse('krishna@gmail.co.').success).toBe(false);
    expect(email.safeParse(' jane@school.edu ').data).toBe('jane@school.edu');
  });

  it('answers a launch-only account as invalid_params, sending nothing', async () => {
    const { LaunchOnlyRefusal } = await import('@classmoji/services/launch-only');
    mocks.addStudents.mockRejectedValue(new LaunchOnlyRefusal());

    await expect(rosterAddStudentTool.handler(ARGS, CTX)).rejects.toMatchObject({
      kind: 'invalid_params',
      code: 'LAUNCH_ONLY',
    });
    expect(mocks.batchTrigger).not.toHaveBeenCalled();
    expect(mocks.auditCreate).not.toHaveBeenCalled();
  });

  it('writes no audit row and sends nothing when the roster write fails', async () => {
    mocks.addStudents.mockRejectedValue(new Error('invite write failed'));
    await expect(rosterAddStudentTool.handler(ARGS, CTX)).rejects.toThrow('invite write failed');
    expect(mocks.auditCreate).not.toHaveBeenCalled();
    expect(mocks.batchTrigger).not.toHaveBeenCalled();
  });
});

describe('roster_remove_student', () => {
  const ARGS = { classroom: 'org/w26', student_login: 'alice', confirm: true as const };

  beforeEach(() => {
    mocks.classroomFindById.mockResolvedValue({
      id: 'class-1',
      slug: 'w26',
      git_organization: { id: 'gorg-1', login: 'myorg', provider: 'GITHUB' },
    });
    mocks.userFindUnique.mockResolvedValue({
      accounts: [{ provider_id: 'github', account_id: '1', username: 'alice' }],
    });
  });

  it('builds the removal payload from DB records (not client input) and fires the task', async () => {
    mocks.findByGitUsername.mockResolvedValue({ id: 'stu-1', login: 'alice' });
    mocks.findByClassroomAndUser.mockResolvedValue({
      has_accepted_invite: true,
      user: { id: 'stu-1', login: 'alice', name: 'Alice' },
    });

    const payload = parse(await rosterRemoveStudentTool.handler(ARGS, CTX));
    expect(payload).toMatchObject({ success: true, queued: true, login: 'alice' });

    // S1 membership lookup scoped to the ctx classroom + STUDENT role.
    expect(mocks.findByClassroomAndUser).toHaveBeenCalledWith('class-1', 'stu-1', 'STUDENT');

    // The task payload is built entirely server-side.
    const arg = mocks.taskTrigger.mock.calls[0] as [string, { payload: Record<string, unknown> }];
    expect(arg[0]).toBe('remove_user_from_organization');
    expect(arg[1].payload).toMatchObject({
      user: { id: 'stu-1', login: 'alice', has_accepted_invite: true },
      role: 'STUDENT',
    });
    // The classroom id/slug and the git-org fields the provider factory needs.
    expect(arg[1].payload.classroom).toEqual({ id: 'class-1', slug: 'w26' });
    // Who the run records the completed removal for: the caller (no admin
    // outside View as).
    expect(arg[1].payload.auditActor).toEqual({
      userId: 'owner-1',
      role: 'OWNER',
      tool: 'roster_remove_student',
      clientId: 'c',
      via: 'mcp',
    });

    const audit = mocks.auditCreate.mock.calls[0][0] as { action: string; data: { login: string } };
    expect(audit.action).toBe('DELETE');
    expect(audit.data.login).toBe('alice');
  });

  it('records the removal as requested, not done: the task removes the membership later', async () => {
    mocks.findByGitUsername.mockResolvedValue({ id: 'stu-1', login: 'alice' });
    mocks.findByClassroomAndUser.mockResolvedValue({
      has_accepted_invite: true,
      user: { id: 'stu-1', login: 'alice', name: 'Alice' },
    });
    mocks.taskTrigger.mockResolvedValue({ id: 'run-1' });
    mocks.auditCreate.mockResolvedValue({ id: 'audit-1' });

    const payload = parse(await rosterRemoveStudentTool.handler(ARGS, CTX));

    expect(payload).toMatchObject({ success: true, queued: true });
    expect(mocks.auditCreate).toHaveBeenCalledTimes(1);
    expect(mocks.taskTrigger).toHaveBeenCalledTimes(1);
    // The row is written once the run was accepted, and records the request,
    // not the removal (the run is not waited for).
    expect(mocks.auditCreate.mock.invocationCallOrder[0]).toBeGreaterThan(
      mocks.taskTrigger.mock.invocationCallOrder[0]
    );
    expect(mocks.auditCreate.mock.calls[0][0]).toMatchObject({
      resource_type: 'STUDENT_ROSTER',
      resource_id: 'stu-1',
      action: 'DELETE',
      data: { tool: 'roster_remove_student', user_id: 'stu-1', removal: 'requested' },
    });
  });

  const enrolled = () => {
    mocks.findByGitUsername.mockResolvedValue({ id: 'stu-1', login: 'alice' });
    mocks.findByClassroomAndUser.mockResolvedValue({
      id: 'm-stu-1',
      has_accepted_invite: true,
      user: { id: 'stu-1', login: 'alice', name: 'Alice' },
    });
  };

  it('triggers once (no SDK retries), keyed to the membership', async () => {
    enrolled();
    mocks.taskTrigger.mockResolvedValue({ id: 'run-1' });

    await rosterRemoveStudentTool.handler(ARGS, CTX);

    const [, , options, requestOptions] = mocks.taskTrigger.mock.calls[0];
    expect(options).toEqual({
      idempotencyKey: 'roster-remove-student:class-1:m-stu-1',
      idempotencyKeyTTL: '2m',
    });
    expect(requestOptions).toEqual({ retry: { maxAttempts: 1 } });
  });

  it('speaks of the LMS course only in a class linked to one', async () => {
    enrolled();
    const plain = JSON.stringify(await rosterRemoveStudentTool.handler(ARGS, CTX));
    expect(plain).toContain('Their account is blocked until roster_block_lift');
    expect(plain).not.toContain('LMS');
    expect(plain).toContain('While the class invite link is on, they could join again');
    mocks.hasCourseLink.mockResolvedValueOnce(true);
    const linked = JSON.stringify(await rosterRemoveStudentTool.handler(ARGS, CTX));
    expect(linked).toContain('remove them there too');
    expect(linked).not.toContain('invite link');
    expect(mocks.hasCourseLink).toHaveBeenLastCalledWith('class-1');
  });

  it('a trigger that fails: an error saying nothing was started, and no row', async () => {
    enrolled();
    mocks.taskTrigger.mockRejectedValue(new Error('Trigger.dev unavailable'));
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});

    try {
      // A definite rejection: nothing was started, and it says so.
      await expect(rosterRemoveStudentTool.handler(ARGS, CTX)).rejects.toMatchObject({
        kind: 'internal',
        message:
          'The removal was not started: the background job service did not accept it. The ' +
          'student is still enrolled, and their account and any LMS login linked to it here ' +
          'are blocked until roster_block_lift lets them back in. Call ' +
          'roster_remove_student again; a repeat starts at most one removal.',
      });
      expect(mocks.auditCreate).not.toHaveBeenCalled();
      // The block it wrote stays, and is on record (the service's row).
      expect(mocks.recordBlockWrite).toHaveBeenCalledWith(
        expect.objectContaining({ tool: 'roster_remove_student' }),
        { classroomId: 'class-1', userId: 'stu-1', rows: 1 }
      );
      expect(logged).toHaveBeenCalledWith(
        '[mcp] remove_user_from_organization trigger failed:',
        expect.any(Error)
      );
    } finally {
      logged.mockRestore();
    }
  });

  it('a trigger that does not answer in time says the removal may have started, and writes no row', async () => {
    enrolled();
    mocks.taskTrigger.mockImplementation(() => new Promise(() => {}));
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.useFakeTimers();
    try {
      const pending = rosterRemoveStudentTool.handler(ARGS, CTX);
      const settled = expect(pending).rejects.toMatchObject({
        kind: 'internal',
        message:
          'The background job service did not answer in time, so the removal may or may not ' +
          'have started. Either way, their account and any LMS login linked to it here are ' +
          'blocked until roster_block_lift lets them back in. Check get_roster in a minute; ' +
          'calling roster_remove_student again within two minutes will not start a second ' +
          'removal.',
      });
      await vi.advanceTimersByTimeAsync(REMOVAL_TRIGGER_TIMEOUT_MS);
      await settled;
      expect(mocks.auditCreate).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
      logged.mockRestore();
    }
  });

  it('a trigger that does not answer in time fails within the budget; a retry within the key gets the same run', async () => {
    enrolled();
    // Trigger.dev as the idempotency key makes it: one run per key. The first
    // request reaches it but its answer never comes back in time.
    const runs = new Map<string, string>();
    let calls = 0;
    mocks.taskTrigger.mockImplementation(
      (_id: string, _payload: unknown, options: { idempotencyKey: string }) => {
        if (!runs.has(options.idempotencyKey)) {
          runs.set(options.idempotencyKey, `run-${runs.size + 1}`);
        }
        const run = { id: runs.get(options.idempotencyKey) };
        return ++calls === 1 ? new Promise(() => {}) : Promise.resolve(run);
      }
    );
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.useFakeTimers();
    try {
      const first = rosterRemoveStudentTool.handler(ARGS, CTX);
      const settled = expect(first).rejects.toMatchObject({
        kind: 'internal',
        message: expect.stringMatching(/^The background job service did not answer in time/),
      });
      await vi.advanceTimersByTimeAsync(REMOVAL_TRIGGER_TIMEOUT_MS);
      await settled;
      expect(mocks.auditCreate).not.toHaveBeenCalled();

      const retry = parse(await rosterRemoveStudentTool.handler(ARGS, CTX));
      expect(retry).toMatchObject({ success: true, queued: true });
      expect(mocks.taskTrigger).toHaveBeenCalledTimes(2);
      // Exactly one removal run, and one request row (the retry's).
      expect([...runs.values()]).toEqual(['run-1']);
      expect(mocks.auditCreate).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
      logged.mockRestore();
    }
  });

  it('sends the task only the fields it reads', async () => {
    // classroom.findById returns the classroom WITH its settings row and its
    // git organization. The task reads the classroom id/slug and the git-org
    // fields the provider factory resolves; run payloads are stored and
    // rendered by the task runner, so nothing else travels with them.
    mocks.classroomFindById.mockResolvedValue({
      id: 'class-1',
      slug: 'w26',
      git_organization: {
        id: 'gorg-1',
        login: 'myorg',
        provider: 'GITHUB',
        access_token: 'glpat-secret',
      },
      settings: { openai_api_key: 'sk-secret', anthropic_api_key: 'sk-ant-secret' },
    });
    mocks.findByGitUsername.mockResolvedValue({ id: 'stu-1', login: 'alice' });
    mocks.findByClassroomAndUser.mockResolvedValue({
      has_accepted_invite: true,
      user: { id: 'stu-1', login: 'alice', name: 'Alice' },
    });

    await rosterRemoveStudentTool.handler(ARGS, CTX);

    const [, { payload }] = mocks.taskTrigger.mock.calls[0] as [
      string,
      { payload: Record<string, unknown> },
    ];
    expect(Object.keys(payload).sort()).toEqual([
      'actorUserId',
      'auditActor',
      'classroom',
      'gitOrganization',
      'role',
      'user',
    ]);
    expect(Object.keys(payload.gitOrganization as object).sort()).toEqual([
      'base_url',
      'github_installation_id',
      'gitlab_connection_id',
      'gitlab_instance_id',
      'id',
      'login',
      'provider',
      'provider_id',
    ]);
    expect(JSON.stringify(payload)).not.toMatch(/secret/);
  });

  it('refuses an unknown login (scopedNotFound) and never fires the task', async () => {
    mocks.findByGitUsername.mockResolvedValue(null);
    await expect(rosterRemoveStudentTool.handler(ARGS, CTX)).rejects.toMatchObject({
      kind: 'not_found',
    });
    expect(mocks.taskTrigger).not.toHaveBeenCalled();
  });

  it('refuses a user who is not a STUDENT in this classroom (S1) and never fires', async () => {
    mocks.findByGitUsername.mockResolvedValue({ id: 'stu-1', login: 'alice' });
    mocks.findByClassroomAndUser.mockResolvedValue(null); // not a member here
    await expect(rosterRemoveStudentTool.handler(ARGS, CTX)).rejects.toMatchObject({
      kind: 'not_found',
    });
    expect(mocks.taskTrigger).not.toHaveBeenCalled();
    expect(mocks.auditCreate).not.toHaveBeenCalled();
  });

  it('requires student_login or user_id', async () => {
    await expect(
      rosterRemoveStudentTool.handler({ classroom: 'org/w26', confirm: true }, CTX)
    ).rejects.toMatchObject({ kind: 'invalid_params' });
  });
});

describe('roster_remove_student — the removal block', () => {
  const ARGS = {
    classroom: 'org/w26',
    user_id: '11111111-1111-4111-8111-111111111111',
    confirm: true as const,
  };

  beforeEach(() => {
    mocks.classroomFindById.mockResolvedValue({
      id: 'class-1',
      slug: 'w26',
      git_organization: { id: 'gorg-1', login: 'myorg', provider: 'GITHUB' },
    });
    mocks.userFindUnique.mockResolvedValue({ accounts: [] });
    mocks.findByClassroomAndUser.mockResolvedValue({
      id: 'm-stu-1',
      has_accepted_invite: true,
      user: { id: 'stu-1', login: 'alice', name: 'Alice' },
    });
  });

  it('writes the block for the resolved student, in the ctx classroom, before the run', async () => {
    await rosterRemoveStudentTool.handler(ARGS, CTX);

    expect(mocks.writeBlockForRemoval).toHaveBeenCalledWith(expect.anything(), {
      classroomId: 'class-1',
      userId: 'stu-1',
      writtenBy: 'owner-1',
    });
    expect(mocks.writeBlockForRemoval.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.taskTrigger.mock.invocationCallOrder[0]
    );
    // The block is recorded before the run is asked for.
    expect(mocks.recordBlockWrite.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.taskTrigger.mock.invocationCallOrder[0]
    );
    // The request row counts the rows it wrote.
    expect(mocks.auditCreate.mock.calls[0][0]).toMatchObject({
      data: { removal: 'requested', launch_block_rows: 1 },
    });
  });

  it('removes only the STUDENT row of a member of the teaching team; the block waits on their role', async () => {
    mocks.writeBlockForRemoval.mockResolvedValue({ written: 1, keys: 0, staff: true });
    const result = await rosterRemoveStudentTool.handler(ARGS, CTX);
    expect(mocks.taskTrigger).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(mocks.taskTrigger.mock.calls[0])).toContain('"role":"STUDENT"');
    expect(mocks.auditCreate.mock.calls[0][0]).toMatchObject({
      data: { removal: 'requested', launch_block_rows: 1 },
    });
    expect(JSON.stringify(result)).toContain('They are on the teaching team: that role stays');

    // A trigger that fails leaves the STUDENT row and the waiting block: it says so.
    mocks.taskTrigger.mockRejectedValueOnce(new Error('Trigger.dev unavailable'));
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await expect(rosterRemoveStudentTool.handler(ARGS, CTX)).rejects.toMatchObject({
      kind: 'internal',
      message: expect.stringContaining(
        'Their teaching-team role stays; once it goes, they cannot join as a student again ' +
          'until roster_block_lift lets them back in.'
      ),
    });

    // A trigger that does not answer in time: the block is written either way, and it says so.
    mocks.taskTrigger.mockImplementationOnce(() => new Promise(() => {}));
    vi.useFakeTimers();
    try {
      const pending = rosterRemoveStudentTool.handler(ARGS, CTX);
      const settled = expect(pending).rejects.toMatchObject({
        kind: 'internal',
        message:
          'The background job service did not answer in time, so the removal may or may not ' +
          'have started. Their teaching-team role stays; once it goes, they cannot join as a ' +
          'student again until roster_block_lift lets them back in. Check get_roster in a ' +
          'minute; calling roster_remove_student again within two minutes will not start a ' +
          'second removal.',
      });
      await vi.advanceTimersByTimeAsync(REMOVAL_TRIGGER_TIMEOUT_MS);
      await settled;
    } finally {
      vi.useRealTimers();
    }
  });

  it('the block write refusing the owner’s student view: invalid_params, no run, no row', async () => {
    mocks.writeBlockForRemoval.mockRejectedValue(new StudentRemovalRefusal('test_student'));
    await expect(rosterRemoveStudentTool.handler(ARGS, CTX)).rejects.toMatchObject({
      kind: 'invalid_params',
      code: 'TEST_STUDENT',
      message: expect.stringMatching(/student view/),
    });
    expect(mocks.taskTrigger).not.toHaveBeenCalled();
    expect(mocks.recordBlockWrite).not.toHaveBeenCalled();
    expect(mocks.auditCreate).not.toHaveBeenCalled();
  });

  it('starts no removal and writes no row when the block cannot be written', async () => {
    mocks.writeBlockForRemoval.mockRejectedValue(new Error('db down'));
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await expect(rosterRemoveStudentTool.handler(ARGS, CTX)).rejects.toMatchObject({
        kind: 'internal',
        message:
          'The removal was not started: it could not be saved. Nothing was changed and the ' +
          'student is still enrolled. Call roster_remove_student again.',
      });
    } finally {
      logged.mockRestore();
    }
    expect(mocks.taskTrigger).not.toHaveBeenCalled();
    expect(mocks.auditCreate).not.toHaveBeenCalled();
    expect(mocks.recordBlockWrite).not.toHaveBeenCalled();
  });
});
