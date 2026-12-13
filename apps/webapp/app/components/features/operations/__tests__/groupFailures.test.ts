import { describe, expect, it } from 'vitest';

import { groupFailures, type OperationRun } from '../OperationProgress';

const failed = (
  payload: OperationRun['payload'],
  metadata: OperationRun['metadata']
): OperationRun => ({
  id: Math.random().toString(36).slice(2),
  taskIdentifier: 'gh-create_git_repo',
  status: 'FAILED',
  payload,
  metadata,
});

describe('groupFailures: a repo name that is not free', () => {
  it('names the repos each student could not take', () => {
    const [group] = groupFailures(
      [
        failed(
          { student: { login: 'ada' }, repoName: 'lab-1-ada' },
          { reason: 'repo_name_taken', detail: 'lab-1-ada, lab-1-cs52-26f-ada' }
        ),
        failed(
          { student: { login: 'alan' }, repoName: 'lab-1-alan' },
          { reason: 'repo_name_taken', detail: 'lab-1-alan' }
        ),
      ],
      'Github'
    );

    expect(group.key).toBe('repo_name_taken');
    expect(group.names).toEqual(['ada: lab-1-ada, lab-1-cs52-26f-ada', 'alan: lab-1-alan']);
    expect(group.fix).toContain('Each name listed is already a repository in Github');
  });

  it("a team's run, named by its repo, does not repeat the one name", () => {
    const [group] = groupFailures(
      [failed({ repoName: 'lab-1-team-a' }, { reason: 'repo_name_taken', detail: 'lab-1-team-a' })],
      'Github'
    );

    expect(group.names).toEqual(['lab-1-team-a']);
  });

  it('says the usual name is taken and the class-specific one is too long', () => {
    const [group] = groupFailures(
      [
        failed(
          { student: { login: 'ada' }, repoName: 'lab-1-ada' },
          { reason: 'repo_name_too_long', detail: 'lab-1-ada' }
        ),
      ],
      'Gitlab'
    );

    expect(group.names).toEqual(['ada: lab-1-ada']);
    expect(group.fix).toContain('The usual name, listed, is already a repository in Gitlab');
    expect(group.fix).toContain('the class-specific name is longer than Gitlab allows');
    expect(group.fix).not.toMatch(/rename/i);
  });

  it('shows the name alone for a reason with no detail', () => {
    const [group] = groupFailures(
      [failed({ student: { login: 'ada' } }, { reason: 'github_unreachable', detail: null })],
      'Github'
    );

    expect(group.names).toEqual(['ada']);
  });
});
