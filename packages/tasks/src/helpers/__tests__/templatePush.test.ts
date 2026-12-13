/**
 * Copying a template into a student repository, against real git.
 *
 * Production runs for very large templates (Unreal projects) failed with
 * "RPC failed; curl 55" because the whole history went up as one push past
 * Github's 2 GB limit. A big template is now pushed along its history in parts
 * under a byte budget, and a run stopped between parts is resumed instead of
 * being mistaken for a repository with student work in it.
 *
 * Every repository here is a local one in a temp directory; `createRepository`
 * reaches them through git's `url.<base>.insteadOf`, so the code under test
 * still builds its real Github URLs. `@classmoji/services` (the Github API) and
 * `@trigger.dev/sdk` are mocked.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { simpleGit, type SimpleGit } from 'simple-git';
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';

const provider = vi.hoisted(() => ({
  createRepository: vi.fn(),
  getRepository: vi.fn(),
  createPullRequest: vi.fn(),
  protectBranch: vi.fn(),
  getAccessToken: vi.fn(),
  listPulls: vi.fn(),
  getOctokit: vi.fn(),
}));

vi.mock('@trigger.dev/sdk', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

/**
 * How a run reads the student repository's branches. A test swaps it to show
 * the run a repo as it was before another run for it pushed.
 */
const headsRead = vi.hoisted(() => ({
  stale: [] as string[],
}));

vi.mock('../gitRetry.ts', async importOriginal => {
  const actual = await importOriginal<typeof import('../gitRetry.ts')>();
  return {
    ...actual,
    readNewRepo: async <T>(read: () => Promise<T>): Promise<T> => {
      const stale = headsRead.stale.shift();
      return stale === undefined ? actual.readNewRepo(read) : (stale as T);
    },
  };
});

vi.mock('@classmoji/services', () => ({
  CLASSMOJI_BOT_EMAIL: 'bot@classmoji.test',
  getGitProvider: () => provider,
  redactAccessTokens: (text: string) => text,
}));

const { createOrFindRepository, setUpRepository } = await import('../createRepository.ts');

/**
 * What the workflow does around its claim: create (or find) the repository,
 * then set it up. Resolves to the provider's id of the repository.
 */
const createAndSetUp = async (repoName: string, templateRepo: string): Promise<string> => {
  const payload = {
    classroom: { git_organization: { login: ORG, provider: 'GITHUB' } as never },
    repoName,
    templateOwner: 'instructor',
    templateRepo,
    organizationGithubPlan: 'team',
  };
  const { id } = await createOrFindRepository(payload);
  await setUpRepository(payload);
  return id;
};
const { isAncestor, parseRemoteHeads, pushBranchInChunks, usesLfs } =
  await import('../templatePush.ts');

const TOKEN = 'ghs_test';
const ORG = 'uniglos';

let root: string;
let originalCwd: () => string;
const savedEnv: Record<string, string | undefined> = {};

const run = (dir: string): SimpleGit => simpleGit(dir);

/** A non-bare repo with one commit per entry, each adding `bytes` of noise. */
const makeTemplate = async (name: string, commitSizes: number[], extra?: (dir: string) => void) => {
  const dir = path.join(root, 'work', name);
  fs.mkdirSync(path.join(dir, 'Content'), { recursive: true });
  const git = run(dir);
  await git.init(['-b', 'master']);
  await git.addConfig('user.name', 'Instructor');
  await git.addConfig('user.email', 'instructor@example.com');
  extra?.(dir);
  for (const [i, bytes] of commitSizes.entries()) {
    // Random bytes do not compress, so each commit's size on disk is ~bytes.
    fs.writeFileSync(path.join(dir, 'Content', `asset${i}.uasset`), crypto.randomBytes(bytes));
    await git.add('.');
    await git.commit(`asset ${i}`);
  }
  // Packed, as a clone from Github would be.
  await git.raw(['gc', '-q']);
  return { dir, git };
};

/** Publish a template as `github.com/<owner>/<repo>` (a bare repo). */
const publish = async (dir: string, owner: string, repo: string) => {
  const bare = path.join(root, 'github', owner, `${repo}.git`);
  fs.mkdirSync(path.dirname(bare), { recursive: true });
  await run(root).clone(dir, bare, ['--bare']);
  return bare;
};

/** An empty `github.com/<org>/<repo>`, as `POST /orgs/{org}/repos` leaves it. */
const emptyStudentRepo = async (repo: string) => {
  const bare = path.join(root, 'github', ORG, `${repo}.git`);
  fs.mkdirSync(bare, { recursive: true });
  await run(bare).init(true);
  return bare;
};

const remoteHeads = async (bare: string) =>
  parseRemoteHeads(await run(root).listRemote(['--heads', bare]));

beforeAll(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'template-push-')));
  // Route the token URLs createRepository builds to the local bare repos,
  // through the global git config of a temporary HOME. Not GIT_CONFIG_* env
  // vars: simple-git (4+) removes every ambient GIT_* variable from the git
  // processes it starts, but leaves HOME and XDG_CONFIG_HOME alone.
  const home = path.join(root, 'home');
  fs.mkdirSync(home);
  fs.writeFileSync(
    path.join(home, '.gitconfig'),
    `[url "file://${root}/github/"]\n\tinsteadOf = https://x-access-token:${TOKEN}@github.com/\n`
  );
  for (const key of ['HOME', 'XDG_CONFIG_HOME']) {
    savedEnv[key] = process.env[key];
  }
  process.env.HOME = home;
  process.env.XDG_CONFIG_HOME = path.join(home, '.config');
  originalCwd = process.cwd;
  process.cwd = () => root;
});

afterAll(() => {
  process.cwd = originalCwd;
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  fs.rmSync(root, { recursive: true, force: true });
});

beforeEach(() => {
  vi.clearAllMocks();
  provider.createRepository.mockResolvedValue({ id: '42' });
  provider.getRepository.mockResolvedValue({ id: '42' });
  provider.createPullRequest.mockResolvedValue({ id: 1, number: 1, url: '' });
  provider.getAccessToken.mockResolvedValue(TOKEN);
  provider.listPulls.mockResolvedValue({ data: [] });
  provider.getOctokit.mockResolvedValue({ rest: { pulls: { list: provider.listPulls } } });
});

describe('parseRemoteHeads', () => {
  it('reads branch names and commits from ls-remote output', () => {
    const heads = parseRemoteHeads(
      'aaa\trefs/heads/main\nbbb\trefs/heads/feedback\nccc\trefs/tags/v1\n'
    );
    expect([...heads]).toEqual([
      ['main', 'aaa'],
      ['feedback', 'bbb'],
    ]);
    expect(parseRemoteHeads('').size).toBe(0);
  });
});

describe('pushBranchInChunks', () => {
  it('pushes a template under the budget in one push', async () => {
    const { git } = await makeTemplate('small', [1000, 1000]);
    const bare = await emptyStudentRepo('small-target');
    await git.branch(['-M', 'main']);

    const pushes = await pushBranchInChunks(git, { remote: bare, branch: 'main' });

    expect(pushes).toBe(1);
    expect((await remoteHeads(bare)).get('main')).toBe((await git.revparse(['main'])).trim());
  });

  it('pushes a template over the budget in parts, each under it', async () => {
    const { git } = await makeTemplate('big', [40_000, 40_000, 40_000, 40_000, 40_000]);
    const bare = await emptyStudentRepo('big-target');
    await git.branch(['-M', 'main']);
    const pushSpy = vi.spyOn(git, 'push');

    // Two 40 KB commits fit in 100 KB, three do not.
    const pushes = await pushBranchInChunks(git, {
      remote: bare,
      branch: 'main',
      budgetBytes: 100_000,
    });

    expect(pushes).toBe(3);
    const commits = (await git.raw(['rev-list', '--reverse', 'main'])).trim().split('\n');
    expect(pushSpy.mock.calls.map(call => (call as unknown[])[1])).toEqual([
      `${commits[1]}:refs/heads/main`,
      `${commits[3]}:refs/heads/main`,
      'main',
    ]);
    expect((await remoteHeads(bare)).get('main')).toBe(commits[4]);
  });

  it('pushes a single commit bigger than the budget on its own', async () => {
    const { git } = await makeTemplate('one-huge', [10_000, 300_000, 10_000]);
    const bare = await emptyStudentRepo('one-huge-target');
    await git.branch(['-M', 'main']);

    const pushes = await pushBranchInChunks(git, {
      remote: bare,
      branch: 'main',
      budgetBytes: 100_000,
    });

    expect(pushes).toBe(3);
    expect((await remoteHeads(bare)).get('main')).toBe((await git.revparse(['main'])).trim());
  });

  it('continues from the part a stopped run already pushed', async () => {
    const { git } = await makeTemplate('resume', [40_000, 40_000, 40_000, 40_000]);
    const bare = await emptyStudentRepo('resume-target');
    await git.branch(['-M', 'main']);
    const commits = (await git.raw(['rev-list', '--reverse', 'main'])).trim().split('\n');
    await git.push(bare, `+${commits[1]}:refs/heads/main`);

    const pushes = await pushBranchInChunks(git, {
      remote: bare,
      branch: 'main',
      budgetBytes: 100_000,
      alreadyPushed: commits[1],
    });

    expect(pushes).toBe(1);
    expect((await remoteHeads(bare)).get('main')).toBe(commits[3]);
  });
});

describe('isAncestor', () => {
  it('is true for the branch and its history, false otherwise', async () => {
    const { git } = await makeTemplate('ancestry', [10, 10]);
    const [first, second] = (await git.raw(['rev-list', '--reverse', 'master'])).trim().split('\n');

    expect(await isAncestor(git, first, 'master')).toBe(true);
    expect(await isAncestor(git, second, 'master')).toBe(true);
    await git.checkout(['-b', 'other', first]);
    await git.commit('student work', undefined, { '--allow-empty': null });
    const other = (await git.revparse(['other'])).trim();
    expect(await isAncestor(git, other, 'master')).toBe(false);
    expect(await isAncestor(git, 'f'.repeat(40), 'master')).toBe(false);
  });
});

describe('usesLfs', () => {
  it('reads the root .gitattributes', async () => {
    const lfs = await makeTemplate('lfs', [10], dir =>
      fs.writeFileSync(
        path.join(dir, '.gitattributes'),
        '*.uasset filter=lfs diff=lfs merge=lfs -text\n'
      )
    );
    const plain = await makeTemplate('plain', [10]);

    expect(await usesLfs(lfs.git)).toBe(true);
    expect(await usesLfs(plain.git)).toBe(false);
  });
});

describe('createRepository', () => {
  const create = createAndSetUp;

  it('copies the template and sets up main, feedback and updates', async () => {
    const { dir, git } = await makeTemplate('lab', [1000, 1000]);
    await publish(dir, 'instructor', 'lab');
    const target = await emptyStudentRepo('lab-ada');

    await expect(create('lab-ada', 'lab')).resolves.toBe('42');

    const heads = await remoteHeads(target);
    expect([...heads.keys()].sort()).toEqual(['feedback', 'main', 'updates']);
    const templateTip = (await git.revparse(['master'])).trim();
    expect(heads.get('feedback')).toBe(templateTip);
    const remote = run(target);
    expect((await remote.raw(['rev-parse', 'main^'])).trim()).toBe(templateTip);
    // The whole tree, not just the top-level files the sparse clone checked out.
    expect(await remote.raw(['ls-tree', '-r', '--name-only', 'main'])).toContain(
      'Content/asset1.uasset'
    );
    expect(provider.createPullRequest).toHaveBeenCalledWith(
      ORG,
      'lab-ada',
      'feedback',
      'main',
      'Feedback',
      expect.any(String)
    );
    expect(provider.protectBranch).toHaveBeenCalledWith(ORG, 'lab-ada', 'updates');
    expect(fs.existsSync(path.join(root, 'repos', 'lab-ada'))).toBe(false);
  });

  it('finishes a copy that stopped partway through the template history', async () => {
    const { dir, git } = await makeTemplate('lyra', [1000, 1000, 1000]);
    await publish(dir, 'instructor', 'lyra');
    const target = await emptyStudentRepo('lyra-kaz');
    const first = (await git.raw(['rev-list', '--reverse', 'master'])).trim().split('\n')[0];
    await git.push(target, `+${first}:refs/heads/main`);

    await create('lyra-kaz', 'lyra');

    const heads = await remoteHeads(target);
    expect([...heads.keys()].sort()).toEqual(['feedback', 'main', 'updates']);
    expect(heads.get('feedback')).toBe((await git.revparse(['master'])).trim());
  });

  it('leaves a main branch that is not the template alone', async () => {
    const { dir } = await makeTemplate('essay', [1000]);
    await publish(dir, 'instructor', 'essay');
    const target = await emptyStudentRepo('essay-bo');
    const other = await makeTemplate('student-work', [500]);
    await other.git.push(target, '+master:refs/heads/main');
    const before = await remoteHeads(target);

    await create('essay-bo', 'essay');

    expect(await remoteHeads(target)).toEqual(before);
    expect(provider.createPullRequest).not.toHaveBeenCalled();
  });

  it('mints its own installation token', async () => {
    const { dir } = await makeTemplate('token', [100]);
    await publish(dir, 'instructor', 'token');
    await emptyStudentRepo('token-di');

    await create('token-di', 'token');

    expect(provider.getAccessToken).toHaveBeenCalledTimes(1);
  });

  it('leaves a fully set-up repository branches alone, only making sure of protection', async () => {
    const { dir, git } = await makeTemplate('done', [1000]);
    await publish(dir, 'instructor', 'done');
    const target = await emptyStudentRepo('done-ed');
    for (const branch of ['main', 'feedback', 'updates']) {
      await git.push(target, `+master:refs/heads/${branch}`);
    }
    const before = await remoteHeads(target);
    provider.listPulls.mockResolvedValue({ data: [{ number: 7 }] });

    await create('done-ed', 'done');

    expect(await remoteHeads(target)).toEqual(before);
    expect(provider.createPullRequest).not.toHaveBeenCalled();
    expect(provider.protectBranch).toHaveBeenCalledWith(ORG, 'done-ed', 'updates');
  });

  /**
   * A run that pushed `updates` and was then throttled on the protect call
   * used to leave a repository the retry skipped as "already has branches":
   * `updates` was never protected.
   */
  it('finishes protection on retry after the protect call was throttled', async () => {
    const { dir } = await makeTemplate('throttled', [1000]);
    await publish(dir, 'instructor', 'throttled');
    const target = await emptyStudentRepo('throttled-fe');
    const secondaryLimit = Object.assign(
      new Error('You have exceeded a secondary rate limit. Please wait a few minutes.'),
      { name: 'HttpError', status: 403 }
    );
    provider.protectBranch.mockRejectedValueOnce(secondaryLimit);

    await expect(create('throttled-fe', 'throttled')).rejects.toBe(secondaryLimit);
    const afterFirst = await remoteHeads(target);
    expect([...afterFirst.keys()].sort()).toEqual(['feedback', 'main', 'updates']);

    provider.listPulls.mockResolvedValue({ data: [{ number: 1 }] });
    provider.createPullRequest.mockClear();
    await expect(create('throttled-fe', 'throttled')).resolves.toBe('42');

    expect(await remoteHeads(target)).toEqual(afterFirst);
    expect(provider.protectBranch).toHaveBeenCalledTimes(2);
    expect(provider.createPullRequest).not.toHaveBeenCalled();
  });

  it('fails the attempt when the Feedback pull request is throttled, instead of skipping it', async () => {
    const { dir } = await makeTemplate('prlimit', [1000]);
    await publish(dir, 'instructor', 'prlimit');
    await emptyStudentRepo('prlimit-gu');
    const tooMany = Object.assign(new Error('API rate limit exceeded'), {
      name: 'HttpError',
      status: 429,
    });
    provider.createPullRequest.mockRejectedValueOnce(tooMany);

    await expect(create('prlimit-gu', 'prlimit')).rejects.toBe(tooMany);
  });

  it('still gives the student the repository when the Feedback pull request is refused', async () => {
    const { dir } = await makeTemplate('prrefused', [1000]);
    await publish(dir, 'instructor', 'prrefused');
    await emptyStudentRepo('prrefused-ha');
    provider.createPullRequest.mockRejectedValueOnce(
      Object.assign(new Error('Validation Failed: No commits between feedback and main'), {
        name: 'HttpError',
        status: 422,
      })
    );

    await expect(create('prrefused-ha', 'prrefused')).resolves.toBe('42');
    expect(provider.protectBranch).toHaveBeenCalledWith(ORG, 'prrefused-ha', 'updates');
  });

  /**
   * Sync and a join can each queue a run for one repo; both read it empty and
   * copy the template. The one that pushes second must not rewind `main`
   * over the first one's feedback commit, or over student work.
   */
  it('a run that read the repo empty before another run set it up leaves that set-up alone', async () => {
    const { dir } = await makeTemplate('race', [1000, 1000]);
    await publish(dir, 'instructor', 'race');
    const target = await emptyStudentRepo('race-ji');
    await create('race-ji', 'race');
    // The student's first push, on top of that set-up.
    const student = path.join(root, 'work', 'race-ji-student');
    await run(root).clone(target, student);
    await run(student).addConfig('user.name', 'Student');
    await run(student).addConfig('user.email', 'student@example.com');
    fs.writeFileSync(path.join(student, 'answer.txt'), 'my work');
    await run(student).add('.');
    await run(student).commit('my work');
    await run(student).push('origin', 'main');
    const setUp = await remoteHeads(target);
    provider.listPulls.mockResolvedValue({ data: [{ number: 1 }] });
    provider.createPullRequest.mockClear();

    // The second run's view of the repo, read before the first one pushed.
    headsRead.stale = [''];
    await expect(create('race-ji', 'race')).resolves.toBe('42');

    expect(await remoteHeads(target)).toEqual(setUp);
    expect(headsRead.stale).toEqual([]);
    expect(provider.createPullRequest).not.toHaveBeenCalled();
  });

  /** A repo another run has pushed `main` to (template plus its feedback commit) and nothing else. */
  const partWaySetUp = async (name: string) => {
    const { dir, git } = await makeTemplate(name, [1000]);
    await publish(dir, 'instructor', name);
    const target = await emptyStudentRepo(`${name}-ji`);
    await git.checkoutLocalBranch('other-run');
    await git.commit('Start your feedback space', undefined, { '--allow-empty': null });
    await git.push(target, 'other-run:refs/heads/main');
    return target;
  };

  const setUpOnly = (name: string) =>
    setUpRepository({
      classroom: { git_organization: { login: ORG, provider: 'GITHUB' } as never },
      repoName: `${name}-ji`,
      templateOwner: 'instructor',
      templateRepo: name,
      organizationGithubPlan: 'team',
    });

  it('leaves a repo another run is part-way through setting up to that run', async () => {
    const target = await partWaySetUp('part');
    const before = await remoteHeads(target);
    provider.createPullRequest.mockClear();

    // Read empty before the other run pushed: its push is refused, and the
    // restart finds only that run's `main`.
    headsRead.stale = [''];
    await expect(setUpOnly('part')).resolves.toBe('set_up_elsewhere');

    expect(await remoteHeads(target)).toEqual(before);
    expect(headsRead.stale).toEqual([]);
    expect(provider.createPullRequest).not.toHaveBeenCalled();
    expect(provider.protectBranch).not.toHaveBeenCalled();
  });

  it('pushes no second time after a refusal: the restart leaves the set-up to the other run', async () => {
    const target = await partWaySetUp('again');
    const before = await remoteHeads(target);
    provider.createPullRequest.mockClear();

    // The restart, too, reads the repo as empty (the other run's push not seen
    // yet): pushing again would be refused again, so nothing is pushed.
    headsRead.stale = ['', ''];
    await expect(setUpOnly('again')).resolves.toBe('set_up_elsewhere');

    expect(await remoteHeads(target)).toEqual(before);
    expect(headsRead.stale).toEqual([]);
    expect(provider.createPullRequest).not.toHaveBeenCalled();
  });

  it('leaves a repository with branches it did not make alone', async () => {
    const { dir, git } = await makeTemplate('quiz', [1000]);
    await publish(dir, 'instructor', 'quiz');
    const target = await emptyStudentRepo('quiz-cy');
    for (const branch of ['main', 'feedback', 'dev']) {
      await git.push(target, `+master:refs/heads/${branch}`);
    }
    const before = await remoteHeads(target);

    await create('quiz-cy', 'quiz');

    expect(await remoteHeads(target)).toEqual(before);
    expect(provider.createPullRequest).not.toHaveBeenCalled();
  });
});

/**
 * Production: runs that failed after pushing `main` and `feedback` (the old
 * `git add` of a gitignored CLASSMOJI.md) left repositories with no feedback
 * commit, no Feedback pull request and no `updates`, and every re-run skipped
 * them as "already has branches".
 */
describe('createRepository on a half-initialised repository', () => {
  const create = createAndSetUp;

  /** A template copied as far as `main` and `feedback`, both at its tip. */
  const halfInitialised = async (name: string, extra?: (dir: string) => void) => {
    const template = await makeTemplate(name, [1000, 1000], extra);
    await publish(template.dir, 'instructor', name);
    const target = await emptyStudentRepo(`${name}-student`);
    // Serve partial clones as Github does, so the blob-less clone is one.
    await run(target).addConfig('uploadpack.allowFilter', 'true');
    await run(target).addConfig('uploadpack.allowAnySHA1InWant', 'true');
    await template.git.push(target, '+master:refs/heads/main');
    await template.git.push(target, '+master:refs/heads/feedback');
    const tip = (await template.git.revparse(['master'])).trim();
    return { template, target, tip, repoName: `${name}-student` };
  };

  const expectPullRequestOpened = (repoName: string) => {
    expect(provider.listPulls).toHaveBeenCalledWith(
      expect.objectContaining({
        owner: ORG,
        repo: repoName,
        head: `${ORG}:main`,
        base: 'feedback',
      })
    );
    expect(provider.createPullRequest).toHaveBeenCalledWith(
      ORG,
      repoName,
      'feedback',
      'main',
      'Feedback',
      expect.any(String)
    );
  };

  it('adds the empty feedback commit, the pull request and updates', async () => {
    const { target, tip, repoName } = await halfInitialised('lab3');

    await expect(create(repoName, 'lab3')).resolves.toBe('42');

    const heads = await remoteHeads(target);
    expect([...heads.keys()].sort()).toEqual(['feedback', 'main', 'updates']);
    expect(heads.get('feedback')).toBe(tip);
    const remote = run(target);
    expect((await remote.raw(['rev-parse', 'main^'])).trim()).toBe(tip);
    // An empty commit: the student's tree is the template's, file for file.
    expect((await remote.raw(['log', '-1', '--format=%s', 'main'])).trim()).toBe(
      'Start your feedback space'
    );
    expect(await remote.raw(['diff', '--name-only', 'feedback', 'main'])).toBe('');
    // The rest of the tree is untouched, though the clone held only the top level.
    expect(await remote.raw(['ls-tree', '-r', '--name-only', 'main'])).toContain(
      'Content/asset1.uasset'
    );
    expect(heads.get('updates')).toBe(heads.get('main'));
    expectPullRequestOpened(repoName);
    expect(provider.protectBranch).toHaveBeenCalledWith(ORG, repoName, 'updates');
    expect(fs.existsSync(path.join(root, 'repos', repoName))).toBe(false);
  });

  it('keeps the student commits on main and adds none of its own', async () => {
    const { template, target, tip, repoName } = await halfInitialised('lab4');
    await template.git.checkout(['-b', 'student', 'master']);
    fs.writeFileSync(path.join(template.dir, 'solution.py'), 'print(1)\n');
    await template.git.add('solution.py');
    await template.git.commit('my solution');
    const studentTip = (await template.git.revparse(['student'])).trim();
    await template.git.push(target, 'student:refs/heads/main');

    await create(repoName, 'lab4');

    const heads = await remoteHeads(target);
    expect(heads.get('main')).toBe(studentTip);
    expect(heads.get('feedback')).toBe(tip);
    expect(heads.get('updates')).toBe(studentTip);
    expectPullRequestOpened(repoName);
  });

  it('does not open a second Feedback pull request', async () => {
    const { target, repoName } = await halfInitialised('lab5');
    provider.listPulls.mockResolvedValue({ data: [{ number: 7 }] });

    await create(repoName, 'lab5');

    expect(provider.listPulls).toHaveBeenCalledTimes(1);
    expect(provider.createPullRequest).not.toHaveBeenCalled();
    expect((await remoteHeads(target)).has('updates')).toBe(true);
  });

  it('still creates updates when the pull request check fails', async () => {
    const { target, repoName } = await halfInitialised('lab6');
    provider.listPulls.mockRejectedValue(new Error('Bad credentials'));

    await create(repoName, 'lab6');

    expect(provider.createPullRequest).not.toHaveBeenCalled();
    expect((await remoteHeads(target)).has('updates')).toBe(true);
  });
});

/**
 * A name the provider says is taken: the repository holding it is found and
 * handed back untouched (no token, no push, nobody added). Whether it may be
 * set up for this student or team is the workflow's claim to decide.
 */
describe('createOrFindRepository', () => {
  const find = (repoName: string) =>
    createOrFindRepository({
      classroom: { git_organization: { login: ORG, provider: 'GITHUB' } as never },
      repoName,
    });

  const nameTaken = (message: string) => Object.assign(new Error(message), { status: 422 });

  /** A repository part-way set up: setting it up would finish it. */
  const halfMade = async (name: string) => {
    const template = await makeTemplate(name, [1000]);
    await publish(template.dir, 'instructor', name);
    const target = await emptyStudentRepo(`${name}-student`);
    await template.git.push(target, '+master:refs/heads/main');
    await template.git.push(target, '+master:refs/heads/feedback');
    return { target, repoName: `${name}-student` };
  };

  it('finds a repository already there and leaves it alone', async () => {
    const { target, repoName } = await halfMade('taken1');
    const before = await remoteHeads(target);
    provider.createRepository.mockRejectedValueOnce(
      nameTaken('Repository creation failed: name already exists on this account')
    );
    provider.getRepository.mockResolvedValueOnce({ id: '77' });

    await expect(find(repoName)).resolves.toEqual({ id: '77', existed: true });

    expect(provider.getRepository).toHaveBeenCalledWith(ORG, repoName);
    expect(provider.getAccessToken).not.toHaveBeenCalled();
    expect(provider.createPullRequest).not.toHaveBeenCalled();
    expect(provider.protectBranch).not.toHaveBeenCalled();
    expect(await remoteHeads(target)).toEqual(before);
  });

  it('reads Gitlab’s wording for a taken name too', async () => {
    provider.createRepository.mockRejectedValueOnce(nameTaken('path has already been taken'));
    provider.getRepository.mockResolvedValueOnce({ id: '78' });

    await expect(find('taken2-student')).resolves.toEqual({ id: '78', existed: true });
  });

  it('says when this run created the repository', async () => {
    await expect(find('fresh1-ada')).resolves.toEqual({ id: '42', existed: false });
    expect(provider.getRepository).not.toHaveBeenCalled();
  });

  it('passes on any other refusal', async () => {
    const otherRefusal = nameTaken('Repository creation failed: name is invalid');
    provider.createRepository.mockRejectedValueOnce(otherRefusal);
    await expect(find('bad name')).rejects.toBe(otherRefusal);

    const outage = Object.assign(new Error('Server Error'), { status: 502 });
    provider.createRepository.mockRejectedValueOnce(outage);
    await expect(find('lab-ada')).rejects.toBe(outage);
    expect(provider.getRepository).not.toHaveBeenCalled();
  });
});
