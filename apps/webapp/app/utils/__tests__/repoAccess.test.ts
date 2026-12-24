/**
 * What a learner with no Github or Gitlab account gets of each coursework row:
 * a REPO row loses every repository, issue, team and extension link and says
 * it needs one; every other row, and every row for anyone else, is unchanged.
 */
import { describe, expect, it } from 'vitest';
import { NEEDS_GIT_ACCOUNT_MESSAGE, withRepoAccess } from '../repoAccess';

const repoRow = {
  assignmentId: 'a-repo',
  type: 'REPO',
  title: 'Lab 1',
  href: '/student/c/assignments/a-repo',
  external: false,
  action: { kind: 'OPEN', href: '/student/c/assignments/a-repo' },
  extend: { kind: 'REPO', gitRepoAssignmentId: 'gra-1' },
  teamHref: '/student/c/repos/lab/team',
  repo: { repoUrl: 'https://github.com/org/lab-ada', issueUrl: null },
};
const quizRow = {
  assignmentId: 'a-quiz',
  type: 'QUIZ',
  title: 'Quiz 1',
  href: '/student/c/quizzes?quiz=q',
  external: false,
  action: { kind: 'START_QUIZ', quizId: 'q' },
  extend: { kind: 'QUIZ', quizId: 'q' },
};

describe('withRepoAccess', () => {
  it('strips a REPO row and marks it, for a learner with no git account', () => {
    const [repo, quiz] = withRepoAccess([repoRow, quizRow], true);

    expect(repo).toEqual({
      assignmentId: 'a-repo',
      type: 'REPO',
      title: 'Lab 1',
      href: null,
      external: false,
      action: null,
      extend: null,
      teamHref: null,
      repo: undefined,
      needsGitAccount: true,
    });
    expect(quiz).toBe(quizRow);
  });

  it('passes every row through for anyone else', () => {
    const rows = [repoRow, quizRow];
    expect(withRepoAccess(rows, false)).toBe(rows);
  });

  it('says what the learner needs, in the product’s spelling', () => {
    expect(NEEDS_GIT_ACCOUNT_MESSAGE).toBe('This assignment needs a Github or Gitlab account');
  });
});
