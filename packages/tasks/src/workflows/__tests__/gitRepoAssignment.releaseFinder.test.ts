/**
 * The release job finds each student's or team's repo among the classroom's
 * own rows (`findByRepository`) before it opens an assignment in it, and the
 * issue run is handed the row's stored name. A repo made under its
 * class-specific name (the usual one was another class's repo) is found by its
 * owner; the name fallback never hands one owner's repo to someone else. A
 * repo still being set up is not found, so the release creates it again (which
 * finishes it) and opens nothing in it before then.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  findStudentsWithGitLogin: vi.fn(),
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
    classroomMembership: {
      findStudentsWithGitLogin: (...a: unknown[]) => mocks.findStudentsWithGitLogin(...a),
    },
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

const SET_UP = new Date('2026-01-01T00:00:00Z');

/** Rows of this classroom and repository, as `findByRepository` returns them. */
const repos = [
  // Alice retook the course: `lab-1-alice` is last term's, hers is class-specific.
  {
    id: 'row-alice',
    name: 'lab-1-cs52-27w-alice',
    student_id: 'u-alice',
    team: null,
    setup_finished_at: SET_UP,
  },
  { id: 'row-bob', name: 'lab-1-bob', student_id: 'u-bob', team: null, setup_finished_at: SET_UP },
];

beforeEach(() => {
  mocks.findStudentsWithGitLogin.mockReset();
  mocks.findProviderUsernames.mockReset();
  mocks.findStudentsWithGitLogin.mockResolvedValue([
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
      {
        id: 'row-team',
        name: 'lab-1-cs52-27w-team-a',
        team: { slug: 'team-a' },
        setup_finished_at: SET_UP,
      },
      // A student named like a team: their repo is not that team's.
      {
        id: 'row-stu',
        name: 'lab-1-team-b',
        student_id: 'u-bob',
        team: null,
        setup_finished_at: SET_UP,
      },
    ];
    const findRepo = await repoFinderFor(githubClassroom, 'lab-1', teamRepos);

    expect(findRepo('team-a')).toMatchObject({ id: 'row-team' });
    expect(findRepo('team-b')).toBeUndefined();
  });

  it('still finds a repo by name when its row names no other owner', async () => {
    const findRepo = await repoFinderFor(githubClassroom, 'lab-1', [
      { id: 'row-x', name: 'lab-1-carol', student_id: null, team: null, setup_finished_at: SET_UP },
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
      {
        id: 'row-gl',
        name: 'lab-1-cs52-27w-alice-gl',
        student_id: 'u-alice',
        team: null,
        setup_finished_at: SET_UP,
      },
    ]);

    expect(findRepo('alice')).toMatchObject({ id: 'row-gl' });
  });

  it('a repo still being set up counts as missing, by owner or by name', async () => {
    const findRepo = await repoFinderFor(githubClassroom, 'lab-1', [
      {
        id: 'row-a',
        name: 'lab-1-cs52-27w-alice',
        student_id: 'u-alice',
        team: null,
        setup_finished_at: null,
      },
      { id: 'row-c', name: 'lab-1-carol', student_id: null, team: null, setup_finished_at: null },
      {
        id: 'row-b',
        name: 'lab-1-bob',
        student_id: 'u-bob',
        team: null,
        setup_finished_at: SET_UP,
      },
    ]);

    expect(findRepo('alice')).toBeUndefined();
    expect(findRepo('carol')).toBeUndefined();
    expect(findRepo('bob')).toMatchObject({ id: 'row-b' });
  });

  it("an owner's unfinished repo never falls through to another row of the same name", async () => {
    const findRepo = await repoFinderFor(githubClassroom, 'lab-1', [
      {
        id: 'row-a',
        name: 'lab-1-cs52-27w-alice',
        student_id: 'u-alice',
        team: null,
        setup_finished_at: null,
      },
      { id: 'row-x', name: 'lab-1-alice', student_id: null, team: null, setup_finished_at: SET_UP },
    ]);

    expect(findRepo('alice')).toBeUndefined();
  });
});
