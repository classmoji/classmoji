import { describe, it, expect, vi, beforeEach } from 'vitest';

// Phase-0 plumbing tests for ContentService (moved here from @classmoji/content):
// - uploadBatch's extended return shape (per-file blob shas)
// - ref-bearing reads bypass the org:repo:path cache entirely (no serve, no store)
// - branch-writing put targets the branch and leaves main's cache untouched
// - createBranch / deleteBranch / mergeBranch thin wrappers over the Git
//   refs + merge APIs, with mergeBranch surfacing 409 conflicts distinctly.
// The git provider and Prisma are mocked; every test uses its own repo name so
// the module-level 60s response cache can't leak state between tests.

const requestMock = vi.fn();
// Separate from `requestMock` on purpose: a test that makes every request fail
// must still fail on the write it is about, not on the branch lookup before it.
const getDefaultBranchMock = vi.fn();

vi.mock('../../git/index.ts', () => ({
  getGitProvider: () => ({
    getOctokit: async () => ({ request: (...args: unknown[]) => requestMock(...args) }),
    getDefaultBranch: (...args: unknown[]) => getDefaultBranchMock(...args),
  }),
}));

vi.mock('@classmoji/database', () => ({
  default: () => ({
    gitOrganization: {
      findFirst: vi.fn(),
    },
  }),
}));

const { ContentService } = await import('../ContentService.ts');
const { RepoFileTooLargeError, isCommitTooLargeRefusal } = await import('../repoLimits.ts');
const { FileRefusedError } = await import('../utils/validateFile.ts');

const gitOrganization = { provider: 'GITHUB', login: 'test-org' };

type RequestParams = Record<string, unknown> & { ref?: string; content?: string; path?: string };

/** Count calls to the Contents GET endpoint, split by ref-bearing vs main */
function contentsGetCalls() {
  const calls = requestMock.mock.calls.filter(
    ([route]) => route === 'GET /repos/{owner}/{repo}/contents/{path}'
  );
  return {
    total: calls.length,
    withRef: calls.filter(([, params]) => (params as RequestParams).ref !== undefined).length,
    withoutRef: calls.filter(([, params]) => (params as RequestParams).ref === undefined).length,
  };
}

beforeEach(() => {
  requestMock.mockReset();
  getDefaultBranchMock.mockReset();
  getDefaultBranchMock.mockResolvedValue('main');
});

describe('uploadBatch', () => {
  it('returns commit, filesUploaded, and per-file blob shas', async () => {
    requestMock.mockImplementation(async (route: string, params: RequestParams) => {
      switch (route) {
        case 'POST /repos/{owner}/{repo}/git/blobs': {
          // Derive a deterministic blob sha from the (base64) content
          const decoded = Buffer.from(String(params.content), 'base64').toString('utf-8');
          return { data: { sha: `blob-${decoded}` } };
        }
        case 'GET /repos/{owner}/{repo}/git/ref/{ref}':
          return { data: { object: { sha: 'head-commit' } } };
        case 'GET /repos/{owner}/{repo}/git/commits/{commit_sha}':
          return { data: { tree: { sha: 'base-tree' } } };
        case 'POST /repos/{owner}/{repo}/git/trees':
          return { data: { sha: 'new-tree' } };
        case 'POST /repos/{owner}/{repo}/git/commits':
          return { data: { sha: 'new-commit' } };
        case 'PATCH /repos/{owner}/{repo}/git/refs/{ref}':
          return { data: {} };
        default:
          throw new Error(`Unexpected route: ${route}`);
      }
    });

    const result = await ContentService.uploadBatch({
      gitOrganization,
      repo: 'repo-uploadbatch',
      files: [
        { path: 'pages/a/content.json', content: 'aaa' },
        { path: 'pages/a/index.html', content: 'bbb' },
      ],
      message: 'test batch',
    });

    expect(result).toEqual({
      commit: 'new-commit',
      // The new commit's root tree, for resolving folder trees by sha.
      treeSha: 'new-tree',
      filesUploaded: 2,
      files: [
        { path: 'pages/a/content.json', sha: 'blob-aaa' },
        { path: 'pages/a/index.html', sha: 'blob-bbb' },
      ],
    });
  });
});

describe('put return shape', () => {
  it("returns the new commit's root tree sha from the PUT response", async () => {
    requestMock.mockImplementation(async (route: string) => {
      if (route === 'GET /repos/{owner}/{repo}/contents/{path}') {
        throw Object.assign(new Error('Not Found'), { status: 404 });
      }
      if (route === 'PUT /repos/{owner}/{repo}/contents/{path}') {
        return {
          status: 201,
          data: {
            content: { sha: 'blob-new' },
            commit: { sha: 'commit-new', tree: { sha: 'root-tree-new' } },
          },
        };
      }
      throw new Error(`Unexpected route: ${route}`);
    });

    const result = await ContentService.put({
      gitOrganization,
      repo: 'repo-put-tree',
      path: 'slides/intro/blocks/ab12cd34.html',
      content: '<p>hi</p>',
    });

    expect(result).toStrictEqual({
      sha: 'blob-new',
      commit: 'commit-new',
      treeSha: 'root-tree-new',
    });
  });
});

describe('ref-bearing reads and the response cache', () => {
  it('getContent with ref bypasses the cache and does not poison main entries', async () => {
    const repo = 'repo-refcache-content';
    const path = 'pages/x/content.json';

    requestMock.mockImplementation(async (route: string, params: RequestParams) => {
      if (route !== 'GET /repos/{owner}/{repo}/contents/{path}') {
        throw new Error(`Unexpected route: ${route}`);
      }
      const body = params.ref ? 'branch-v1' : 'main-v1';
      const sha = params.ref ? 'sha-branch' : 'sha-main';
      return { data: { content: Buffer.from(body).toString('base64'), sha } };
    });

    // 1. Main read — hits the API and caches
    const main1 = await ContentService.getContent({ gitOrganization, repo, path });
    expect(main1).toEqual({ content: 'main-v1', sha: 'sha-main' });
    expect(contentsGetCalls().total).toBe(1);

    // 2. Ref read — must NOT be served from the main cache
    const branch = await ContentService.getContent({
      gitOrganization,
      repo,
      path,
      ref: 'preview/pages/x',
    });
    expect(branch).toEqual({ content: 'branch-v1', sha: 'sha-branch' });
    expect(contentsGetCalls().total).toBe(2);

    // 3. Main read again — served from cache (no new API call), and the ref
    //    read must not have replaced the cached main entry
    const main2 = await ContentService.getContent({ gitOrganization, repo, path });
    expect(main2).toEqual({ content: 'main-v1', sha: 'sha-main' });
    expect(contentsGetCalls().total).toBe(2);
  });

  it('getMeta with ref does not seed the main cache', async () => {
    const repo = 'repo-refcache-meta';
    const path = 'slides/y/deck.json';

    requestMock.mockImplementation(async (route: string, params: RequestParams) => {
      if (route !== 'GET /repos/{owner}/{repo}/contents/{path}') {
        throw new Error(`Unexpected route: ${route}`);
      }
      return params.ref
        ? { data: { sha: 'sha-branch', size: 20 } }
        : { data: { sha: 'sha-main', size: 10 } };
    });

    // Ref read first — must not populate the (main-keyed) cache
    const branchMeta = await ContentService.getMeta({
      gitOrganization,
      repo,
      path,
      ref: 'preview/slides/y',
    });
    expect(branchMeta).toEqual({ sha: 'sha-branch', size: 20 });

    // Main read — must hit the API (a cached branch result here would be poison)
    const mainMeta = await ContentService.getMeta({ gitOrganization, repo, path });
    expect(mainMeta).toEqual({ sha: 'sha-main', size: 10 });
    expect(contentsGetCalls()).toEqual({ total: 2, withRef: 1, withoutRef: 1 });
  });

  it('listFolder with ref bypasses the cache in both directions', async () => {
    const repo = 'repo-refcache-list';
    const path = 'pages';

    requestMock.mockImplementation(async (route: string, params: RequestParams) => {
      if (route !== 'GET /repos/{owner}/{repo}/contents/{path}') {
        throw new Error(`Unexpected route: ${route}`);
      }
      const name = params.ref ? 'branch-only.json' : 'main.json';
      return { data: [{ name, path: `${path}/${name}`, type: 'file', sha: `sha-${name}` }] };
    });

    const main1 = await ContentService.listFolder({ gitOrganization, repo, path });
    expect(main1[0]?.name).toBe('main.json');

    const branchList = await ContentService.listFolder({
      gitOrganization,
      repo,
      path,
      ref: 'preview/pages/z',
    });
    expect(branchList[0]?.name).toBe('branch-only.json');
    expect(contentsGetCalls().total).toBe(2);

    // Main again: cache hit (ref read neither served nor overwrote it)
    const main2 = await ContentService.listFolder({ gitOrganization, repo, path });
    expect(main2[0]?.name).toBe('main.json');
    expect(contentsGetCalls().total).toBe(2);
  });
});

describe('put with branch', () => {
  it('commits to the branch, checks shas on the branch, and leaves main cache entries alone', async () => {
    const repo = 'repo-branch-put';
    const path = 'pages/p/content.json';

    requestMock.mockImplementation(async (route: string, params: RequestParams) => {
      if (route === 'GET /repos/{owner}/{repo}/contents/{path}') {
        const body = params.ref ? 'branch-v1' : 'main-v1';
        const sha = params.ref ? 'sha-branch' : 'sha-main';
        return { data: { content: Buffer.from(body).toString('base64'), sha, size: body.length } };
      }
      if (route === 'PUT /repos/{owner}/{repo}/contents/{path}') {
        return { data: { content: { sha: 'sha-new' }, commit: { sha: 'commit-new' } } };
      }
      throw new Error(`Unexpected route: ${route}`);
    });

    // Seed main's cache
    await ContentService.getContent({ gitOrganization, repo, path });
    expect(contentsGetCalls().withoutRef).toBe(1);

    // Branch write with optimistic locking against the branch sha
    const result = await ContentService.put({
      gitOrganization,
      repo,
      path,
      content: 'updated',
      expectedSha: 'sha-branch',
      branch: 'preview/pages/p',
      message: 'branch write',
    });
    expect(result).toEqual({ sha: 'sha-new', commit: 'commit-new' });

    // ONE internal getMeta pre-check, reading the BRANCH (ref set), not main.
    // No second read: the expectedSha write sends the caller's sha directly
    // (true CAS — a second read would adopt a concurrent writer's sha).
    const afterPut = contentsGetCalls();
    expect(afterPut.withRef).toBe(1);
    expect(afterPut.withoutRef).toBe(1);

    // The PUT itself must carry the branch and the CALLER'S expected sha
    const putCall = requestMock.mock.calls.find(
      ([route]) => route === 'PUT /repos/{owner}/{repo}/contents/{path}'
    );
    // eslint-disable-next-line no-unsafe-optional-chaining -- pre-existing in a test; ESLint did not look through the `as` cast
    expect((putCall?.[1] as RequestParams).branch).toBe('preview/pages/p');
    // eslint-disable-next-line no-unsafe-optional-chaining -- pre-existing in a test; ESLint did not look through the `as` cast
    expect((putCall?.[1] as RequestParams).sha).toBe('sha-branch');

    // Main's cache entry survives a branch write: this read is a cache hit
    const main = await ContentService.getContent({ gitOrganization, repo, path });
    expect(main).toEqual({ content: 'main-v1', sha: 'sha-main' });
    expect(contentsGetCalls().withoutRef).toBe(1);
  });

  it('put without branch still invalidates the main cache (existing behavior)', async () => {
    const repo = 'repo-main-put';
    const path = 'pages/q/content.json';
    let mainVersion = 1;

    requestMock.mockImplementation(async (route: string) => {
      if (route === 'GET /repos/{owner}/{repo}/contents/{path}') {
        const body = `main-v${mainVersion}`;
        return {
          data: { content: Buffer.from(body).toString('base64'), sha: `sha-${body}`, size: 1 },
        };
      }
      if (route === 'PUT /repos/{owner}/{repo}/contents/{path}') {
        mainVersion += 1;
        return { data: { content: { sha: 'sha-new' }, commit: { sha: 'commit-new' } } };
      }
      throw new Error(`Unexpected route: ${route}`);
    });

    await ContentService.getContent({ gitOrganization, repo, path });
    await ContentService.put({ gitOrganization, repo, path, content: 'updated' });

    // Cache was invalidated by the default-branch write, so this refetches
    const after = await ContentService.getContent({ gitOrganization, repo, path });
    expect(after?.content).toBe('main-v2');
  });

  it('expectedSha put is a true CAS: uncached pre-check, PUT carries the CALLER sha, no second read', async () => {
    const repo = 'repo-put-cas';
    const path = 'pages/cas/content.json';

    requestMock.mockImplementation(async (route: string) => {
      if (route === 'GET /repos/{owner}/{repo}/contents/{path}') {
        const body = 'main-v1';
        return {
          data: { content: Buffer.from(body).toString('base64'), sha: 'sha-live', size: 1 },
        };
      }
      if (route === 'PUT /repos/{owner}/{repo}/contents/{path}') {
        return { data: { content: { sha: 'sha-new' }, commit: { sha: 'commit-new' } } };
      }
      throw new Error(`Unexpected route: ${route}`);
    });

    // Seed the 60s cache — the pre-check must NOT be satisfied by it.
    await ContentService.getContent({ gitOrganization, repo, path });
    expect(contentsGetCalls().total).toBe(1);

    await ContentService.put({
      gitOrganization,
      repo,
      path,
      content: 'updated',
      expectedSha: 'sha-live',
    });

    // Exactly ONE more Contents GET: the uncached pre-check. No second
    // "current sha" read — that read is what made the old flow check-then-act
    // (it would adopt a concurrent writer's sha).
    expect(contentsGetCalls().total).toBe(2);

    // The PUT sends the CALLER'S expectedSha so GitHub enforces it atomically.
    const putCall = requestMock.mock.calls.find(
      ([route]) => route === 'PUT /repos/{owner}/{repo}/contents/{path}'
    );
    // eslint-disable-next-line no-unsafe-optional-chaining -- pre-existing in a test; ESLint did not look through the `as` cast
    expect((putCall?.[1] as RequestParams).sha).toBe('sha-live');
  });

  it("a 409 from GitHub's sha precondition (lost race after the pre-check) maps to the same conflict", async () => {
    const repo = 'repo-put-cas-race';
    const path = 'pages/race/content.json';

    requestMock.mockImplementation(async (route: string) => {
      if (route === 'GET /repos/{owner}/{repo}/contents/{path}') {
        // Pre-check still sees the expected sha…
        return { data: { content: Buffer.from('x').toString('base64'), sha: 'sha-live', size: 1 } };
      }
      if (route === 'PUT /repos/{owner}/{repo}/contents/{path}') {
        // …but a concurrent writer landed between the check and the PUT.
        throw Object.assign(new Error('is at abc but expected sha-live'), { status: 409 });
      }
      throw new Error(`Unexpected route: ${route}`);
    });

    await expect(
      ContentService.put({
        gitOrganization,
        repo,
        path,
        content: 'updated',
        expectedSha: 'sha-live',
      })
    ).rejects.toMatchObject({ status: 409, message: 'File was modified by someone else' });
  });

  it('a put WITHOUT expectedSha keeps the auto-sha update path (fresh read, its sha on the PUT)', async () => {
    const repo = 'repo-put-nosha';
    const path = 'pages/nosha/content.json';

    requestMock.mockImplementation(async (route: string) => {
      if (route === 'GET /repos/{owner}/{repo}/contents/{path}') {
        return { data: { content: Buffer.from('x').toString('base64'), sha: 'sha-auto', size: 1 } };
      }
      if (route === 'PUT /repos/{owner}/{repo}/contents/{path}') {
        return { data: { content: { sha: 'sha-new' }, commit: { sha: 'commit-new' } } };
      }
      throw new Error(`Unexpected route: ${route}`);
    });

    await ContentService.put({ gitOrganization, repo, path, content: 'updated' });

    const putCall = requestMock.mock.calls.find(
      ([route]) => route === 'PUT /repos/{owner}/{repo}/contents/{path}'
    );
    // eslint-disable-next-line no-unsafe-optional-chaining -- pre-existing in a test; ESLint did not look through the `as` cast
    expect((putCall?.[1] as RequestParams).sha).toBe('sha-auto');
  });

  it('expectedSha + missing file → 409 (deleted since read), never a silent create', async () => {
    const repo = 'repo-put-deleted';
    const path = 'pages/gone/content.json';

    requestMock.mockImplementation(async (route: string) => {
      if (route === 'GET /repos/{owner}/{repo}/contents/{path}') {
        const error = Object.assign(new Error('Not Found'), { status: 404 });
        throw error;
      }
      throw new Error(`Unexpected route: ${route}`);
    });

    await expect(
      ContentService.put({
        gitOrganization,
        repo,
        path,
        content: 'resurrected?',
        expectedSha: 'sha-old',
      })
    ).rejects.toMatchObject({ status: 409, message: expect.stringContaining('deleted') });

    // Nothing was written
    expect(requestMock.mock.calls.some(([route]) => String(route).startsWith('PUT '))).toBe(false);
  });
});

describe('put expectedSha: concurrent-delete race + 422 mismatch (plan §P6)', () => {
  it('a sha-bearing PUT GitHub answers as a CREATE (201) → 409 deleted-since-read, not a silent resurrection', async () => {
    const repo = 'repo-put-201';
    const path = 'pages/racedelete/content.json';

    requestMock.mockImplementation(async (route: string) => {
      if (route === 'GET /repos/{owner}/{repo}/contents/{path}') {
        // Pre-check still sees the file present with the expected sha…
        return { data: { content: Buffer.from('x').toString('base64'), sha: 'sha-live', size: 1 } };
      }
      if (route === 'PUT /repos/{owner}/{repo}/contents/{path}') {
        // …but it was DELETED before the PUT landed, so GitHub CREATED it (201).
        return {
          status: 201,
          data: { content: { sha: 'sha-new' }, commit: { sha: 'commit-new' } },
        };
      }
      throw new Error(`Unexpected route: ${route}`);
    });

    await expect(
      ContentService.put({
        gitOrganization,
        repo,
        path,
        content: 'resurrected?',
        expectedSha: 'sha-live',
      })
    ).rejects.toMatchObject({ status: 409, message: expect.stringContaining('deleted') });
  });

  it('a 200 update under expectedSha is NOT mistaken for a create', async () => {
    const repo = 'repo-put-200';
    const path = 'pages/ok/content.json';

    requestMock.mockImplementation(async (route: string) => {
      if (route === 'GET /repos/{owner}/{repo}/contents/{path}') {
        return { data: { content: Buffer.from('x').toString('base64'), sha: 'sha-live', size: 1 } };
      }
      if (route === 'PUT /repos/{owner}/{repo}/contents/{path}') {
        return {
          status: 200,
          data: { content: { sha: 'sha-new' }, commit: { sha: 'commit-new' } },
        };
      }
      throw new Error(`Unexpected route: ${route}`);
    });

    const result = await ContentService.put({
      gitOrganization,
      repo,
      path,
      content: 'updated',
      expectedSha: 'sha-live',
    });
    expect(result).toMatchObject({ sha: 'sha-new', commit: 'commit-new' });
  });

  it("GitHub's 422 sha-mismatch variant under expectedSha maps to the same 409 conflict", async () => {
    const repo = 'repo-put-422';
    const path = 'pages/mismatch/content.json';

    requestMock.mockImplementation(async (route: string) => {
      if (route === 'GET /repos/{owner}/{repo}/contents/{path}') {
        return { data: { content: Buffer.from('x').toString('base64'), sha: 'sha-live', size: 1 } };
      }
      if (route === 'PUT /repos/{owner}/{repo}/contents/{path}') {
        throw Object.assign(new Error('"sha" 111 does not match abc'), { status: 422 });
      }
      throw new Error(`Unexpected route: ${route}`);
    });

    await expect(
      ContentService.put({
        gitOrganization,
        repo,
        path,
        content: 'updated',
        expectedSha: 'sha-live',
      })
    ).rejects.toMatchObject({ status: 409, message: 'File was modified by someone else' });
  });

  it('an unrelated 422 (not a sha mismatch) under expectedSha still propagates raw', async () => {
    const repo = 'repo-put-422-other';
    const path = 'pages/other/content.json';

    requestMock.mockImplementation(async (route: string) => {
      if (route === 'GET /repos/{owner}/{repo}/contents/{path}') {
        return { data: { content: Buffer.from('x').toString('base64'), sha: 'sha-live', size: 1 } };
      }
      if (route === 'PUT /repos/{owner}/{repo}/contents/{path}') {
        throw Object.assign(new Error('content is too large'), { status: 422 });
      }
      throw new Error(`Unexpected route: ${route}`);
    });

    await expect(
      ContentService.put({
        gitOrganization,
        repo,
        path,
        content: 'updated',
        expectedSha: 'sha-live',
      })
    ).rejects.toMatchObject({ status: 422, message: expect.stringContaining('too large') });
  });
});

describe('put createOnly', () => {
  it('sends NO sha (no prior meta read) and creates the file', async () => {
    const repo = 'repo-createonly-ok';
    const path = 'slides/x/deck.json';

    requestMock.mockImplementation(async (route: string) => {
      if (route === 'PUT /repos/{owner}/{repo}/contents/{path}') {
        return { data: { content: { sha: 'sha-created' }, commit: { sha: 'commit-created' } } };
      }
      throw new Error(`Unexpected route: ${route}`);
    });

    const result = await ContentService.put({
      gitOrganization,
      repo,
      path,
      content: '{}',
      createOnly: true,
    });
    expect(result).toEqual({ sha: 'sha-created', commit: 'commit-created' });

    // No getMeta probe ran, and the PUT carried no sha
    expect(contentsGetCalls().total).toBe(0);
    const putCall = requestMock.mock.calls.find(([route]) => String(route).startsWith('PUT '));
    // eslint-disable-next-line no-unsafe-optional-chaining -- pre-existing in a test; ESLint did not look through the `as` cast
    expect((putCall?.[1] as RequestParams).sha).toBeUndefined();
  });

  it("maps GitHub's 422 (file exists) to a 409 existence conflict", async () => {
    const repo = 'repo-createonly-race';
    const path = 'slides/x/deck.json';

    requestMock.mockImplementation(async (route: string) => {
      if (route === 'PUT /repos/{owner}/{repo}/contents/{path}') {
        throw Object.assign(new Error('Invalid request. "sha" wasn\'t supplied.'), {
          status: 422,
        });
      }
      throw new Error(`Unexpected route: ${route}`);
    });

    await expect(
      ContentService.put({ gitOrganization, repo, path, content: '{}', createOnly: true })
    ).rejects.toMatchObject({ status: 409, message: expect.stringContaining('already exists') });
  });

  it('refuses createOnly combined with expectedSha', async () => {
    await expect(
      ContentService.put({
        gitOrganization,
        repo: 'repo-createonly-bad',
        path: 'x.json',
        content: '{}',
        createOnly: true,
        expectedSha: 'sha-1',
      })
    ).rejects.toThrow('mutually exclusive');
  });
});

describe('uploadBatch primeCache', () => {
  function mockBatchRoutes() {
    requestMock.mockImplementation(async (route: string, params: RequestParams) => {
      switch (route) {
        case 'POST /repos/{owner}/{repo}/git/blobs': {
          const decoded = Buffer.from(String(params.content), 'base64').toString('utf-8');
          return { data: { sha: `blob-${decoded}` } };
        }
        case 'GET /repos/{owner}/{repo}/git/ref/{ref}':
          return { data: { object: { sha: 'head-commit' } } };
        case 'GET /repos/{owner}/{repo}/git/commits/{commit_sha}':
          return { data: { tree: { sha: 'base-tree' } } };
        case 'POST /repos/{owner}/{repo}/git/trees':
          return { data: { sha: 'new-tree' } };
        case 'POST /repos/{owner}/{repo}/git/commits':
          return { data: { sha: 'new-commit' } };
        case 'PATCH /repos/{owner}/{repo}/git/refs/{ref}':
          return { data: {} };
        case 'GET /repos/{owner}/{repo}/contents/{path}':
          // A post-write API read would serve STALE content (Contents-API lag)
          return {
            data: { content: Buffer.from('stale-from-api').toString('base64'), sha: 'sha-stale' },
          };
        default:
          throw new Error(`Unexpected route: ${route}`);
      }
    });
  }

  it('primeCache:true makes a same-process read-after-write coherent (no API read)', async () => {
    const repo = 'repo-primecache-on';
    const path = 'slides/p/deck.json';
    mockBatchRoutes();

    await ContentService.uploadBatch({
      gitOrganization,
      repo,
      files: [{ path, content: '{"fresh":true}' }],
      message: 'save',
      primeCache: true,
    });

    const read = await ContentService.getContent({ gitOrganization, repo, path });
    expect(read).toEqual({ content: '{"fresh":true}', sha: 'blob-{"fresh":true}' });
    expect(contentsGetCalls().total).toBe(0); // cache hit — API never touched
  });

  it('without primeCache the post-write read still goes to the API (unchanged)', async () => {
    const repo = 'repo-primecache-off';
    const path = 'slides/p/deck.json';
    mockBatchRoutes();

    await ContentService.uploadBatch({
      gitOrganization,
      repo,
      files: [{ path, content: '{"fresh":true}' }],
      message: 'save',
    });

    const read = await ContentService.getContent({ gitOrganization, repo, path });
    expect(read?.content).toBe('stale-from-api');
    expect(contentsGetCalls().total).toBe(1);
  });

  it('primeCache is scoped to main — branch batches prime nothing', async () => {
    const repo = 'repo-primecache-branch';
    const path = 'slides/p/deck.json';
    mockBatchRoutes();

    await ContentService.uploadBatch({
      gitOrganization,
      repo,
      files: [{ path, content: '{"fresh":true}' }],
      branch: 'preview/slides/p',
      message: 'save',
      primeCache: true,
    });

    const read = await ContentService.getContent({ gitOrganization, repo, path });
    expect(read?.content).toBe('stale-from-api');
    expect(contentsGetCalls().total).toBe(1);
  });
});

describe('branch lifecycle wrappers', () => {
  it('createBranch creates refs/heads/<branch> at fromSha', async () => {
    requestMock.mockResolvedValue({
      data: { ref: 'refs/heads/preview/slides/intro', object: { sha: 'from-sha' } },
    });

    const result = await ContentService.createBranch({
      gitOrganization,
      repo: 'repo-branches',
      branch: 'preview/slides/intro',
      fromSha: 'from-sha',
    });

    expect(requestMock).toHaveBeenCalledWith('POST /repos/{owner}/{repo}/git/refs', {
      owner: 'test-org',
      repo: 'repo-branches',
      ref: 'refs/heads/preview/slides/intro',
      sha: 'from-sha',
    });
    expect(result).toEqual({ ref: 'refs/heads/preview/slides/intro', sha: 'from-sha' });
  });

  it('deleteBranch deletes heads/<branch>', async () => {
    requestMock.mockResolvedValue({ status: 204 });

    const result = await ContentService.deleteBranch({
      gitOrganization,
      repo: 'repo-branches',
      branch: 'preview/slides/intro',
    });

    expect(requestMock).toHaveBeenCalledWith('DELETE /repos/{owner}/{repo}/git/refs/{ref}', {
      owner: 'test-org',
      repo: 'repo-branches',
      ref: 'heads/preview/slides/intro',
    });
    expect(result).toEqual({ deleted: true });
  });

  it('mergeBranch returns merged sha on a 201 merge commit', async () => {
    requestMock.mockResolvedValue({ status: 201, data: { sha: 'merge-commit-sha' } });

    const result = await ContentService.mergeBranch({
      gitOrganization,
      repo: 'repo-branches',
      base: 'main',
      head: 'preview/slides/intro',
      message: 'Accept preview',
    });

    expect(requestMock).toHaveBeenCalledWith('POST /repos/{owner}/{repo}/merges', {
      owner: 'test-org',
      repo: 'repo-branches',
      base: 'main',
      head: 'preview/slides/intro',
      commit_message: 'Accept preview',
    });
    expect(result).toEqual({ merged: true, sha: 'merge-commit-sha' });
  });

  it('mergeBranch treats 204 (already merged) as a merge that changed nothing', async () => {
    requestMock.mockResolvedValue({ status: 204, data: undefined });

    const result = await ContentService.mergeBranch({
      gitOrganization,
      repo: 'repo-branches',
      base: 'main',
      head: 'preview/slides/intro',
    });

    expect(result).toEqual({ merged: true, noop: true });
  });

  it('mergeBranch surfaces a 409 merge conflict distinctly instead of throwing', async () => {
    const conflict = Object.assign(new Error('Merge conflict'), { status: 409 });
    requestMock.mockRejectedValue(conflict);

    const result = await ContentService.mergeBranch({
      gitOrganization,
      repo: 'repo-branches',
      base: 'main',
      head: 'preview/slides/intro',
    });

    expect(result).toEqual({ merged: false, conflict: true });
  });

  it('mergeBranch rethrows non-conflict errors', async () => {
    const missing = Object.assign(new Error('Base does not exist'), { status: 404 });
    requestMock.mockRejectedValue(missing);

    await expect(
      ContentService.mergeBranch({
        gitOrganization,
        repo: 'repo-branches',
        base: 'main',
        head: 'preview/slides/intro',
      })
    ).rejects.toThrow('Base does not exist');
  });
});

describe('compareBranches', () => {
  it('maps the compare payload to ahead/behind counts, shas, and dated commits', async () => {
    requestMock.mockResolvedValue({
      data: {
        ahead_by: 2,
        behind_by: 1,
        base_commit: { sha: 'main-head' },
        merge_base_commit: { sha: 'fork-point' },
        commits: [
          { sha: 'c1', commit: { committer: { date: '2026-08-01T10:00:00Z' } } },
          { sha: 'c2', commit: { author: { date: '2026-08-01T11:00:00Z' } } }, // no committer → author
        ],
      },
    });

    const result = await ContentService.compareBranches({
      gitOrganization,
      repo: 'repo-compare',
      base: 'main',
      head: 'preview/pages/syllabus',
    });

    expect(requestMock).toHaveBeenCalledWith('GET /repos/{owner}/{repo}/compare/{basehead}', {
      owner: 'test-org',
      repo: 'repo-compare',
      basehead: 'main...preview/pages/syllabus',
    });
    expect(result).toEqual({
      ahead_by: 2,
      behind_by: 1,
      base_sha: 'main-head',
      head_sha: 'c2', // head's HEAD = last listed commit when ahead
      merge_base_sha: 'fork-point',
      commits: [
        { sha: 'c1', date: '2026-08-01T10:00:00Z' },
        { sha: 'c2', date: '2026-08-01T11:00:00Z' },
      ],
    });
  });

  it('falls back to the merge base for head_sha when no commits are listed', async () => {
    requestMock.mockResolvedValue({
      data: {
        ahead_by: 0,
        behind_by: 3,
        base_commit: { sha: 'main-head' },
        merge_base_commit: { sha: 'stale-head' },
        commits: [],
      },
    });

    const result = await ContentService.compareBranches({
      gitOrganization,
      repo: 'repo-compare',
      base: 'main',
      head: 'stale-branch',
    });

    // A strictly-behind head's HEAD IS the merge base, not main's HEAD.
    expect(result?.head_sha).toBe('stale-head');
  });

  it('resolves main HEAD via a self-compare (base_sha with zero commits)', async () => {
    requestMock.mockResolvedValue({
      data: {
        ahead_by: 0,
        behind_by: 0,
        base_commit: { sha: 'main-head' },
        merge_base_commit: { sha: 'main-head' },
        commits: [],
      },
    });

    const result = await ContentService.compareBranches({
      gitOrganization,
      repo: 'repo-compare',
      base: 'main',
      head: 'main',
    });

    expect(result?.base_sha).toBe('main-head');
    expect(result?.head_sha).toBe('main-head');
    expect(result?.ahead_by).toBe(0);
  });

  it('returns null on 404 (head branch does not exist)', async () => {
    const missing = Object.assign(new Error('Not Found'), { status: 404 });
    requestMock.mockRejectedValue(missing);

    const result = await ContentService.compareBranches({
      gitOrganization,
      repo: 'repo-compare',
      base: 'main',
      head: 'preview/pages/ghost',
    });

    expect(result).toBeNull();
  });

  it('rethrows non-404 errors', async () => {
    const boom = Object.assign(new Error('Server error'), { status: 500 });
    requestMock.mockRejectedValue(boom);

    await expect(
      ContentService.compareBranches({
        gitOrganization,
        repo: 'repo-compare',
        base: 'main',
        head: 'preview/pages/syllabus',
      })
    ).rejects.toThrow('Server error');
  });
});

describe('getContent of a file over 1 MB (Contents API: encoding "none", empty content)', () => {
  // GitHub's Contents API serves files of 1-100 MB with `content: ""` and
  // `encoding: "none"` in its JSON form; the Git Blobs API serves them whole.
  const big = JSON.stringify({ blocks: [{ type: 'paragraph', text: 'x'.repeat(1_200_000) }] });

  it('reads the file through the Git Blobs API by its sha, text and raw', async () => {
    requestMock.mockImplementation(async (route: string, params: RequestParams) => {
      if (route === 'GET /repos/{owner}/{repo}/contents/{path}') {
        return {
          data: {
            type: 'file',
            encoding: 'none',
            content: '',
            size: Buffer.byteLength(big),
            sha: 'big-sha',
          },
        };
      }
      expect(route).toBe('GET /repos/{owner}/{repo}/git/blobs/{file_sha}');
      expect(params).toMatchObject({ repo: 'repo-big', file_sha: 'big-sha' });
      const base64 = Buffer.from(big).toString('base64');
      return { data: { content: `${base64.slice(0, 60)}\n${base64.slice(60)}`, sha: 'big-sha' } };
    });

    const text = await ContentService.getContent({
      gitOrganization,
      repo: 'repo-big',
      path: 'pages/a/content.json',
      skipCache: true,
    });
    expect(text).toEqual({ content: big, sha: 'big-sha' });

    const raw = await ContentService.getContent({
      gitOrganization,
      repo: 'repo-big',
      path: 'pages/a/content.json',
      raw: true,
      skipCache: true,
    });
    expect(raw).toEqual({ content: Buffer.from(big).toString('base64'), sha: 'big-sha' });
  });

  it('an empty file stays empty (no blob read)', async () => {
    requestMock.mockResolvedValue({
      data: { type: 'file', encoding: 'base64', content: '', size: 0, sha: 'empty-sha' },
    });
    const read = await ContentService.getContent({
      gitOrganization,
      repo: 'repo-empty',
      path: 'pages/a/content.json',
      skipCache: true,
    });
    expect(read).toEqual({ content: '', sha: 'empty-sha' });
    expect(requestMock).toHaveBeenCalledTimes(1);
  });

  it('a large file is never kept in the response cache (each read goes to GitHub)', async () => {
    // A 1.2 MB binary read raw, as the slides file route does: caching it
    // would keep the whole base64 resident for the cache's lifetime.
    const bytes = Buffer.alloc(1_200_000, 7);
    requestMock.mockImplementation(async (route: string) => {
      if (route === 'GET /repos/{owner}/{repo}/contents/{path}') {
        return {
          data: { type: 'file', encoding: 'none', content: '', size: bytes.length, sha: 'mp4' },
        };
      }
      return { data: { content: bytes.toString('base64'), sha: 'mp4' } };
    });
    for (let i = 0; i < 2; i++) {
      const read = await ContentService.getContent({
        gitOrganization,
        repo: 'repo-large-cache',
        path: 'slides/demo.mp4',
        raw: true,
      });
      expect(read?.content.length).toBe(bytes.toString('base64').length);
    }
    expect(contentsGetCalls().total).toBe(2);
  });

  it('a small file is still cached (one GitHub read for two calls)', async () => {
    requestMock.mockResolvedValue({
      data: { type: 'file', encoding: 'base64', content: 'aGk=', size: 2, sha: 'small' },
    });
    for (let i = 0; i < 2; i++) {
      await ContentService.getContent({
        gitOrganization,
        repo: 'repo-small-cache',
        path: 'pages/a/content.json',
      });
    }
    expect(contentsGetCalls().total).toBe(1);
  });
});

describe('getBlobContent', () => {
  it('fetches a blob by sha via the Git Blobs API and decodes utf-8', async () => {
    requestMock.mockImplementation(async (route: string, params: RequestParams) => {
      expect(route).toBe('GET /repos/{owner}/{repo}/git/blobs/{file_sha}');
      expect(params).toMatchObject({
        owner: 'test-org',
        repo: 'repo-blob',
        file_sha: 'abc123',
      });
      // GitHub returns base64 with embedded newlines
      const base64 = Buffer.from('{"version":1,"slides":[]}', 'utf-8').toString('base64');
      return { data: { content: `${base64.slice(0, 10)}\n${base64.slice(10)}`, sha: 'abc123' } };
    });

    const result = await ContentService.getBlobContent({
      gitOrganization,
      repo: 'repo-blob',
      sha: 'abc123',
    });

    expect(result).toEqual({ content: '{"version":1,"slides":[]}', sha: 'abc123' });
    expect(requestMock).toHaveBeenCalledTimes(1);
  });

  it('never serves from or stores into the response cache (content-addressed, uncached)', async () => {
    const base64 = Buffer.from('hello', 'utf-8').toString('base64');
    requestMock.mockResolvedValue({ data: { content: base64, sha: 'blob-sha' } });

    await ContentService.getBlobContent({ gitOrganization, repo: 'repo-blob-2', sha: 'blob-sha' });
    await ContentService.getBlobContent({ gitOrganization, repo: 'repo-blob-2', sha: 'blob-sha' });

    // Two reads → two API calls (no cache layer involved).
    expect(requestMock).toHaveBeenCalledTimes(2);
  });

  it('returns null on 404 (blob not in the repo)', async () => {
    requestMock.mockRejectedValue(Object.assign(new Error('Not Found'), { status: 404 }));

    const result = await ContentService.getBlobContent({
      gitOrganization,
      repo: 'repo-blob',
      sha: 'ffffffffffffffffffffffffffffffffffffffff',
    });

    expect(result).toBeNull();
  });

  it("returns null on 422 (GitHub's malformed-sha answer)", async () => {
    requestMock.mockRejectedValue(
      Object.assign(new Error('The sha parameter must be exactly 40 characters'), { status: 422 })
    );

    const result = await ContentService.getBlobContent({
      gitOrganization,
      repo: 'repo-blob',
      sha: 'not-a-sha',
    });

    expect(result).toBeNull();
  });

  it('rethrows non-404/422 errors', async () => {
    requestMock.mockRejectedValue(Object.assign(new Error('Server error'), { status: 500 }));

    await expect(
      ContentService.getBlobContent({ gitOrganization, repo: 'repo-blob', sha: 'abc123' })
    ).rejects.toThrow('Server error');
  });
});

/**
 * copyFolder reports the DESTINATION paths it wrote, recursively.
 *
 * The count alone was never enough: the deck duplicate has to decide whether a
 * reference into another repo names a file the copy actually carries, and that
 * question is asked per path. A recursion that counted subdirectories but
 * dropped their paths would answer "not copied" for every nested asset and
 * leave the whole images folder pointing at the original deck.
 *
 * And it copies by SHA: no file is read or re-uploaded, so a file over the
 * Contents API's 1 MB read limit (or the REST write ceiling) copies like any
 * other, in one commit on the default branch.
 */
describe('copyFolder', () => {
  const MB = 1024 * 1024;
  /** The head commit's whole tree, as one recursive call returns it. */
  const WHOLE_TREE = [
    { path: 'slides', mode: '040000', type: 'tree', sha: 't-slides' },
    { path: 'slides/intro', mode: '040000', type: 'tree', sha: 't-intro' },
    { path: 'slides/intro/index.html', mode: '100644', type: 'blob', sha: 'a' },
    { path: 'slides/intro/images', mode: '040000', type: 'tree', sha: 't-images' },
    // 60 MB: the Contents API would hand back no body for this one.
    {
      path: 'slides/intro/images/clip.mp4',
      mode: '100644',
      type: 'blob',
      sha: 'c',
      size: 60 * MB,
    },
    { path: 'slides/intro/run.sh', mode: '100755', type: 'blob', sha: 'x' },
    { path: 'slides/intro/latest', mode: '120000', type: 'blob', sha: 'l' },
    { path: 'slides/intro/vendor', mode: '160000', type: 'commit', sha: 'sub' },
    // A sibling whose name STARTS with the source's — must not be carried.
    { path: 'slides/intro-old/index.html', mode: '100644', type: 'blob', sha: 'z' },
  ];

  /** The same tree one level at a time, for the truncated fallback. */
  const LEVELS: Record<string, unknown[]> = {
    'base-tree': [{ path: 'slides', mode: '040000', type: 'tree', sha: 't-slides' }],
    't-slides': [
      { path: 'intro', mode: '040000', type: 'tree', sha: 't-intro' },
      { path: 'intro-old', mode: '040000', type: 'tree', sha: 't-old' },
    ],
    't-intro': [
      { path: 'index.html', mode: '100644', type: 'blob', sha: 'a' },
      { path: 'images', mode: '040000', type: 'tree', sha: 't-images' },
      { path: 'run.sh', mode: '100755', type: 'blob', sha: 'x' },
      { path: 'latest', mode: '120000', type: 'blob', sha: 'l' },
      { path: 'vendor', mode: '160000', type: 'commit', sha: 'sub' },
    ],
    't-images': [{ path: 'clip.mp4', mode: '100644', type: 'blob', sha: 'c', size: 60 * MB }],
  };

  function mockCopyRoutes({ truncated = false, wholeTree = WHOLE_TREE } = {}) {
    getDefaultBranchMock.mockResolvedValue('master');
    requestMock.mockImplementation(async (route: string, params: RequestParams) => {
      switch (route) {
        case 'GET /repos/{owner}/{repo}/git/trees/{tree_sha}': {
          if (params.recursive) return { data: { tree: wholeTree, truncated } };
          return { data: { tree: LEVELS[String(params.tree_sha)] ?? [], truncated: false } };
        }
        case 'GET /repos/{owner}/{repo}/git/ref/{ref}':
          return { data: { object: { sha: 'head-commit' } } };
        case 'GET /repos/{owner}/{repo}/git/commits/{commit_sha}':
          return { data: { tree: { sha: 'base-tree' } } };
        case 'POST /repos/{owner}/{repo}/git/trees':
          return { data: { sha: 'new-tree' } };
        case 'POST /repos/{owner}/{repo}/git/commits':
          return { data: { sha: 'new-commit' } };
        case 'PATCH /repos/{owner}/{repo}/git/refs/{ref}':
          return { data: {} };
        case 'GET /repos/{owner}/{repo}/contents/{path}':
          return { data: [] };
        default:
          throw new Error(`unexpected route ${route}`);
      }
    });
  }

  const EXPECTED_WRITES = [
    { path: 'slides/intro-copy/index.html', mode: '100644', type: 'blob', sha: 'a' },
    { path: 'slides/intro-copy/images/clip.mp4', mode: '100644', type: 'blob', sha: 'c' },
    { path: 'slides/intro-copy/run.sh', mode: '100755', type: 'blob', sha: 'x' },
    { path: 'slides/intro-copy/latest', mode: '120000', type: 'blob', sha: 'l' },
  ];

  function committedTree() {
    return requestMock.mock.calls.find(
      ([route]) => route === 'POST /repos/{owner}/{repo}/git/trees'
    )![1] as { base_tree: string; tree: typeof EXPECTED_WRITES };
  }

  it('returns every destination path and { path, sha } it wrote, and the submodule it skipped', async () => {
    mockCopyRoutes();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const result = await ContentService.copyFolder({
      gitOrganization,
      repo: 'copyfolder-paths',
      sourcePath: 'slides/intro',
      destPath: 'slides/intro-copy',
    });

    expect(result).toEqual({
      copied: 4,
      paths: EXPECTED_WRITES.map(write => write.path),
      entries: EXPECTED_WRITES.map(({ path, sha }) => ({ path, sha })),
      skipped: ['slides/intro/vendor'],
    });
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('slides/intro/vendor'));
    warn.mockRestore();
  });

  it('commits one tree from ONE recursive tree read, modes kept, on the default branch', async () => {
    mockCopyRoutes();
    vi.spyOn(console, 'warn').mockImplementation(() => {});

    await ContentService.copyFolder({
      gitOrganization,
      repo: 'copyfolder-shas',
      sourcePath: 'slides/intro/',
      destPath: 'slides/intro-copy',
      message: 'Duplicate slides: Intro',
    });

    const routes = requestMock.mock.calls.map(([route]) => route);
    // No directory listing, so no 1,000-entry ceiling; no file bytes read or written.
    expect(routes).not.toContain('GET /repos/{owner}/{repo}/contents/{path}');
    expect(routes).not.toContain('PUT /repos/{owner}/{repo}/contents/{path}');
    expect(routes).not.toContain('POST /repos/{owner}/{repo}/git/blobs');
    const treeReads = requestMock.mock.calls.filter(
      ([route]) => route === 'GET /repos/{owner}/{repo}/git/trees/{tree_sha}'
    );
    expect(treeReads).toHaveLength(1);
    expect(treeReads[0]![1]).toMatchObject({ tree_sha: 'base-tree', recursive: '1' });
    expect(routes.filter(r => r === 'POST /repos/{owner}/{repo}/git/commits')).toHaveLength(1);

    const tree = committedTree();
    expect(tree.base_tree).toBe('base-tree');
    expect(tree.tree).toEqual(EXPECTED_WRITES);

    const refUpdate = requestMock.mock.calls.find(
      ([route]) => route === 'PATCH /repos/{owner}/{repo}/git/refs/{ref}'
    )![1] as { ref: string; sha: string };
    expect(refUpdate).toMatchObject({ ref: 'heads/master', sha: 'new-commit' });
    vi.restoreAllMocks();
  });

  it('walks the same tree a level at a time when the recursive read is truncated', async () => {
    mockCopyRoutes({ truncated: true, wholeTree: WHOLE_TREE.slice(0, 2) });
    vi.spyOn(console, 'warn').mockImplementation(() => {});

    const result = await ContentService.copyFolder({
      gitOrganization,
      repo: 'copyfolder-truncated',
      sourcePath: 'slides/intro',
      destPath: 'slides/intro-copy',
    });

    expect(result.skipped).toEqual(['slides/intro/vendor']);
    expect([...committedTree().tree].sort((a, b) => a.path.localeCompare(b.path))).toEqual(
      [...EXPECTED_WRITES].sort((a, b) => a.path.localeCompare(b.path))
    );
    // Every level came from the snapshot's tree, never the branch as it is now.
    const levelShas = requestMock.mock.calls
      .filter(
        ([route, params]) =>
          route === 'GET /repos/{owner}/{repo}/git/trees/{tree_sha}' &&
          !(params as RequestParams).recursive
      )
      .map(([, params]) => (params as RequestParams).tree_sha);
    expect(levelShas).toEqual(['base-tree', 't-slides', 't-intro', 't-images']);
    vi.restoreAllMocks();
  });

  it('drops the cached listings of the new folder and of the folder it was created in', async () => {
    mockCopyRoutes();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const repo = 'copyfolder-listing-cache';

    await ContentService.listFolder({ gitOrganization, repo, path: 'slides' });
    await ContentService.listFolder({ gitOrganization, repo, path: 'slides/intro-copy' });
    await ContentService.listFolder({ gitOrganization, repo, path: 'slides/intro-copy/images' });
    expect(contentsGetCalls().total).toBe(3);

    await ContentService.copyFolder({
      gitOrganization,
      repo,
      sourcePath: 'slides/intro',
      destPath: 'slides/intro-copy',
    });

    await ContentService.listFolder({ gitOrganization, repo, path: 'slides' });
    await ContentService.listFolder({ gitOrganization, repo, path: 'slides/intro-copy' });
    await ContentService.listFolder({ gitOrganization, repo, path: 'slides/intro-copy/images' });
    expect(contentsGetCalls().total).toBe(6);
    vi.restoreAllMocks();
  });

  it('commits nothing for an empty folder', async () => {
    mockCopyRoutes({ wholeTree: [] });

    const result = await ContentService.copyFolder({
      gitOrganization,
      repo: 'copyfolder-empty',
      sourcePath: 'slides/empty',
      destPath: 'slides/empty-copy',
    });

    expect(result).toEqual({ copied: 0, paths: [], entries: [], skipped: [] });
    expect(requestMock.mock.calls.map(([route]) => route)).not.toContain(
      'POST /repos/{owner}/{repo}/git/commits'
    );
  });
});

describe('upload with a storedName — idempotent by path', () => {
  const notFound = () => Object.assign(new Error('Not Found'), { status: 404 });

  it('stores under the exact name after checking the branch for it', async () => {
    requestMock.mockImplementation(async (route: string) => {
      if (route === 'GET /repos/{owner}/{repo}/contents/{path}') throw notFound();
      return { data: { content: { sha: 'put-sha' } } };
    });

    const result = await ContentService.upload({
      gitOrganization,
      repo: 'upload-stored-new',
      file: Buffer.from('png-bytes'),
      filename: 'Diagram.PNG',
      folder: 'pages/lab/assets',
      branch: 'main',
      storedName: 'diagram-77777777.png',
    });

    const routes = requestMock.mock.calls.map(([route]) => route);
    expect(routes).toEqual([
      'GET /repos/{owner}/{repo}/contents/{path}',
      'PUT /repos/{owner}/{repo}/contents/{path}',
    ]);
    const [, check] = requestMock.mock.calls[0] as [string, RequestParams];
    expect(check.path).toBe('pages/lab/assets/diagram-77777777.png');
    expect(check.ref).toBe('main');
    expect(result).toMatchObject({ path: 'pages/lab/assets/diagram-77777777.png', sha: 'put-sha' });
  });

  it('writes nothing when the file is already there — a retry after a landed commit', async () => {
    requestMock.mockResolvedValue({ data: { sha: 'existing-sha', size: 9 } });

    const result = await ContentService.upload({
      gitOrganization,
      repo: 'upload-stored-exists',
      file: Buffer.from('png-bytes'),
      filename: 'Diagram.PNG',
      folder: 'pages/lab/assets',
      branch: 'main',
      storedName: 'diagram-77777777.png',
    });

    expect(requestMock.mock.calls.map(([route]) => route)).toEqual([
      'GET /repos/{owner}/{repo}/contents/{path}',
    ]);
    expect(result).toEqual({
      path: 'pages/lab/assets/diagram-77777777.png',
      sha: 'existing-sha',
      url: 'https://raw.githubusercontent.com/test-org/upload-stored-exists/main/pages/lab/assets/diagram-77777777.png',
    });
  });

  it('refuses a storedName outside the sanitized alphabet', async () => {
    await expect(
      ContentService.upload({
        gitOrganization,
        repo: 'upload-stored-bad',
        file: Buffer.from('x'),
        filename: 'a.png',
        folder: 'f',
        branch: 'main',
        storedName: '../a.png',
      })
    ).rejects.toThrow(/storedName/);
    expect(requestMock).not.toHaveBeenCalled();
  });
});

describe('upload with keepName — the name as given, replacing an older copy', () => {
  const treeRoutes = (existingSha: string | null) =>
    requestMock.mockImplementation(async (route: string) => {
      switch (route) {
        case 'GET /repos/{owner}/{repo}/contents/{path}':
          if (existingSha === null) throw Object.assign(new Error('Not Found'), { status: 404 });
          return { data: { sha: existingSha, size: 9 } };
        case 'POST /repos/{owner}/{repo}/git/blobs':
          return { data: { sha: 'blob-sha' } };
        case 'GET /repos/{owner}/{repo}/git/ref/{ref}':
          return { data: { object: { sha: 'head-commit' } } };
        case 'GET /repos/{owner}/{repo}/git/commits/{commit_sha}':
          return { data: { tree: { sha: 'base-tree' } } };
        case 'POST /repos/{owner}/{repo}/git/trees':
          return { data: { sha: 'new-tree' } };
        case 'POST /repos/{owner}/{repo}/git/commits':
          return { data: { sha: 'new-commit' } };
        case 'PATCH /repos/{owner}/{repo}/git/refs/{ref}':
          return { data: {} };
        default:
          throw new Error(`Unexpected route: ${route}`);
      }
    });

  const upload = (repo: string, filename = 'Sprite_01.min.png') =>
    ContentService.upload({
      gitOrganization,
      repo,
      file: Buffer.from('png-bytes'),
      filename,
      folder: 'slides/week-1/games/minions',
      branch: 'main',
      fileTypes: 'any',
      keepName: true,
    });

  it('stores under the exact name (case, dots and underscores kept)', async () => {
    treeRoutes(null);
    const result = await upload('upload-keep-new');
    const [, tree] = requestMock.mock.calls.find(
      ([route]) => route === 'POST /repos/{owner}/{repo}/git/trees'
    ) as [string, RequestParams];
    expect((tree.tree as Array<{ path: string }>)[0].path).toBe(
      'slides/week-1/games/minions/Sprite_01.min.png'
    );
    expect(result.path).toBe('slides/week-1/games/minions/Sprite_01.min.png');
  });

  it('replaces a file with different bytes at that path', async () => {
    treeRoutes('some-older-blob');
    await upload('upload-keep-replace');
    const routes = requestMock.mock.calls.map(([route]) => route);
    expect(routes).toContain('PATCH /repos/{owner}/{repo}/git/refs/{ref}');
    expect(routes).not.toContain('PUT /repos/{owner}/{repo}/contents/{path}');
  });

  it('writes nothing when the same bytes are already there (a retried placement)', async () => {
    const { createHash } = await import('node:crypto');
    const bytes = Buffer.from('png-bytes');
    const sha = createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
    treeRoutes(sha);
    const result = await upload('upload-keep-same');
    expect(requestMock.mock.calls.map(([route]) => route)).toEqual([
      'GET /repos/{owner}/{repo}/contents/{path}',
    ]);
    expect(result.sha).toBe(sha);
  });

  it('refuses a name that is not one plain segment, before any request', async () => {
    for (const name of ['.hidden.js', 'a b.js', 'ü.js']) {
      await expect(upload('upload-keep-bad', name)).rejects.toThrow();
    }
    expect(requestMock).not.toHaveBeenCalled();
  });
});

describe('upload — one entry point, two transports', () => {
  const tooLarge = () =>
    Object.assign(new Error('Sorry, your input was too large to process.'), { status: 413 });

  it('sends a small file through ONE Contents PUT, to the branch it was given', async () => {
    requestMock.mockResolvedValue({ data: { content: { sha: 'put-sha' } } });

    const result = await ContentService.upload({
      gitOrganization,
      repo: 'upload-small',
      file: Buffer.from('png-bytes'),
      filename: 'Diagram.PNG',
      folder: 'pages/lab/assets',
      branch: 'master',
    });

    expect(requestMock).toHaveBeenCalledTimes(1);
    const [route, params] = requestMock.mock.calls[0] as [string, RequestParams];
    expect(route).toBe('PUT /repos/{owner}/{repo}/contents/{path}');
    expect(params.branch).toBe('master');
    expect(params.path).toMatch(/^pages\/lab\/assets\/\d+-diagram\.png$/);
    expect(result.sha).toBe('put-sha');
    expect(result.url).toContain('/master/');
  });

  it("writes to the repository's default branch when none is given (small file)", async () => {
    getDefaultBranchMock.mockResolvedValue('master');
    requestMock.mockResolvedValue({ data: { content: { sha: 'put-sha' } } });

    const result = await ContentService.upload({
      gitOrganization,
      repo: 'upload-default-branch',
      file: Buffer.from('png-bytes'),
      filename: 'a.png',
      folder: 'pages/lab/assets',
    });

    expect(getDefaultBranchMock).toHaveBeenCalledWith('test-org', 'upload-default-branch');
    const [, params] = requestMock.mock.calls[0] as [string, RequestParams];
    expect(params.branch).toBe('master');
    expect(result.url).toContain('/upload-default-branch/master/pages/lab/assets/');
  });

  it("writes to the repository's default branch when none is given (blob path)", async () => {
    getDefaultBranchMock.mockResolvedValue('master');
    requestMock.mockImplementation(async (route: string) => {
      switch (route) {
        case 'POST /repos/{owner}/{repo}/git/blobs':
          return { data: { sha: 'blob' } };
        case 'GET /repos/{owner}/{repo}/git/ref/{ref}':
          return { data: { object: { sha: 'head' } } };
        case 'GET /repos/{owner}/{repo}/git/commits/{commit_sha}':
          return { data: { tree: { sha: 'tree' } } };
        case 'POST /repos/{owner}/{repo}/git/trees':
          return { data: { sha: 'new-tree' } };
        case 'POST /repos/{owner}/{repo}/git/commits':
          return { data: { sha: 'new-commit' } };
        case 'PATCH /repos/{owner}/{repo}/git/refs/{ref}':
          return { data: {} };
        default:
          throw new Error(`Unexpected route: ${route}`);
      }
    });

    const result = await ContentService.upload({
      gitOrganization,
      repo: 'upload-default-branch-large',
      file: Buffer.alloc(2 * 1024 * 1024),
      filename: 'a.png',
      folder: 'f',
    });

    const refs = requestMock.mock.calls
      .filter(([route]) => String(route).includes('/git/ref'))
      .map(([, params]) => (params as RequestParams).ref);
    expect(refs).toEqual(['heads/master', 'heads/master']);
    expect(result.url).toContain('/master/');
  });

  it('does not ask for the default branch when one is given', async () => {
    requestMock.mockResolvedValue({ data: { content: { sha: 'put-sha' } } });

    await ContentService.upload({
      gitOrganization,
      repo: 'upload-explicit-branch',
      file: Buffer.from('x'),
      filename: 'a.png',
      folder: 'f',
      branch: 'preview',
    });

    expect(getDefaultBranchMock).not.toHaveBeenCalled();
    expect((requestMock.mock.calls[0]![1] as RequestParams).branch).toBe('preview');
  });

  it('refuses a file over the cap before any request, with the shared sentence', async () => {
    const error = await ContentService.upload({
      gitOrganization,
      repo: 'upload-over-cap',
      file: Buffer.alloc(35 * 1024 * 1024 + 1),
      filename: 'scan.png',
      folder: 'pages/lab/assets',
    }).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(RepoFileTooLargeError);
    expect((error as Error).message).toBe(
      'This file is larger than the 35 MB your course repository accepts.'
    );
    expect(requestMock).not.toHaveBeenCalled();
  });

  it('accepts a file exactly at the cap (and routes it to the blob path)', async () => {
    requestMock.mockImplementation(async (route: string) => {
      switch (route) {
        case 'POST /repos/{owner}/{repo}/git/blobs':
          return { data: { sha: 'blob' } };
        case 'GET /repos/{owner}/{repo}/git/ref/{ref}':
          return { data: { object: { sha: 'head' } } };
        case 'GET /repos/{owner}/{repo}/git/commits/{commit_sha}':
          return { data: { tree: { sha: 'tree' } } };
        case 'POST /repos/{owner}/{repo}/git/trees':
          return { data: { sha: 'new-tree' } };
        case 'POST /repos/{owner}/{repo}/git/commits':
          return { data: { sha: 'new-commit' } };
        case 'PATCH /repos/{owner}/{repo}/git/refs/{ref}':
          return { data: {} };
        default:
          throw new Error(`Unexpected route: ${route}`);
      }
    });

    const result = await ContentService.upload({
      gitOrganization,
      repo: 'upload-at-cap',
      file: Buffer.alloc(35 * 1024 * 1024),
      filename: 'scan.png',
      folder: 'pages/lab/assets',
    });

    expect(result.sha).toBe('blob');
    expect(requestMock.mock.calls.map(([route]) => route)).not.toContain(
      'PUT /repos/{owner}/{repo}/contents/{path}'
    );
  });

  it('maps GitHub refusing the Contents PUT as too large to the typed error', async () => {
    requestMock.mockRejectedValue(tooLarge());

    await expect(
      ContentService.upload({
        gitOrganization,
        repo: 'upload-put-refused',
        file: Buffer.from('x'),
        filename: 'a.png',
        folder: 'f',
      })
    ).rejects.toBeInstanceOf(RepoFileTooLargeError);
  });

  it('maps GitHub refusing the blob as too large to the typed error', async () => {
    requestMock.mockRejectedValue(Object.assign(new Error('Blob is too large'), { status: 422 }));

    const error = await ContentService.upload({
      gitOrganization,
      repo: 'upload-blob-refused',
      file: Buffer.alloc(2 * 1024 * 1024),
      filename: 'a.png',
      folder: 'f',
    }).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(RepoFileTooLargeError);
    expect(isCommitTooLargeRefusal(error)).toBe(true);
  });

  it('passes other GitHub errors through unchanged', async () => {
    const notFound = Object.assign(new Error('Not Found'), { status: 404 });
    requestMock.mockRejectedValue(notFound);

    await expect(
      ContentService.upload({
        gitOrganization,
        repo: 'upload-404',
        file: Buffer.from('x'),
        filename: 'a.png',
        folder: 'f',
      })
    ).rejects.toBe(notFound);
  });

  it('keeps the image/PDF allowlist by default and widens it only when asked', async () => {
    const refused = await ContentService.upload({
      gitOrganization,
      repo: 'upload-type-default',
      file: Buffer.from('x'),
      filename: 'notes.ipynb',
      folder: 'f',
    }).catch((e: unknown) => e);
    // Typed, so a route answers 415 rather than the 500 a bare Error became.
    expect(refused).toBeInstanceOf(FileRefusedError);
    expect(refused).toMatchObject({ code: 'FILE_REFUSED', reason: 'type', status: 415 });
    expect((refused as Error).message).toMatch(/^Invalid file type\. Allowed: /);
    expect(requestMock).not.toHaveBeenCalled();

    requestMock.mockResolvedValue({ data: { content: { sha: 's' } } });
    const result = await ContentService.upload({
      gitOrganization,
      repo: 'upload-type-any',
      file: Buffer.from('x'),
      filename: 'notes.ipynb',
      folder: 'f',
      fileTypes: 'any',
    });
    expect(result.path).toMatch(/^f\/\d+-notes\.ipynb$/);
  });

  it('refuses a name that is not one as a 400, and still before any request', async () => {
    const refused = await ContentService.upload({
      gitOrganization,
      repo: 'upload-bad-name',
      file: Buffer.from('x'),
      filename: 'images/a.png',
      folder: 'f',
    }).catch((e: unknown) => e);

    expect(refused).toMatchObject({ code: 'FILE_REFUSED', reason: 'name', status: 400 });
    expect(requestMock).not.toHaveBeenCalled();
  });
});

describe('uploadBatch — too-large refusal', () => {
  it('names the file GitHub refused and commits nothing', async () => {
    requestMock.mockImplementation(async (route: string, params: RequestParams) => {
      if (route === 'POST /repos/{owner}/{repo}/git/blobs') {
        const decoded = Buffer.from(String(params.content), 'base64').toString('utf-8');
        if (decoded === 'huge') {
          throw Object.assign(new Error('input was too large'), { status: 413 });
        }
        return { data: { sha: 'ok' } };
      }
      throw new Error(`Unexpected route: ${route}`);
    });

    const error = await ContentService.uploadBatch({
      gitOrganization,
      repo: 'batch-too-large',
      files: [
        { path: 'slides/x/images/small.png', content: 'small' },
        { path: 'slides/x/videos/lecture.mp4', content: 'huge' },
      ],
    }).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(RepoFileTooLargeError);
    expect((error as InstanceType<typeof RepoFileTooLargeError>).filename).toBe('lecture.mp4');
    expect((error as Error).message).toBe(
      'lecture.mp4 is larger than the 35 MB your course repository accepts.'
    );
    const routes = requestMock.mock.calls.map(([route]) => route);
    expect(routes).not.toContain('PATCH /repos/{owner}/{repo}/git/refs/{ref}');
  });
});

describe('uploadBatch — bounded blob concurrency', () => {
  /** The same happy-path Git Data answers the first uploadBatch test uses. */
  function gitRoutes(route: string) {
    switch (route) {
      case 'GET /repos/{owner}/{repo}/git/ref/{ref}':
        return { data: { object: { sha: 'head-commit' } } };
      case 'GET /repos/{owner}/{repo}/git/commits/{commit_sha}':
        return { data: { tree: { sha: 'base-tree' } } };
      case 'POST /repos/{owner}/{repo}/git/trees':
        return { data: { sha: 'new-tree' } };
      case 'POST /repos/{owner}/{repo}/git/commits':
        return { data: { sha: 'new-commit' } };
      case 'PATCH /repos/{owner}/{repo}/git/refs/{ref}':
        return { data: {} };
      default:
        throw new Error(`Unexpected route: ${route}`);
    }
  }

  it('never has more than four blob creations in flight, and keeps file order', async () => {
    // GitHub allows an installation 80 content-creating requests a minute,
    // shared by the whole org; a large import must not spend them in a burst.
    let inFlight = 0;
    let maxInFlight = 0;
    const pending: Array<() => void> = [];

    requestMock.mockImplementation(async (route: string, params: RequestParams) => {
      if (route !== 'POST /repos/{owner}/{repo}/git/blobs') return gitRoutes(route);
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      const decoded = Buffer.from(String(params.content), 'base64').toString('utf-8');
      await new Promise<void>(resolve => pending.push(resolve));
      inFlight -= 1;
      return { data: { sha: `blob-${decoded}` } };
    });

    const files = Array.from({ length: 10 }, (_, i) => ({
      path: `pages/p/f${i}.txt`,
      content: `c${i}`,
    }));
    const upload = ContentService.uploadBatch({
      gitOrganization,
      repo: 'repo-bounded-blobs',
      files,
    });

    // Release blobs LAST-started first, so completion order is not input order.
    while (true) {
      await new Promise(resolve => setTimeout(resolve, 0));
      const release = pending.pop();
      if (!release) break;
      release();
    }

    const result = await upload;
    expect(maxInFlight).toBe(4);
    expect(result.files).toEqual(files.map((file, i) => ({ path: file.path, sha: `blob-c${i}` })));
  });

  it('starts no further blobs once one has been refused', async () => {
    const started: string[] = [];
    requestMock.mockImplementation(async (route: string, params: RequestParams) => {
      if (route !== 'POST /repos/{owner}/{repo}/git/blobs') return gitRoutes(route);
      const decoded = Buffer.from(String(params.content), 'base64').toString('utf-8');
      started.push(decoded);
      if (decoded === 'c0') throw Object.assign(new Error('input was too large'), { status: 413 });
      await new Promise(resolve => setTimeout(resolve, 5));
      return { data: { sha: `blob-${decoded}` } };
    });

    const files = Array.from({ length: 10 }, (_, i) => ({
      path: `pages/p/f${i}.bin`,
      content: `c${i}`,
    }));
    await expect(
      ContentService.uploadBatch({ gitOrganization, repo: 'repo-bounded-refusal', files })
    ).rejects.toBeInstanceOf(RepoFileTooLargeError);

    // The first four started together; the refusal stopped the rest.
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(started).toEqual(['c0', 'c1', 'c2', 'c3']);
  });
});

describe('getBlobContent raw', () => {
  it("returns base64 with GitHub's line wrapping stripped", async () => {
    requestMock.mockResolvedValue({ data: { content: 'QUJD\nREVG\n' } });

    const result = await ContentService.getBlobContent({
      gitOrganization,
      repo: 'blob-raw',
      sha: 'abc',
      raw: true,
    });

    expect(result).toEqual({ content: 'QUJDREVG', sha: 'abc' });
  });
});
