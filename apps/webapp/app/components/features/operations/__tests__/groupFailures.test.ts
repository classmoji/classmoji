import { describe, expect, it } from 'vitest';

import { groupFailures, groupSkips, type OperationRun } from '../OperationProgress';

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
    // Private support, never the public board: a post there would name the student.
    expect(group.fix).toContain('privately at hello@classmoji.io');
    expect(group.fix).not.toMatch(/feedback board/i);
    expect(group.fix).not.toMatch(/rename/i);
  });

  it("names a student's repo Classmoji can't reach, and both ways past it", () => {
    const [group] = groupFailures(
      [
        failed(
          { student: { login: 'ada' }, repoName: 'lab-1-ada' },
          { reason: 'repo_missing', detail: 'lab-1-ada-old' }
        ),
      ],
      'Github'
    );

    expect(group.title).toBe('Repository can’t be reached');
    expect(group.names).toEqual(['ada: lab-1-ada-old']);
    expect(group.fix).toContain('the Classmoji app lost access to it');
    expect(group.fix).toContain('Restore it (or the app’s access) if you can, then Sync');
    expect(group.fix).toContain('delete that student’s or team’s repository');
    expect(group.fix).toContain('then Sync to make a new one');
    expect(group.fix).not.toMatch(/no longer in/);
  });

  it('shows the name alone for a reason with no detail', () => {
    const [group] = groupFailures(
      [failed({ student: { login: 'ada' } }, { reason: 'github_unreachable', detail: null })],
      'Github'
    );

    expect(group.names).toEqual(['ada']);
  });
});

describe('groupSkips', () => {
  const run = (status: string, metadata: OperationRun['metadata']): OperationRun => ({
    id: Math.random().toString(36).slice(2),
    taskIdentifier: 'update_git_repo',
    status,
    payload: { repoName: `lab-1-${Math.random().toString(36).slice(2, 6)}` },
    metadata,
  });

  it('lists completed runs that skipped an unfinished repo, with why and what to do', () => {
    const skipped = run('COMPLETED', { skipped: 'setup_not_finished' });
    const groups = groupSkips([skipped, run('COMPLETED', {}), run('COMPLETED', undefined)]);

    expect(groups).toHaveLength(1);
    expect(groups[0]).toMatchObject({
      key: 'setup_not_finished',
      title: 'Set-up not finished',
      fix: 'Run Sync on the repository, then run Update again.',
      names: [skipped.payload?.repoName],
    });
  });

  it('says what to do about a repo another run is setting up', () => {
    const [group] = groupSkips([run('COMPLETED', { skipped: 'set_up_elsewhere' })]);

    expect(group).toMatchObject({
      key: 'set_up_elsewhere',
      title: 'Already being set up',
      fix: 'Another run is setting up this repository. Run Sync again once it finishes.',
    });
  });

  it('reads a skip only from a completed run', () => {
    expect(groupSkips([run('FAILED', { skipped: 'setup_not_finished' })])).toEqual([]);
    expect(groupSkips([run('EXECUTING', { skipped: 'set_up_elsewhere' })])).toEqual([]);
  });
});
