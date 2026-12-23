/**
 * Unit tests for staff.updateStaff / removeStaff — the teaching-staff logic
 * shared by the web admin.$class.staff action and the MCP staff tools, both of
 * which span ASSISTANT / TEACHER / OWNER. Prisma, the sibling services and
 * Trigger.dev are mocked; the tests pin that every mutation is scoped to the
 * requested role so a multi-role user keeps their other rows, and that
 * removing the last owner is refused BEFORE anything is queued. Invitations
 * run against a real database in staffInvites.integration.test.ts.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

const userFindFirst = vi.fn();
const classroomFindUnique = vi.fn();
const membershipCount = vi.fn();
const membershipFindFirst = vi.fn();
vi.mock('@classmoji/database', async () => ({
  ...(await vi.importActual<typeof import('@classmoji/database/gitIdentity')>(
    '@classmoji/database/gitIdentity'
  )),

  default: () => ({
    user: {
      findFirst: (...a: unknown[]) => userFindFirst(...a),
    },
    classroom: { findUnique: (...a: unknown[]) => classroomFindUnique(...a) },
    classroomMembership: {
      count: (...a: unknown[]) => membershipCount(...a),
      findFirst: (...a: unknown[]) => membershipFindFirst(...a),
    },
  }),
}));

vi.mock('../../git/index.ts', () => ({ getGitProvider: () => ({}) }));

const classroomFindById = vi.fn();
vi.mock('../classroom.service.ts', () => ({
  findById: (...a: unknown[]) => classroomFindById(...a),
}));

const findByClassroomAndUser = vi.fn();
const updateById = vi.fn();
vi.mock('../classroomMembership.service.ts', () => ({
  findByClassroomAndUser: (...a: unknown[]) => findByClassroomAndUser(...a),
  updateById: (...a: unknown[]) => updateById(...a),
}));

const triggerTask = vi.fn();
vi.mock('@trigger.dev/sdk', () => ({
  tasks: { trigger: (...a: unknown[]) => triggerTask(...a) },
}));

const reportErrorMock = vi.fn();
vi.mock('@classmoji/utils/error-report', async importOriginal => ({
  ...(await importOriginal<typeof import('@classmoji/utils/error-report')>()),
  reportError: (...a: unknown[]) => reportErrorMock(...a),
}));

// Rows the service records for an actor land here instead of the database.
const auditCreate = vi.fn();
vi.mock('../audit.service.ts', async importOriginal => {
  const original = await importOriginal<typeof import('../audit.service.ts')>();
  return {
    ...original,
    recordForActor: (
      actor: Parameters<typeof original.recordForActor>[0],
      row: Parameters<typeof original.recordForActor>[1]
    ) => original.recordForActorWith(r => auditCreate(r), actor, row),
  };
});

const staff = await import('../staff.service.ts');

const CLASSROOM = {
  id: 'class-1',
  slug: 'cs1-25f',
  git_organization: { id: 'org-1', login: 'cs1-org', provider: 'GITHUB' },
};

/** The case-insensitive Github username filter staff lookups use. */
const usernameWhere = (username: string) => ({
  accounts: {
    some: { provider_id: 'github', username: { equals: username, mode: 'insensitive' } },
  },
});

beforeEach(() => {
  vi.clearAllMocks();
  classroomFindById.mockResolvedValue(CLASSROOM);
  userFindFirst.mockResolvedValue(null);
  classroomFindUnique.mockResolvedValue({ git_organization: CLASSROOM.git_organization });
  triggerTask.mockResolvedValue({ id: 'run-1' });
  updateById.mockImplementation(async (id: string, data: object) => ({
    id,
    user_id: 'u-1',
    ...data,
  }));
  membershipCount.mockResolvedValue(2);
  // The owner row being removed, for the last-owner rule.
  membershipFindFirst.mockResolvedValue({ id: 'm-owner', has_accepted_invite: true });
});

describe('staff.updateStaff', () => {
  it.each(['ASSISTANT', 'TEACHER'] as const)(
    'updates the %s membership row specifically',
    async role => {
      userFindFirst.mockResolvedValue({ id: 'u-1', login: 'ada' });
      findByClassroomAndUser.mockResolvedValue({ id: 'm-1', role });

      await staff.updateStaff({
        actor: null,
        classroomId: 'class-1',
        login: 'ada',
        role,
        isGrader: true,
      });

      // Role-scoped lookup — a multi-role user must not have another row updated.
      expect(findByClassroomAndUser).toHaveBeenCalledWith('class-1', 'u-1', role);
      expect(updateById).toHaveBeenCalledWith('m-1', { is_grader: true });
    }
  );

  it('leaves a flag already at that value as it is, and reports no change', async () => {
    userFindFirst.mockResolvedValue({ id: 'u-1', login: 'ada' });
    findByClassroomAndUser.mockResolvedValue({ id: 'm-1', role: 'ASSISTANT', is_grader: true });

    const result = await staff.updateStaff({
      actor: null,
      classroomId: 'class-1',
      login: 'ada',
      role: 'ASSISTANT',
      isGrader: true,
    });

    expect(updateById).not.toHaveBeenCalled();
    expect(result).toMatchObject({ changed: false, audit: { written: 0, missed: 0 } });
  });

  it('refuses is_grader on an OWNER membership before touching anything', async () => {
    // is_grader is a grading-pool flag; the RANDOM pool draws from ASSISTANT +
    // TEACHER only, so setting it on an OWNER row would set a flag nothing reads.
    await expect(
      staff.updateStaff({
        actor: null,
        classroomId: 'class-1',
        login: 'ada',
        role: 'OWNER',
        isGrader: true,
      })
    ).rejects.toMatchObject({ code: 'grader_flag_invalid' });
    expect(userFindFirst).not.toHaveBeenCalled();
    expect(updateById).not.toHaveBeenCalled();
  });

  it('throws staff_not_found when the user holds no membership at that role here', async () => {
    userFindFirst.mockResolvedValue({ id: 'u-1', login: 'ada' });
    findByClassroomAndUser.mockResolvedValue(null);

    await expect(
      staff.updateStaff({
        actor: null,
        classroomId: 'class-1',
        login: 'ada',
        role: 'ASSISTANT',
        isGrader: true,
      })
    ).rejects.toMatchObject({ code: 'staff_not_found' });
    expect(updateById).not.toHaveBeenCalled();
  });

  it('resolves the login case-insensitively, as the provider does', async () => {
    // Accounts hold the canonical casing the provider returns, which is often
    // not what the caller typed, so 'ada' has to find the row stored as 'Ada'.
    userFindFirst.mockResolvedValue({ id: 'u-1', login: 'Ada' });
    findByClassroomAndUser.mockResolvedValue({ id: 'm-1', role: 'ASSISTANT' });

    await staff.updateStaff({
      actor: null,
      classroomId: 'class-1',
      login: '@ada',
      role: 'ASSISTANT',
      isGrader: true,
    });

    expect(userFindFirst.mock.calls[0][0].where).toEqual(usernameWhere('ada'));
    expect(updateById).toHaveBeenCalledWith('m-1', { is_grader: true });
  });
});

describe('staff.removeStaff', () => {
  it.each(['ASSISTANT', 'TEACHER'] as const)(
    'builds the %s task payload from DB records and returns the run handle',
    async role => {
      userFindFirst.mockResolvedValue({ id: 'u-1', login: 'ada' });
      findByClassroomAndUser.mockResolvedValue({ id: 'm-1', has_accepted_invite: true });

      const result = await staff.removeStaff({
        actor: null,
        classroomId: 'class-1',
        login: 'ada',
        role,
      });

      expect(triggerTask).toHaveBeenCalledWith('remove_user_from_organization', {
        payload: {
          // has_accepted_invite comes from the MEMBERSHIP, not the user record.
          user: { id: 'u-1', login: 'ada', has_accepted_invite: true },
          // Field by field: the classroom id and slug the task needs for the
          // team name and the membership delete, and the git-org fields the
          // provider factory resolves — not the loaded records themselves.
          gitOrganization: {
            id: 'org-1',
            login: 'cs1-org',
            provider: 'GITHUB',
            github_installation_id: null,
            base_url: null,
            gitlab_connection_id: null,
            gitlab_instance_id: null,
            provider_id: null,
          },
          classroom: { id: 'class-1', slug: 'cs1-25f' },
          role,
          actorUserId: null,
        },
      });
      expect(result).toEqual({ userId: 'u-1', login: 'ada', role, runId: 'run-1' });
      // Only OWNER removals need the owner-count guard.
      expect(membershipCount).not.toHaveBeenCalled();
    }
  );

  it.each(['ASSISTANT', 'TEACHER', 'OWNER'] as const)(
    'looks the %s membership up at that role specifically',
    async role => {
      userFindFirst.mockResolvedValue({ id: 'u-1', login: 'ada' });
      findByClassroomAndUser.mockResolvedValue({ id: 'm-1', has_accepted_invite: true });

      const result = await staff.removeStaff({
        actor: null,
        classroomId: 'class-1',
        login: 'ada',
        role,
      });

      // Role-scoped: the other roles this user holds here are never the target.
      expect(findByClassroomAndUser).toHaveBeenCalledWith('class-1', 'u-1', role);
      // The role travels through to the task and back to the caller unchanged.
      const { payload } = triggerTask.mock.calls[0][1] as { payload: { role: string } };
      expect(payload.role).toBe(role);
      expect(result.role).toBe(role);
    }
  );

  it('refuses to remove a user who does not hold that role in this classroom', async () => {
    userFindFirst.mockResolvedValue({ id: 'u-1', login: 'ada' });
    findByClassroomAndUser.mockResolvedValue(null);

    await expect(
      staff.removeStaff({ actor: null, classroomId: 'class-1', login: 'ada', role: 'ASSISTANT' })
    ).rejects.toMatchObject({ code: 'staff_not_found' });
    expect(triggerTask).not.toHaveBeenCalled();
  });

  it('resolves the login case-insensitively, as the provider does', async () => {
    userFindFirst.mockResolvedValue({ id: 'u-1', login: 'Ada' });
    findByClassroomAndUser.mockResolvedValue({ id: 'm-1', has_accepted_invite: true });

    await staff.removeStaff({
      actor: null,
      classroomId: 'class-1',
      login: '@ada',
      role: 'ASSISTANT',
    });

    expect(userFindFirst.mock.calls[0][0].where).toEqual(usernameWhere('ada'));
  });

  it('refuses to remove the LAST owner before anything is queued', async () => {
    userFindFirst.mockResolvedValue({ id: 'u-1', login: 'ada' });
    findByClassroomAndUser.mockResolvedValue({ id: 'm-1', has_accepted_invite: true });
    // No OTHER accepted owner: a pending co-owner invitation does not count.
    membershipCount.mockResolvedValue(0);

    await expect(
      staff.removeStaff({ actor: null, classroomId: 'class-1', login: 'ada', role: 'OWNER' })
    ).rejects.toMatchObject({ code: 'last_owner' });

    expect(membershipCount).toHaveBeenCalledWith({
      where: {
        classroom_id: 'class-1',
        role: 'OWNER',
        id: { not: 'm-owner' },
        has_accepted_invite: true,
      },
    });
    // The removal is fire-and-forget, so the guard MUST run before the trigger —
    // otherwise the failure would surface inside the task and the caller would
    // have been told the removal succeeded.
    expect(triggerTask).not.toHaveBeenCalled();
  });

  it("hands the run the owner's actor, so the run records the completed removal", async () => {
    userFindFirst.mockResolvedValue({ id: 'u-1', login: 'ada' });
    findByClassroomAndUser.mockResolvedValue({ id: 'm-1', has_accepted_invite: true });
    const actor = {
      userId: 'owner-1',
      role: 'OWNER' as const,
      tool: 'web:staff.remove',
      impersonatedBy: 'admin-1',
    };

    await staff.removeStaff({ actor, classroomId: 'class-1', login: 'ada', role: 'ASSISTANT' });

    const { payload } = triggerTask.mock.calls[0][1] as { payload: Record<string, unknown> };
    expect(payload.auditActor).toEqual(actor);
    expect(payload.actorUserId).toBe('owner-1');
    expect(payload.impersonatedBy).toBe('admin-1');
  });

  it('sends the task only the fields it reads', async () => {
    // classroom.findById returns the classroom WITH its settings row and its
    // git organization. The task reads the classroom id/slug and the git-org
    // fields the provider factory resolves; run payloads are stored and
    // rendered by the task runner, so nothing else travels with them.
    classroomFindById.mockResolvedValue({
      ...CLASSROOM,
      git_organization: { ...CLASSROOM.git_organization, access_token: 'glpat-secret' },
      settings: {
        openai_api_key: 'sk-secret',
        anthropic_api_key: 'sk-ant-secret',
        llm_model: 'claude',
      },
      tags: [],
    });
    userFindFirst.mockResolvedValue({ id: 'u-1', login: 'ada' });
    findByClassroomAndUser.mockResolvedValue({ id: 'm-1', has_accepted_invite: true });

    await staff.removeStaff({
      actor: null,
      classroomId: 'class-1',
      login: 'ada',
      role: 'ASSISTANT',
    });

    const { payload } = triggerTask.mock.calls[0][1] as { payload: Record<string, unknown> };
    expect(Object.keys(payload).sort()).toEqual([
      'actorUserId',
      'classroom',
      'gitOrganization',
      'role',
      'user',
    ]);
    expect(Object.keys(payload.classroom as object)).toEqual(['id', 'slug']);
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

  it('removes a non-last owner normally', async () => {
    userFindFirst.mockResolvedValue({ id: 'u-1', login: 'ada' });
    findByClassroomAndUser.mockResolvedValue({ id: 'm-1', has_accepted_invite: true });
    membershipCount.mockResolvedValue(2);

    const result = await staff.removeStaff({
      actor: null,
      classroomId: 'class-1',
      login: 'ada',
      role: 'OWNER',
    });

    expect(triggerTask).toHaveBeenCalledWith(
      'remove_user_from_organization',
      expect.objectContaining({ payload: expect.objectContaining({ role: 'OWNER' }) })
    );
    expect(result).toEqual({ userId: 'u-1', login: 'ada', role: 'OWNER', runId: 'run-1' });
  });
});

describe('the staff role is checked at runtime', () => {
  // StaffRole is a TYPE and is gone at runtime, so a caller that is not the MCP
  // schema — a script, a future route — can hand these functions any string.
  // STUDENT memberships belong to the roster service and must not be creatable,
  // flaggable or deletable through this path.
  const notStaff = ['STUDENT', 'owner', ''] as const;

  it.each(notStaff)('updateStaff refuses %s before doing anything', async role => {
    await expect(
      staff.updateStaff({
        actor: null,
        classroomId: 'class-1',
        login: 'ada',
        role: role as never,
        isGrader: true,
      })
    ).rejects.toMatchObject({ code: 'invalid_role' });
    expect(updateById).not.toHaveBeenCalled();
  });

  it.each(notStaff)('removeStaff refuses %s before anything is queued', async role => {
    await expect(
      staff.removeStaff({ actor: null, classroomId: 'class-1', login: 'ada', role: role as never })
    ).rejects.toMatchObject({ code: 'invalid_role' });
    expect(triggerTask).not.toHaveBeenCalled();
  });
});
