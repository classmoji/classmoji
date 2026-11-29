/**
 * The ISSUE-mode webhook tasks and the system rows of their changes.
 *
 * `issues.closed` / `issues.reopened` hand the update to
 * `update_git_repo_assignment` with their source; that run writes the state
 * first only where the row differs (the service records it then) and runs its
 * own update as before. `issues.deleted` deletes the submission and records,
 * in its classroom, which one went and the grades it took along.
 *
 * Pinned: the source and the Github sender each handler passes; the order
 * (recorded change, then the unchanged update); an update run without that
 * context records nothing; a deleted issue we do not track, or a redelivery,
 * records nothing; a failed audit write leaves the run's result as it was.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  findByProviderId: vi.fn(),
  update: vi.fn(),
  recordIssueSubmissionState: vi.fn(),
  deleteById: vi.fn(),
  updateTrigger: vi.fn(),
  recordSystem: vi.fn(),
}));

vi.mock('@trigger.dev/sdk', () => ({
  task: (config: unknown) => config,
  tasks: { trigger: vi.fn() },
  schedules: { task: (config: unknown) => config },
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

vi.mock('@classmoji/services', () => ({
  ClassmojiService: {
    gitRepoAssignment: {
      findByProviderId: (...a: unknown[]) => mocks.findByProviderId(...a),
      update: (...a: unknown[]) => mocks.update(...a),
      recordIssueSubmissionState: (...a: unknown[]) => mocks.recordIssueSubmissionState(...a),
      deleteById: (...a: unknown[]) => mocks.deleteById(...a),
    },
  },
  HelperService: {},
  getGitProvider: vi.fn(),
}));

vi.mock('@classmoji/services/audit', async importOriginal => ({
  ...(await importOriginal<typeof import('@classmoji/services/audit')>()),
  recordSystem: (...a: unknown[]) => mocks.recordSystem(...a),
}));

vi.mock('@classmoji/database', () => ({ default: () => ({}) }));
vi.mock('@classmoji/utils', () => ({
  titleToIdentifier: (title: string) => title.toLowerCase().replace(/\s+/g, '-'),
}));
vi.mock('../gitRepo.ts', () => ({ createRepositoriesTask: { triggerAndWait: vi.fn() } }));

const workflows = await import('../gitRepoAssignment.ts');
Object.assign(workflows.updateRepositoryAssignmentTask, {
  trigger: (...a: unknown[]) => mocks.updateTrigger(...a),
});

const run = <P>(t: unknown, payload: P) =>
  (t as { run: (p: P, ctx: unknown) => Promise<unknown> }).run(payload, {
    ctx: { run: { tags: [] } },
  });

/** A submission as `findByProviderId` loads it (only what the tasks read). */
const submission = (overrides: Record<string, unknown> = {}) => ({
  id: 'sub-1',
  assignment_id: 'asg-1',
  git_repo_id: 'repo-1',
  status: 'CLOSED',
  closed_at: new Date('2026-11-20T10:00:00.000Z'),
  assignment: { id: 'asg-1', repository: { id: 'r-1', classroom_id: 'class-x' } },
  grades: [
    {
      id: 'g-1',
      emoji: 'score-90',
      grader_id: 'grader-1',
      grader: { id: 'grader-1', email: 'grader@example.test', name: 'Grader' },
    },
    { id: 'g-2', emoji: 'rocket', grader_id: null, grader: null },
  ],
  ...overrides,
});

beforeEach(() => {
  for (const m of Object.values(mocks)) m.mockReset();
  mocks.findByProviderId.mockResolvedValue(submission());
  mocks.update.mockResolvedValue({ id: 'sub-1' });
  mocks.recordIssueSubmissionState.mockResolvedValue({ changed: true });
  mocks.deleteById.mockResolvedValue({ id: 'sub-1' });
  mocks.updateTrigger.mockResolvedValue({ id: 'run-1' });
  mocks.recordSystem.mockResolvedValue({ written: true });
});

describe('issues.closed / issues.reopened', () => {
  it('closed hands the update its source, event and the Github sender', async () => {
    await run(workflows.repositoryAssignmentClosedHandlerTask, {
      issue: { id: 123, closed_at: '2026-11-20T10:00:00Z' },
      sender: { login: 'octo-student', email: 'private@example.test' },
    });
    expect(mocks.updateTrigger).toHaveBeenCalledWith({
      payload: {
        gitRepoAssignmentId: 'sub-1',
        status: 'CLOSED',
        closed_at: '2026-11-20T10:00:00Z',
      },
      audit: {
        source: 'webhook-git_repo_assignment_closed_handler',
        event: 'issue_closed',
        sender: 'octo-student',
      },
    });
  });

  it('reopened hands its own source; a Gitlab payload has no sender', async () => {
    await run(workflows.repositoryAssignmentReopenedHandlerTask, {
      provider: 'GITLAB',
      issue: { id: 'inst:9', closed_at: null },
    });
    expect(mocks.updateTrigger).toHaveBeenCalledWith({
      payload: { gitRepoAssignmentId: 'sub-1', status: 'OPEN', closed_at: null },
      audit: {
        source: 'webhook-git_repo_assignment_reopened_handler',
        event: 'issue_reopened',
        sender: null,
      },
    });
  });

  it('an issue we do not track hands nothing on', async () => {
    mocks.findByProviderId.mockResolvedValue(null);
    await run(workflows.repositoryAssignmentClosedHandlerTask, { issue: { id: 1 } });
    expect(mocks.updateTrigger).not.toHaveBeenCalled();
  });
});

describe('update_git_repo_assignment', () => {
  const audit = {
    source: 'webhook-git_repo_assignment_closed_handler',
    event: 'issue_closed',
    sender: 'octo-student',
  };

  it('records the change first, then runs the same update and returns its row', async () => {
    const order: string[] = [];
    mocks.recordIssueSubmissionState.mockImplementation(async () => {
      order.push('record');
      return { changed: true };
    });
    mocks.update.mockImplementation(async () => {
      order.push('update');
      return { id: 'sub-1', status: 'CLOSED' };
    });

    const result = await run(workflows.updateRepositoryAssignmentTask, {
      payload: {
        gitRepoAssignmentId: 'sub-1',
        status: 'CLOSED',
        closed_at: '2026-11-20T10:00:00Z',
      },
      audit,
    });

    expect(mocks.recordIssueSubmissionState).toHaveBeenCalledWith(
      'sub-1',
      { status: 'CLOSED', closed_at: '2026-11-20T10:00:00Z' },
      audit
    );
    expect(mocks.update).toHaveBeenCalledWith('sub-1', {
      status: 'CLOSED',
      closed_at: '2026-11-20T10:00:00Z',
    });
    expect(order).toEqual(['record', 'update']);
    expect(result).toEqual({ id: 'sub-1', status: 'CLOSED' });
  });

  it('a redelivery that changes nothing still updates and returns the same row', async () => {
    mocks.recordIssueSubmissionState.mockResolvedValue({ changed: false });
    const result = await run(workflows.updateRepositoryAssignmentTask, {
      payload: { gitRepoAssignmentId: 'sub-1', status: 'OPEN', closed_at: null },
      audit: { ...audit, event: 'issue_reopened' },
    });
    expect(mocks.update).toHaveBeenCalledTimes(1);
    expect(result).toEqual({ id: 'sub-1' });
  });

  it('a payload that leaves closed_at alone is not detected, only updated', async () => {
    await run(workflows.updateRepositoryAssignmentTask, {
      payload: { gitRepoAssignmentId: 'sub-1', status: 'CLOSED' },
      audit,
    });
    expect(mocks.recordIssueSubmissionState).not.toHaveBeenCalled();
    expect(mocks.update).toHaveBeenCalledWith('sub-1', { status: 'CLOSED' });
  });

  it('a run without the webhook context records nothing', async () => {
    await run(workflows.updateRepositoryAssignmentTask, {
      payload: { gitRepoAssignmentId: 'sub-1', status: 'CLOSED', closed_at: null },
    });
    expect(mocks.recordIssueSubmissionState).not.toHaveBeenCalled();
    expect(mocks.update).toHaveBeenCalledTimes(1);
  });
});

describe('issues.deleted', () => {
  it('deletes the submission and records it with a bounded snapshot of its grades', async () => {
    const result = await run(workflows.repositoryAssignmentDeletedHandlerTask, {
      issue: { id: 123 },
      sender: { login: 'octo-student' },
    });

    expect(mocks.deleteById).toHaveBeenCalledWith('sub-1');
    expect(result).toEqual({ id: 'sub-1' });
    expect(mocks.recordSystem).toHaveBeenCalledTimes(1);
    expect(mocks.recordSystem).toHaveBeenCalledWith({
      classroomId: 'class-x',
      action: 'DELETE',
      resourceType: 'GIT_REPO_ASSIGNMENT',
      resourceId: 'sub-1',
      source: 'webhook-git_repo_assignment_deleted_handler',
      data: {
        event: 'issue_deleted',
        git_repo_id: 'repo-1',
        assignment_id: 'asg-1',
        status: 'CLOSED',
        closed_at: '2026-11-20T10:00:00.000Z',
        // Codes and grader ids only: never the grader's name or email.
        grades: [
          { emoji: 'score-90', grader_id: 'grader-1' },
          { emoji: 'rocket', grader_id: null },
        ],
        grades_count: 2,
        sender: 'octo-student',
      },
    });
  });

  it('a redelivery (the submission already gone) deletes and records nothing', async () => {
    mocks.findByProviderId.mockResolvedValue(null);
    await run(workflows.repositoryAssignmentDeletedHandlerTask, { issue: { id: 123 } });
    expect(mocks.deleteById).not.toHaveBeenCalled();
    expect(mocks.recordSystem).not.toHaveBeenCalled();
  });

  it('a delete that fails records nothing', async () => {
    mocks.deleteById.mockRejectedValue(new Error('P2025'));
    await expect(
      run(workflows.repositoryAssignmentDeletedHandlerTask, { issue: { id: 123 } })
    ).rejects.toThrow('P2025');
    expect(mocks.recordSystem).not.toHaveBeenCalled();
  });

  it('a failed audit write leaves the result as it was', async () => {
    mocks.recordSystem.mockResolvedValue({ written: false });
    const result = await run(workflows.repositoryAssignmentDeletedHandlerTask, {
      issue: { id: 123 },
    });
    expect(result).toEqual({ id: 'sub-1' });
  });

  it('lists at most 20 grades and counts them all', async () => {
    mocks.findByProviderId.mockResolvedValue(
      submission({
        grades: Array.from({ length: 25 }, (_, i) => ({ emoji: `score-${i}`, grader_id: `g${i}` })),
      })
    );
    await run(workflows.repositoryAssignmentDeletedHandlerTask, { issue: { id: 123 } });
    const [{ data }] = mocks.recordSystem.mock.calls[0] as [{ data: Record<string, unknown> }];
    expect((data.grades as unknown[]).length).toBe(20);
    expect(data.grades_count).toBe(25);
  });
});
