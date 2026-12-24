/**
 * "Require a git account" on General settings: owner-gated like every save
 * there, takes nothing from the body, and hands the change to the service,
 * which records it.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  requestImpersonator: vi.fn(),
  assertClassroomAccess: vi.fn(),
  requireGitForStudents: vi.fn(),
}));

vi.mock('@classmoji/auth/request-impersonator', () => ({
  requestImpersonator: (...a: unknown[]) => mocks.requestImpersonator(...a),
}));
vi.mock('~/utils/helpers', () => ({
  assertClassroomAccess: (...a: unknown[]) => mocks.assertClassroomAccess(...a),
  assertClassroomMutationAllowed: vi.fn(),
}));
vi.mock('@classmoji/services', () => ({
  ClassroomSettingsValidationError: class extends Error {},
  ClassmojiService: {
    classroom: { requireGitForStudents: (...a: unknown[]) => mocks.requireGitForStudents(...a) },
  },
}));
vi.mock('~/components', () => ({ SettingSection: () => null }));
vi.mock('~/hooks', () => ({ useGlobalFetcher: () => ({ fetcher: null }) }));

const { action } = await import('../route');

const post = () =>
  action({
    params: { class: 'cs52' },
    request: new Request('http://x/admin/cs52/settings/general?/requireStudentGit', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ classroom_id: 'other-class', students_use_git: false }),
    }),
  } as never) as Promise<{ success?: string; error?: string }>;

beforeEach(() => {
  vi.clearAllMocks();
  mocks.requestImpersonator.mockResolvedValue(null);
  mocks.assertClassroomAccess.mockResolvedValue({
    userId: 'owner-1',
    classroom: { id: 'class-1', status: 'ACTIVE' },
    membership: { role: 'OWNER' },
  });
});

describe('requireStudentGit', () => {
  it("changes the gate's classroom, whatever the body names, for the owner as actor", async () => {
    mocks.requireGitForStudents.mockResolvedValue({ changed: true, studentsReset: 3 });

    expect((await post()).success).toBe('Students now need a git account');
    expect(mocks.assertClassroomAccess).toHaveBeenCalledWith(
      expect.objectContaining({ allowedRoles: ['OWNER'] })
    );
    expect(mocks.requireGitForStudents).toHaveBeenCalledExactlyOnceWith('class-1', {
      userId: 'owner-1',
      role: 'OWNER',
      tool: 'web:settings.general.student_git',
      impersonatedBy: null,
    });
  });

  it('says why a class linked to an LMS course is refused', async () => {
    mocks.requireGitForStudents.mockResolvedValue({
      changed: false,
      refused: 'lms_linked',
      studentsReset: 0,
    });

    const answer = await post();
    expect(answer.success).toBeUndefined();
    expect(answer.error).toMatch(/linked to an LMS course.*Unlink the course first/);
  });

  it('says why a class with students who have only an LMS account is refused', async () => {
    mocks.requireGitForStudents.mockResolvedValue({
      changed: false,
      refused: 'launch_only_students',
      studentsReset: 0,
    });

    const answer = await post();
    expect(answer.success).toBeUndefined();
    expect(answer.error).toMatch(/only an LMS account.*Remove them on the Students page/);
  });

  it('says so when the class already requires one', async () => {
    mocks.requireGitForStudents.mockResolvedValue({ changed: false, studentsReset: 0 });

    expect((await post()).error).toBe('Students of this class already need a git account.');
  });

  it('runs nothing for anyone the gate refuses', async () => {
    mocks.assertClassroomAccess.mockRejectedValue(new Response(null, { status: 403 }));

    await expect(post()).rejects.toBeInstanceOf(Response);
    expect(mocks.requireGitForStudents).not.toHaveBeenCalled();
  });
});
