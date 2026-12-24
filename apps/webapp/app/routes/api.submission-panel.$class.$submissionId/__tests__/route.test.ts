/**
 * `/api/submission-panel/:class/:submissionId`: the same submission detail
 * the gradebook's own panel loads (`loadSubmissionPanel`), fetched by the
 * "Regrade requested" drawers on the per-assignment grading page and the
 * grading queue.
 *
 *   - The gate is the teaching team's (OWNER + TEACHER + ASSISTANT), wider
 *     than the gradebook panel's own (OWNER + TEACHER): an assistant reads
 *     it, unlike the gradebook screen itself.
 *   - The submission id comes from the URL, matched against the gated
 *     classroom inside the query: another classroom's id reads as missing.
 *   - `canMutate` is the gate's own answer, not ANDed with View as.
 *   - Each open is one VIEW audit row naming this surface.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  requireClassroomTeachingTeam: vi.fn(),
  recordView: vi.fn(),
  loadSubmissionPanel: vi.fn(),
}));

vi.mock('~/utils/routeAuth.server', () => ({
  requireClassroomTeachingTeam: (...a: unknown[]) => mocks.requireClassroomTeachingTeam(...a),
}));
vi.mock('~/utils/viewAudit.server', () => ({
  recordView: (...a: unknown[]) => mocks.recordView(...a),
}));
vi.mock('~/utils/mutationRefusal.server', () => ({
  canMutate: (classroom: { status?: string }, role?: string) =>
    Boolean(role) && (classroom.status === 'ACTIVE' || role === 'OWNER'),
}));
vi.mock('../../admin.$class.grades.submissions.$submissionId/panel.server', () => ({
  loadSubmissionPanel: (...a: unknown[]) => mocks.loadSubmissionPanel(...a),
}));

const route = await import('../route.ts');

const loaderArgs = (submissionId = 'sub-x', classSlug = 'intro') =>
  ({
    params: { class: classSlug, submissionId },
    request: new Request(`http://localhost/api/submission-panel/${classSlug}/${submissionId}`),
  }) as unknown as Parameters<typeof route.loader>[0];

const grant = (
  classroomId: string,
  role: 'OWNER' | 'TEACHER' | 'ASSISTANT' = 'ASSISTANT',
  overrides: Record<string, unknown> = {}
) =>
  mocks.requireClassroomTeachingTeam.mockResolvedValue({
    userId: `${role.toLowerCase()}-1`,
    classroom: { id: classroomId, slug: 'intro', status: 'ACTIVE', git_organization: null },
    membership: { role },
    impersonatedBy: null,
    ...overrides,
  });

const PANEL = {
  submission: { id: 'sub-x', student_id: 'ada', team_id: null },
  who: { kind: 'student', id: 'ada', name: 'Ada', login: 'ada-gh', avatar_url: null },
  assignment: { id: 'asg-1', title: 'Lab 1' },
  analytics: null,
  submitted_commit: null,
  autograding: null,
  open_regrade: null,
  feedback: null,
};

beforeEach(() => {
  vi.clearAllMocks();
  grant('class-x');
  mocks.loadSubmissionPanel.mockResolvedValue(PANEL);
});

describe('submission-panel route — who may open it', () => {
  it('passes the teaching-team gate (OWNER + TEACHER + ASSISTANT), unlike the gradebook panel', async () => {
    await route.loader(loaderArgs());

    expect(mocks.requireClassroomTeachingTeam).toHaveBeenCalledWith(expect.any(Request), 'intro', {
      resourceType: 'GIT_REPO_ASSIGNMENT',
      action: 'view_submission_panel',
    });
  });

  it('serves an assistant, who the gradebook panel route itself refuses', async () => {
    grant('class-x', 'ASSISTANT');
    const data = await route.loader(loaderArgs());
    expect(data.submission.id).toBe('sub-x');
  });

  it('refuses a non-member before reading or auditing anything', async () => {
    mocks.requireClassroomTeachingTeam.mockRejectedValue(
      new Response('Forbidden', { status: 403 })
    );

    await expect(route.loader(loaderArgs())).rejects.toMatchObject({ status: 403 });
    expect(mocks.loadSubmissionPanel).not.toHaveBeenCalled();
    expect(mocks.recordView).not.toHaveBeenCalled();
  });
});

describe('submission-panel route — classroom scoping', () => {
  it('404s when the submission is not in the gated classroom, auditing nothing', async () => {
    mocks.loadSubmissionPanel.mockResolvedValue(null);

    const thrown = await route.loader(loaderArgs('sub-y')).catch(e => e);

    expect(thrown).toBeInstanceOf(Response);
    expect((thrown as Response).status).toBe(404);
    expect(mocks.recordView).not.toHaveBeenCalled();
  });

  it('reads the submission by id, scoped to the gated classroom', async () => {
    await route.loader(loaderArgs('sub-x'));
    expect(mocks.loadSubmissionPanel).toHaveBeenCalledWith({
      classroomId: 'class-x',
      provider: undefined,
      submissionId: 'sub-x',
      viewerId: 'assistant-1',
    });
  });
});

describe('submission-panel route — canMutate and viewingAs', () => {
  it('is the gate’s own answer, not ANDed with View as', async () => {
    grant('class-x', 'ASSISTANT', { impersonatedBy: 'admin-7' });
    const data = await route.loader(loaderArgs());
    expect(data.canMutate).toBe(true);
    expect(data.viewingAs).toBe(true);
  });

  it('is false in a LOCKED classroom for a non-owner', async () => {
    mocks.requireClassroomTeachingTeam.mockResolvedValue({
      userId: 'ta-1',
      classroom: { id: 'class-x', slug: 'intro', status: 'LOCKED', git_organization: null },
      membership: { role: 'ASSISTANT' },
      impersonatedBy: null,
    });
    const data = await route.loader(loaderArgs());
    expect(data.canMutate).toBe(false);
  });
});

describe('submission-panel route — audit', () => {
  it('writes one VIEW row naming this surface, on the gated classroom', async () => {
    await route.loader(loaderArgs());

    expect(mocks.recordView).toHaveBeenCalledExactlyOnceWith(
      expect.any(Request),
      expect.objectContaining({
        userId: 'assistant-1',
        classroom: expect.objectContaining({ id: 'class-x' }),
      }),
      {
        resourceType: 'GIT_REPO_ASSIGNMENT',
        resourceId: 'sub-x',
        tool: 'web:grading.submission_detail',
        data: { assignment_id: 'asg-1', student_id: 'ada' },
      }
    );
  });
});
