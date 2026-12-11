/**
 * The release job finds each student's or team's repo among the classroom's
 * own rows (`findByRepository`) before it opens an assignment in it, and the
 * issue run is handed the row's stored name. A repo made under its
 * class-specific name (the usual one was another class's repo) is found by its
 * owner; the name fallback never hands one owner's repo to someone else.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  findUsersByRole: vi.fn(),
  findProviderUsernames: vi.fn(),
}));

vi.mock('@trigger.dev/sdk', () => ({
  AbortTaskRunError: class extends Error {},
  task: (config: unknown) => config,
  schedules: { task: (config: unknown) => config },
  tasks: {},
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
  metadata: { set: vi.fn(), flush: vi.fn() },
}));

vi.mock('@classmoji/services', () => ({
  ClassmojiService: {
    classroomMembership: { findUsersByRole: (...a: unknown[]) => mocks.findUsersByRole(...a) },
    user: { findProviderUsernames: (...a: unknown[]) => mocks.findProviderUsernames(...a) },
  },
  HelperService: {},
  ensureClassroomTeam: vi.fn(),
  getGitProvider: vi.fn(),
}));

vi.mock('../../helpers/createRepository.ts', () => ({
  createOrFindRepository: vi.fn(),
  setUpRepository: vi.fn(),
}));
vi.mock('../../helpers/updateRepository.ts', () => ({ updateRepository: vi.fn() }));
vi.mock('../autograde.ts', () => ({ provisionAutogradeWorkflowForRepo: vi.fn() }));

const { repoFinderFor } = await import('../gitRepoAssignment.ts');

const githubClassroom = {
  id: 'class-2',
  slug: 'cs52-27w',
  git_organization: { provider: 'GITHUB', login: 'dali-org' },
};

/** Rows of this classroom and repository, as `findByRepository` returns them. */
const repos = [
  // Alice retook the course: `lab-1-alice` is last term's, hers is class-specific.
  { id: 'row-alice', name: 'lab-1-cs52-27w-alice', student_id: 'u-alice', team: null },
  { id: 'row-bob', name: 'lab-1-bob', student_id: 'u-bob', team: null },
];

beforeEach(() => {
  mocks.findUsersByRole.mockReset();
  mocks.findProviderUsernames.mockReset();
  mocks.findUsersByRole.mockResolvedValue([
    { id: 'u-alice', login: 'alice' },
    { id: 'u-bob', login: 'bob' },
    // A login that reads like Alice's class-specific suffix, with no repo yet.
    { id: 'u-odd', login: 'cs52-27w-alice' },
  ]);
});

describe('release: finding a repo by its row', () => {
  it('finds a class-specific repo by its owner and hands over the stored name', async () => {
    const findRepo = await repoFinderFor(githubClassroom, 'lab-1', repos);

    expect(findRepo('alice')).toMatchObject({ id: 'row-alice', name: 'lab-1-cs52-27w-alice' });
    expect(findRepo('bob')).toMatchObject({ id: 'row-bob', name: 'lab-1-bob' });
  });

  it("never hands one student's repo to another through the name fallback", async () => {
    const findRepo = await repoFinderFor(githubClassroom, 'lab-1', repos);

    // `lab-1-cs52-27w-alice` is the usual name for this login, but the row is Alice's.
    expect(findRepo('cs52-27w-alice')).toBeUndefined();
  });

  it('finds a renamed team repo by its team, and refuses a student row by name', async () => {
    const teamRepos = [
      { id: 'row-team', name: 'lab-1-cs52-27w-team-a', team: { slug: 'team-a' } },
      // A student named like a team: their repo is not that team's.
      { id: 'row-stu', name: 'lab-1-team-b', student_id: 'u-bob', team: null },
    ];
    const findRepo = await repoFinderFor(githubClassroom, 'lab-1', teamRepos);

    expect(findRepo('team-a')).toMatchObject({ id: 'row-team' });
    expect(findRepo('team-b')).toBeUndefined();
  });

  it('still finds a repo by name when its row names no other owner', async () => {
    const findRepo = await repoFinderFor(githubClassroom, 'lab-1', [
      { id: 'row-x', name: 'lab-1-carol', student_id: null, team: null },
    ]);

    expect(findRepo('carol')).toMatchObject({ id: 'row-x' });
  });

  it('finds a Gitlab project made under its class-specific name by its owner', async () => {
    mocks.findProviderUsernames.mockResolvedValue(new Map([['u-alice', 'Alice-GL']]));
    const gitlabClassroom = {
      ...githubClassroom,
      git_organization: { provider: 'GITLAB', login: 'dali' },
    };
    const findRepo = await repoFinderFor(gitlabClassroom, 'lab-1', [
      { id: 'row-gl', name: 'lab-1-cs52-27w-alice-gl', student_id: 'u-alice', team: null },
    ]);

    expect(findRepo('alice')).toMatchObject({ id: 'row-gl' });
  });
});
