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
    // Sync comes first: a run that failed this way before a fix succeeds on it.
    expect(group.fix).toMatch(/^Run Sync first\./);
    expect(group.fix).toContain('each name listed is a repository in Github');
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
    expect(group.fix).toContain('The usual name, listed, is a repository in Gitlab');
    expect(group.fix).toContain("no class-specific name fits Gitlab's length limit");
    expect(group.fix).toContain('Classmoji feedback board');
    expect(group.fix).not.toMatch(/rename/i);
  });

  it("names a student's repo that is no longer on the provider", () => {
    const [group] = groupFailures(
      [
        failed(
          { student: { login: 'ada' }, repoName: 'lab-1-ada' },
          { reason: 'repo_missing', detail: 'lab-1-ada-old' }
        ),
      ],
      'Github'
    );

    expect(group.title).toBe('Repository missing');
    expect(group.names).toEqual(['ada: lab-1-ada-old']);
    expect(group.fix).toContain('Restore it in Github');
  });

  it('shows the name alone for a reason with no detail', () => {
    const [group] = groupFailures(
      [failed({ student: { login: 'ada' } }, { reason: 'github_unreachable', detail: null })],
      'Github'
    );

    expect(group.names).toEqual(['ada']);
  });
});
