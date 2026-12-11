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

/** The workflow's check on a repository that already had the name. */
const beforeReuse = vi.hoisted(() => vi.fn(async (_existingRepoId: string) => {}));

vi.mock('@trigger.dev/sdk', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

vi.mock('@classmoji/services', () => ({
  CLASSMOJI_BOT_EMAIL: 'bot@classmoji.test',
  getGitProvider: () => provider,
  redactAccessTokens: (text: string) => text,
}));

const { createRepository } = await import('../createRepository.ts');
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
      `+${commits[1]}:refs/heads/main`,
      `+${commits[3]}:refs/heads/main`,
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
  const create = (repoName: string, templateRepo: string) =>
    createRepository(
      {
        classroom: { git_organization: { login: ORG, provider: 'GITHUB' } as never },
        repoName,
        templateOwner: 'instructor',
        templateRepo,
        organizationGithubPlan: 'team',
      },
      { beforeReuse }
    );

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
  const create = (repoName: string, templateRepo: string) =>
    createRepository(
      {
        classroom: { git_organization: { login: ORG, provider: 'GITHUB' } as never },
        repoName,
        templateOwner: 'instructor',
        templateRepo,
        organizationGithubPlan: 'team',
      },
      { beforeReuse }
    );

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
 * A name the provider says is taken: the existing repository is reused only
 * once the workflow's check allows it, and left untouched when it refuses (the
 * repository is, in Classmoji, another student's, team's or classroom's).
 */
describe('createRepository on a name that is already taken', () => {
  const create = (repoName: string, templateRepo: string) =>
    createRepository(
      {
        classroom: { git_organization: { login: ORG, provider: 'GITHUB' } as never },
        repoName,
        templateOwner: 'instructor',
        templateRepo,
        organizationGithubPlan: 'team',
      },
      { beforeReuse }
    );

  const nameTaken = (message: string) => Object.assign(new Error(message), { status: 422 });

  /** A repository part-way set up: a reuse would finish it. */
  const halfMade = async (name: string) => {
    const template = await makeTemplate(name, [1000]);
    await publish(template.dir, 'instructor', name);
    const target = await emptyStudentRepo(`${name}-student`);
    await template.git.push(target, '+master:refs/heads/main');
    await template.git.push(target, '+master:refs/heads/feedback');
    return { target, repoName: `${name}-student` };
  };

  it('leaves the repository alone when the check refuses it', async () => {
    const { target, repoName } = await halfMade('taken1');
    const before = await remoteHeads(target);
    provider.createRepository.mockRejectedValueOnce(
      nameTaken('Repository creation failed: name already exists on this account')
    );
    provider.getRepository.mockResolvedValueOnce({ id: '77' });
    const conflict = Object.assign(new Error('taken'), { code: 'GIT_REPO_OWNER_CONFLICT' });
    beforeReuse.mockRejectedValueOnce(conflict);

    await expect(create(repoName, 'taken1')).rejects.toBe(conflict);

    expect(beforeReuse).toHaveBeenCalledWith('77');
    expect(provider.getAccessToken).not.toHaveBeenCalled();
    expect(provider.createPullRequest).not.toHaveBeenCalled();
    expect(provider.protectBranch).not.toHaveBeenCalled();
    expect(await remoteHeads(target)).toEqual(before);
  });

  it('reuses it when the check allows it (Gitlab wording too)', async () => {
    const { target, repoName } = await halfMade('taken2');
    provider.createRepository.mockRejectedValueOnce(nameTaken('path has already been taken'));
    provider.getRepository.mockResolvedValueOnce({ id: '78' });

    await expect(create(repoName, 'taken2')).resolves.toBe('78');

    expect(beforeReuse).toHaveBeenCalledWith('78');
    // The half-made repository is finished, as before the check existed.
    expect((await remoteHeads(target)).has('updates')).toBe(true);
  });

  it('is not asked about a repository this run created', async () => {
    const { dir } = await makeTemplate('fresh1', [1000]);
    await publish(dir, 'instructor', 'fresh1');
    await emptyStudentRepo('fresh1-ada');

    await expect(create('fresh1-ada', 'fresh1')).resolves.toBe('42');
    expect(beforeReuse).not.toHaveBeenCalled();
  });
});
