/**
 * The ISSUE-mode webhook tasks and the system rows of their changes.
 *
 * `issues.closed` / `issues.reopened` hand the update to
 * `update_git_repo_assignment` with their source; that run hands the same
 * update to `recordIssueSubmissionState` (the service runs it under the
 * row's lock and records the transition) and returns its answer. A deleted
 * issue's submission goes through `deleteForDeletedIssue`, which deletes and
 * records it. The rows themselves are pinned against a real database in the
 * services' systemProducers.integration.test.ts.
 *
 * Pinned: the source and the Github sender each handler passes; an update run
 * without that context runs the plain update; a deleted issue we do not
 * track, or a redelivery, deletes nothing.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  findByProviderId: vi.fn(),
  update: vi.fn(),
  recordIssueSubmissionState: vi.fn(),
  deleteForDeletedIssue: vi.fn(),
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
      deleteForDeletedIssue: (...a: unknown[]) => mocks.deleteForDeletedIssue(...a),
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
  mocks.recordIssueSubmissionState.mockResolvedValue({ id: 'sub-1', status: 'CLOSED' });
  mocks.deleteForDeletedIssue.mockResolvedValue({ id: 'sub-1' });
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

  it('hands the same update to the service and returns its answer', async () => {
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
    expect(mocks.update).not.toHaveBeenCalled();
    expect(result).toEqual({ id: 'sub-1', status: 'CLOSED' });
  });

  it('a payload that leaves closed_at alone goes through the service unchanged too', async () => {
    await run(workflows.updateRepositoryAssignmentTask, {
      payload: { gitRepoAssignmentId: 'sub-1', status: 'CLOSED' },
      audit,
    });
    expect(mocks.recordIssueSubmissionState).toHaveBeenCalledWith(
      'sub-1',
      { status: 'CLOSED' },
      audit
    );
  });

  it('a failing update fails the run as before', async () => {
    mocks.recordIssueSubmissionState.mockRejectedValue(new Error('P2025'));
    await expect(
      run(workflows.updateRepositoryAssignmentTask, {
        payload: { gitRepoAssignmentId: 'sub-1', status: 'OPEN', closed_at: null },
        audit,
      })
    ).rejects.toThrow('P2025');
  });

  it('a run without the webhook context runs the plain update', async () => {
    const result = await run(workflows.updateRepositoryAssignmentTask, {
      payload: { gitRepoAssignmentId: 'sub-1', status: 'CLOSED', closed_at: null },
    });
    expect(mocks.recordIssueSubmissionState).not.toHaveBeenCalled();
    expect(mocks.update).toHaveBeenCalledWith('sub-1', { status: 'CLOSED', closed_at: null });
    expect(result).toEqual({ id: 'sub-1' });
  });
});

describe('issues.deleted', () => {
  it('deletes the submission through the service, with its source and the Github sender', async () => {
    const result = await run(workflows.repositoryAssignmentDeletedHandlerTask, {
      issue: { id: 123 },
      sender: { login: 'octo-student' },
    });

    expect(mocks.deleteForDeletedIssue).toHaveBeenCalledWith('sub-1', {
      source: 'webhook-git_repo_assignment_deleted_handler',
      sender: 'octo-student',
    });
    expect(result).toEqual({ id: 'sub-1' });
  });

  it('a redelivery (the submission already gone) deletes nothing', async () => {
    mocks.findByProviderId.mockResolvedValue(null);
    await run(workflows.repositoryAssignmentDeletedHandlerTask, { issue: { id: 123 } });
    expect(mocks.deleteForDeletedIssue).not.toHaveBeenCalled();
  });

  it('a delete that fails fails the run', async () => {
    mocks.deleteForDeletedIssue.mockRejectedValue(new Error('P2025'));
    await expect(
      run(workflows.repositoryAssignmentDeletedHandlerTask, { issue: { id: 123 } })
    ).rejects.toThrow('P2025');
  });
});
