/**
 * The student's regrade requests link a repository request to the git host.
 * The table draws that link only when it is given the organization, so a
 * learner with no git account is given none.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const isLaunchOnlyUser = vi.fn();

vi.mock('@classmoji/services/launch-only', () => ({
  isLaunchOnlyUser: (...a: unknown[]) => isLaunchOnlyUser(...a),
}));
vi.mock('@classmoji/services', () => ({
  ClassmojiService: { emojiMapping: { findScaleByClassroomId: async () => ({}) } },
}));
vi.mock('~/utils/helpers', () => ({
  requireStudentAccess: async () => ({
    userId: 'student-1',
    classroom: { id: 'class-1', git_organization: { login: 'test-org' } },
  }),
}));
vi.mock('~/utils/regradeRequestRows.server', () => ({ loadStudentRegradeRows: async () => [] }));
vi.mock('~/components/', () => ({ RegradeRequestsTable: () => null }));

const { loader } = await import('../route.tsx');

const load = () =>
  loader({
    params: { class: 'test-class' },
    request: new Request('http://localhost/student/test-class/regrade-requests'),
  } as unknown as Parameters<typeof loader>[0]);

beforeEach(() => {
  isLaunchOnlyUser.mockReset().mockResolvedValue(false);
});

describe('student regrade requests loader', () => {
  it('names the organization for a student with a git account', async () => {
    expect((await load()).org).toBe('test-org');
  });

  it('names none for a learner without one', async () => {
    isLaunchOnlyUser.mockResolvedValue(true);
    expect((await load()).org).toBeNull();
    expect(isLaunchOnlyUser).toHaveBeenCalledWith('student-1');
  });

  it('reads a failed lookup as a student with a git account', async () => {
    isLaunchOnlyUser.mockRejectedValue(new Error('down'));
    expect((await load()).org).toBe('test-org');
  });
});
