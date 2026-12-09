/**
 * The content store of a git-less (NATIVE) classroom, through `ContentService`,
 * against a REAL Postgres:
 *
 *   - files round-trip in the Github shapes, their sha is git's blob sha;
 *   - `put` is a compare-and-swap (moved, deleted, create-only: 409);
 *   - delete, folder listings, copyFolder, uploadBatch (all or nothing, with
 *     its base check), upload (the proxy URL), a superseded blob still readable
 *     by sha, branches refused;
 *   - a page save and a deck save write the store, and the checkpoint's commit
 *     writes it with the outside-edit screen;
 *   - classroom X never reads or writes classroom Y's files;
 *   - blobs no file names are pruned past their TTL and bounded in bytes, so
 *     every stored blob stays within the classroom's quota;
 *   - no git provider is ever asked for (`getGitProvider` throws if it is).
 *
 * SAFETY: fixtures are namespaced with a fresh uuid and torn down in afterAll.
 * Skipped unless DATABASE_URL names a LOCAL, non-shared database.
 */

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';

vi.mock('@trigger.dev/sdk', () => ({ tasks: { trigger: vi.fn() } }));
vi.mock('../../git/index.ts', async importOriginal => ({
  ...(await importOriginal<typeof import('../../git/index.ts')>()),
  getGitProvider: () => {
    throw new Error('a git-less classroom must not ask for a git provider');
  },
}));

const DATABASE_URL = process.env.DATABASE_URL ?? '';
const isLocal = /@(localhost|127\.0\.0\.1)[:/]/.test(DATABASE_URL);
const isSharedDevDb = /\/classmoji(\?|$)/.test(DATABASE_URL);
const RUN = Boolean(DATABASE_URL) && isLocal && !isSharedDevDb;

describe.skipIf(!RUN)('git-less classroom content store, against the database', () => {
  const suite = randomUUID().slice(0, 8);
  let prisma: ReturnType<(typeof import('@classmoji/database'))['default']>;
  let ContentService: typeof import('../ContentService.ts').ContentService;
  let native: typeof import('../nativeContent.ts');
  let resolveContentBranch: typeof import('../contentBranch.ts').resolveContentBranch;
  let pageContent: typeof import('../../classmoji/pageContent.service.ts');
  let slideContent: typeof import('../../slides/slideContent.service.ts');

  type Org = {
    id: string;
    provider: string;
    login: string;
    provider_id: string | null;
  };
  const classrooms: Array<{ id: string; org: Org; repo: string }> = [];
  let userId: string;

  const makeClassroom = async (label: string) => {
    const id = randomUUID();
    const slug = `native-${label}-${suite}`;
    const org = await prisma.gitOrganization.create({
      data: { provider: 'NATIVE', provider_id: `native:${id}`, login: slug },
      select: { id: true, provider: true, login: true, provider_id: true },
    });
    await prisma.classroom.create({
      data: {
        id,
        git_org_id: org.id,
        slug,
        name: `Native ${label}`,
        content_namespace: slug,
        content_repo: `content-${slug}`,
        created_by: userId,
        plan_owner_id: userId,
      },
    });
    const entry = { id, org, repo: `content-${slug}` };
    classrooms.push(entry);
    return entry;
  };

  let X: Awaited<ReturnType<typeof makeClassroom>>;
  let Y: Awaited<ReturnType<typeof makeClassroom>>;

  beforeAll(async () => {
    prisma = (await import('@classmoji/database')).default();
    ({ ContentService } = await import('../ContentService.ts'));
    native = await import('../nativeContent.ts');
    ({ resolveContentBranch } = await import('../contentBranch.ts'));
    pageContent = await import('../../classmoji/pageContent.service.ts');
    slideContent = await import('../../slides/slideContent.service.ts');
    ({ id: userId } = await prisma.user.create({
      data: { email: `native-content-${suite}@example.test` },
      select: { id: true },
    }));
    X = await makeClassroom('x');
    Y = await makeClassroom('y');
  });

  afterAll(async () => {
    if (!prisma) return;
    for (const c of classrooms) {
      await prisma.classroom.deleteMany({ where: { id: c.id } });
      await prisma.gitOrganization.deleteMany({ where: { id: c.org.id } });
    }
    if (userId) await prisma.user.deleteMany({ where: { id: userId } });
  });

  it('round-trips a file in the Github shapes, with git blob shas', async () => {
    const written = await ContentService.put({
      gitOrganization: X.org,
      repo: X.repo,
      path: 'notes/hello.txt',
      content: 'hello',
    });
    // `printf hello | git hash-object --stdin`
    expect(written.sha).toBe('b6fc4c620b67d95f953a5c1c1230aaab5db5a1b0');
    expect(written.commit).toMatch(/^[0-9a-f]{40}$/);
    expect(
      await ContentService.getContent({
        gitOrganization: X.org,
        repo: X.repo,
        path: 'notes/hello.txt',
      })
    ).toEqual({ content: 'hello', sha: written.sha });
    expect(
      await ContentService.getContent({
        gitOrganization: X.org,
        repo: X.repo,
        path: 'notes/hello.txt',
        raw: true,
      })
    ).toEqual({
      content: Buffer.from('hello').toString('base64'),
      sha: written.sha,
    });
    expect(
      await ContentService.getMeta({
        gitOrganization: X.org,
        repo: X.repo,
        path: 'notes/hello.txt',
      })
    ).toEqual({ sha: written.sha, size: 5 });
    expect(
      await ContentService.exists({
        gitOrganization: X.org,
        repo: X.repo,
        path: 'notes/nope.txt',
      })
    ).toBe(false);
    // The login alone finds the store too (the slides proxy reads that way).
    expect(
      (
        await ContentService.getContent({
          orgLogin: X.org.login,
          repo: X.repo,
          path: 'notes/hello.txt',
        })
      )?.content
    ).toBe('hello');
    expect(await resolveContentBranch(X.org, X.org.login, X.repo)).toBe('main');
  });

  it('is a compare-and-swap: moved, deleted and create-only writes are 409', async () => {
    const path = 'cas/file.json';
    const first = await ContentService.put({
      gitOrganization: X.org,
      repo: X.repo,
      path,
      content: '1',
    });
    await expect(
      ContentService.put({
        gitOrganization: X.org,
        repo: X.repo,
        path,
        content: '2',
        expectedSha: native.gitBlobSha(Buffer.from('other')),
      })
    ).rejects.toMatchObject({ status: 409 });
    const second = await ContentService.put({
      gitOrganization: X.org,
      repo: X.repo,
      path,
      content: '2',
      expectedSha: first.sha,
    });
    await expect(
      ContentService.put({
        gitOrganization: X.org,
        repo: X.repo,
        path,
        content: '3',
        createOnly: true,
      })
    ).rejects.toMatchObject({ status: 409 });
    // The superseded version is still readable by its sha (a stale editor's merge base).
    expect(
      (
        await ContentService.getBlobContent({
          gitOrganization: X.org,
          repo: X.repo,
          sha: first.sha,
        })
      )?.content
    ).toBe('1');
    await ContentService.delete({
      gitOrganization: X.org,
      repo: X.repo,
      path,
    });
    await expect(
      ContentService.put({
        gitOrganization: X.org,
        repo: X.repo,
        path,
        content: '4',
        expectedSha: second.sha,
      })
    ).rejects.toMatchObject({ status: 409 });
    await expect(
      ContentService.delete({ gitOrganization: X.org, repo: X.repo, path })
    ).rejects.toThrow(/not found/);
  });

  it('lists folders like a git tree, copies folders, deletes folders', async () => {
    await ContentService.uploadBatch({
      gitOrganization: X.org,
      repo: X.repo,
      files: [
        { path: 'decks/a/index.html', content: '<p>a</p>' },
        { path: 'decks/a/deck.json', content: '{}' },
        {
          path: 'decks/a/img/x.png',
          content: Buffer.from([1, 2, 3]).toString('base64'),
          encoding: 'base64',
        },
      ],
    });
    const listing = await ContentService.listFolder({
      gitOrganization: X.org,
      repo: X.repo,
      path: 'decks/a',
    });
    expect(listing.map(e => [e.name, e.type])).toEqual([
      ['deck.json', 'file'],
      ['img', 'dir'],
      ['index.html', 'file'],
    ]);
    const files = await ContentService.listFolderFiles({
      gitOrganization: X.org,
      repo: X.repo,
      folder: 'decks/a',
    });
    expect(files.map(f => f.path).sort()).toEqual([
      'decks/a/deck.json',
      'decks/a/img/x.png',
      'decks/a/index.html',
    ]);

    const copy = await ContentService.copyFolder({
      gitOrganization: X.org,
      repo: X.repo,
      sourcePath: 'decks/a',
      destPath: 'decks/b',
    });
    expect(copy.copied).toBe(3);
    expect(copy.paths.sort()).toEqual([
      'decks/b/deck.json',
      'decks/b/img/x.png',
      'decks/b/index.html',
    ]);
    const png = await ContentService.getLargeContent({
      gitOrganization: X.org,
      repo: X.repo,
      path: 'decks/b/img/x.png',
    });
    expect(Buffer.from(png!.content, 'base64')).toEqual(Buffer.from([1, 2, 3]));

    const removed = await ContentService.deleteFolder({
      gitOrganization: X.org,
      repo: X.repo,
      path: 'decks/b',
    });
    expect(removed.filesDeleted).toBe(3);
    expect(
      await ContentService.listFolder({
        gitOrganization: X.org,
        repo: X.repo,
        path: 'decks/b',
      })
    ).toEqual([]);
  });

  it('writes a batch all or nothing, behind its base check', async () => {
    await expect(
      ContentService.uploadBatch({
        gitOrganization: X.org,
        repo: X.repo,
        files: [
          { path: 'batch/one.txt', content: '1' },
          { path: 'batch/two.txt', content: '2' },
        ],
        verifyBaseTree: async ({ getFileSha }) => {
          if ((await getFileSha('batch/one.txt')) === null) throw new Error('conflict');
        },
      })
    ).rejects.toThrow('conflict');
    expect(
      await ContentService.listFolderFiles({
        gitOrganization: X.org,
        repo: X.repo,
        folder: 'batch',
      })
    ).toEqual([]);
  });

  it('uploads a binary file and hands back the session-gated proxy URL', async () => {
    const result = await ContentService.upload({
      gitOrganization: X.org,
      repo: X.repo,
      file: Buffer.from([137, 80, 78, 71]),
      filename: 'Diagram.png',
      folder: 'pages/intro/assets',
    });
    expect(result.path).toMatch(/^pages\/intro\/assets\/.+\.png$/);
    expect(result.url).toContain(`/content/${X.org.login}/${X.repo}/${result.path}`);
    expect(result.sha).toBe(native.gitBlobSha(Buffer.from([137, 80, 78, 71])));
  });

  it('refuses branches, previews and paths outside the tree', async () => {
    await expect(
      ContentService.createBranch({
        gitOrganization: X.org,
        repo: X.repo,
        branch: 'preview/x',
        fromSha: 'a',
      })
    ).rejects.toMatchObject({ code: 'native_classroom' });
    expect(
      await ContentService.compareBranches({
        gitOrganization: X.org,
        repo: X.repo,
        base: 'main',
        head: 'preview/x',
      })
    ).toBeNull();
    await expect(
      ContentService.put({
        gitOrganization: X.org,
        repo: X.repo,
        path: 'a.txt',
        content: 'x',
        branch: 'preview/a',
      })
    ).rejects.toMatchObject({ code: 'native_classroom' });
    expect(
      await ContentService.getContent({
        gitOrganization: X.org,
        repo: X.repo,
        path: 'notes/hello.txt',
        ref: 'preview/x',
      })
    ).toBeNull();
    await expect(
      ContentService.put({
        gitOrganization: X.org,
        repo: X.repo,
        path: '../escape.txt',
        content: 'x',
      })
    ).rejects.toMatchObject({ status: 400 });
  });

  it('keeps classroom X and classroom Y apart', async () => {
    const secret = await ContentService.put({
      gitOrganization: X.org,
      repo: X.repo,
      path: 'pages/secret/content.json',
      content: '{"blocks":[]}',
    });
    // Y asks for X's path, X's sha, X's folder: nothing.
    expect(
      await ContentService.getContent({
        gitOrganization: Y.org,
        repo: Y.repo,
        path: 'pages/secret/content.json',
      })
    ).toBeNull();
    expect(
      await ContentService.getBlobContent({
        gitOrganization: Y.org,
        repo: Y.repo,
        sha: secret.sha,
      })
    ).toBeNull();
    expect(
      await ContentService.listFolder({
        gitOrganization: Y.org,
        repo: Y.repo,
        path: 'pages',
      })
    ).toEqual([]);
    // Naming X's repo with Y's organization still reads Y's store.
    expect(
      await ContentService.getContent({
        gitOrganization: Y.org,
        repo: X.repo,
        path: 'pages/secret/content.json',
      })
    ).toBeNull();
    // Y's write lands in Y only.
    await ContentService.put({
      gitOrganization: Y.org,
      repo: Y.repo,
      path: 'pages/secret/content.json',
      content: '{"blocks":[1]}',
    });
    expect(
      (
        await ContentService.getContent({
          gitOrganization: X.org,
          repo: X.repo,
          path: 'pages/secret/content.json',
        })
      )?.content
    ).toBe('{"blocks":[]}');
    await expect(
      ContentService.delete({
        gitOrganization: Y.org,
        repo: Y.repo,
        path: 'notes/hello.txt',
      })
    ).rejects.toThrow(/not found/);
  });

  it('saves and loads a page with no git host', async () => {
    const page = {
      title: 'Intro',
      content_path: 'pages/intro',
      classroom: {
        id: X.id,
        content_repo: X.repo,
        git_organization: X.org,
        content_key_version: 0,
      },
    } as never;
    const blocks = [
      {
        id: 'b1',
        type: 'paragraph',
        content: [{ type: 'text', text: 'Hi', styles: {} }],
        children: [],
      },
    ];
    const saved = await pageContent.savePageContent(page, blocks, {
      createOnly: true,
    });
    const loaded = await pageContent.loadPageContent(page, {
      skipCache: true,
    });
    expect(loaded.format).toBe('json');
    expect(loaded.sha).toBe(saved.sha);
    expect(JSON.stringify(loaded.blocks)).toContain('Hi');
    await expect(
      pageContent.savePageContent(page, blocks, {
        expectedSha: 'f'.repeat(40),
      })
    ).rejects.toMatchObject({
      status: 409,
    });
    await expect(pageContent.ensurePreviewBranch(page)).rejects.toMatchObject({
      code: 'native_classroom',
    });
  });

  it('saves and loads a deck with no git host', async () => {
    const slide = {
      title: 'Deck',
      kind: 'DECK',
      content_path: 'slides/deck-one',
      classroom: {
        id: X.id,
        content_repo: X.repo,
        git_organization: X.org,
        content_key_version: 0,
      },
    } as never;
    const deck = {
      version: 1,
      theme: 'white',
      slides: [{ id: 'nat00001', html: '<h1>Native</h1>' }],
    } as never;
    const first = await slideContent.saveDeck({
      slide,
      deck,
      message: 'first',
    } as never);
    expect(first.sha).toMatch(/^[0-9a-f]{40}$/);
    const loaded = await slideContent.loadDeck(slide, {} as never);
    expect(JSON.stringify(loaded.deck)).toContain('Native');
    await expect(
      slideContent.saveDeck({
        slide,
        deck,
        message: 'stale',
        expectedSha: 'f'.repeat(40),
      } as never)
    ).rejects.toThrow(/changed/);
  });

  it("commits a checkpoint's groups, leaving out one changed outside", async () => {
    const page = await ContentService.put({
      gitOrganization: X.org,
      repo: X.repo,
      path: 'pages/live/content.json',
      content: 'v1',
    });
    await ContentService.put({
      gitOrganization: X.org,
      repo: X.repo,
      path: 'pages/other/content.json',
      content: 'written outside',
    });
    const result = await native.commitGroups(X.id, [
      {
        id: 'page:1',
        files: [{ path: 'pages/live/content.json', content: 'v2' }],
        expectBase: { paths: ['pages/live/content.json'], sha: page.sha },
      },
      {
        id: 'page:2',
        files: [{ path: 'pages/other/content.json', content: 'mine' }],
        // Expected absent, but someone wrote it outside the live document.
        expectBase: { paths: ['pages/other/content.json'], sha: null },
      },
    ]);
    expect(result.included).toEqual(['page:1']);
    expect(result.excluded).toMatchObject([
      {
        id: 'page:2',
        reason: 'outside-edit',
        path: 'pages/other/content.json',
      },
    ]);
    expect(result.pushed).toBe(true);
    expect(
      (
        await ContentService.getContent({
          gitOrganization: X.org,
          repo: X.repo,
          path: 'pages/other/content.json',
        })
      )?.content
    ).toBe('written outside');

    await ContentService.put({
      gitOrganization: X.org,
      repo: X.repo,
      path: 'pages/live/content.json',
      content: 'outside',
    });
    const second = await native.commitGroups(X.id, [
      {
        id: 'page:1',
        files: [{ path: 'pages/live/content.json', content: 'v3' }],
        expectBase: {
          paths: ['pages/live/content.json'],
          sha: result.blobShas['pages/live/content.json']!,
        },
      },
    ]);
    expect(second.included).toEqual([]);
    expect(second.excluded).toMatchObject([
      { id: 'page:1', reason: 'outside-edit', headCommit: 'HEAD' },
    ]);
    expect(
      (
        await ContentService.getContent({
          gitOrganization: X.org,
          repo: X.repo,
          path: 'pages/live/content.json',
        })
      )?.content
    ).toBe('outside');
  });

  describe('orphan blobs', () => {
    const MB = 1024 * 1024;
    const hex = () => randomUUID().replace(/-/g, '').padEnd(40, '0').slice(0, 40);

    /**
     * A blob row standing for `sizeMb` stored megabytes (its size column),
     * orphaned `ageHours` ago (made then too).
     */
    const blob = async (classroomId: string, sizeMb: number, ageHours: number) => {
      const sha = hex();
      await prisma.$executeRaw`
        INSERT INTO native_content_blobs (classroom_id, sha, bytes, size, created_at, orphaned_at)
        VALUES (${classroomId}, ${sha}, ${Buffer.from('x')}, ${sizeMb * MB},
                now() - make_interval(hours => ${ageHours}),
                now() - make_interval(hours => ${ageHours}))`;
      return sha;
    };
    const orphanedAt = async (classroomId: string, sha: string) =>
      (
        await prisma.nativeContentBlob.findUnique({
          where: { classroom_id_sha: { classroom_id: classroomId, sha } },
          select: { orphaned_at: true },
        })
      )?.orphaned_at;
    const shas = async (classroomId: string) =>
      (
        await prisma.nativeContentBlob.findMany({
          where: { classroom_id: classroomId },
          select: { sha: true },
        })
      ).map(b => b.sha);

    it('prunes orphans past their TTL, and the oldest past the orphan cap, at every write', async () => {
      const Z = await makeClassroom('orphans');
      const expired = await blob(Z.id, 1, 25);
      const oldest = await blob(Z.id, 100, 3);
      const middle = await blob(Z.id, 100, 2);
      const newest = await blob(Z.id, 100, 1);

      await native.putFile(Z.id, 'notes/a.txt', Buffer.from('a'));

      const left = await shas(Z.id);
      expect(left).not.toContain(expired);
      // 256 MB of orphans kept, newest first: 300 MB does not fit, 200 MB does.
      expect(left).not.toContain(oldest);
      expect(left).toEqual(expect.arrayContaining([middle, newest]));
      expect(native.NATIVE_ORPHAN_MAX_BYTES).toBe(256 * MB);
    });

    it('keeps every stored blob, orphans included, within the quota', async () => {
      const Z = await makeClassroom('orphans-quota');
      // A live file of 900 MB (its size columns), leaving 124 MB for orphans.
      const liveSha = await blob(Z.id, 900, 0);
      await prisma.nativeContentFile.create({
        data: { classroom_id: Z.id, path: 'big/file.bin', sha: liveSha, size: 900 * MB },
      });
      const older = await blob(Z.id, 100, 2);
      const newer = await blob(Z.id, 100, 1);

      await native.putFile(Z.id, 'notes/a.txt', Buffer.from('a'));

      const left = await shas(Z.id);
      expect(left).toContain(liveSha);
      expect(left).toContain(newer);
      expect(left).not.toContain(older);
      const [total] = await prisma.$queryRaw<{ bytes: bigint }[]>`
        SELECT SUM(size)::bigint AS bytes FROM native_content_blobs WHERE classroom_id = ${Z.id}`;
      expect(Number(total!.bytes)).toBeLessThanOrEqual(native.NATIVE_CONTENT_MAX_BYTES);
    });

    it('counts the TTL from when a blob was orphaned, not when it was made', async () => {
      const Z = await makeClassroom('orphans-late');
      const first = await native.putFile(Z.id, 'pages/p/content.json', Buffer.from('old'));
      // Unchanged for two days while a file named it.
      await prisma.$executeRaw`
        UPDATE native_content_blobs SET created_at = now() - interval '2 days'
        WHERE classroom_id = ${Z.id} AND sha = ${first.sha}`;
      expect(await orphanedAt(Z.id, first.sha)).toBeNull();

      // This write orphans it; the next write must not prune it.
      await native.putFile(Z.id, 'pages/p/content.json', Buffer.from('new'));
      expect(await orphanedAt(Z.id, first.sha)).toBeInstanceOf(Date);
      await native.putFile(Z.id, 'notes/other.txt', Buffer.from('other'));

      expect((await native.getBlob(Z.id, first.sha))?.toString()).toBe('old');
    });

    it('takes a blob out of the orphans when a file names it again', async () => {
      const Z = await makeClassroom('orphans-renamed');
      const first = await native.putFile(Z.id, 'a.txt', Buffer.from('same'));
      await native.deleteFile(Z.id, 'a.txt');
      expect(await orphanedAt(Z.id, first.sha)).toBeInstanceOf(Date);

      await native.putFile(Z.id, 'b.txt', Buffer.from('same'));
      expect(await orphanedAt(Z.id, first.sha)).toBeNull();

      // A copy naming an orphaned blob takes it back too.
      await native.deleteFile(Z.id, 'b.txt');
      await prisma.nativeContentFile.create({
        data: {
          classroom_id: Z.id,
          path: 'src/c.txt',
          sha: first.sha,
          size: 4,
        },
      });
      await native.copyFolder(Z.id, 'src', 'dst');
      expect(await orphanedAt(Z.id, first.sha)).toBeNull();
    });

    it('rewriting one path keeps the superseded blob, readable by sha, until it is pruned', async () => {
      const Z = await makeClassroom('orphans-rewrite');
      const first = await native.putFile(Z.id, 'pages/p/content.json', Buffer.from('one'));
      await native.putFile(Z.id, 'pages/p/content.json', Buffer.from('two'));
      expect((await native.getBlob(Z.id, first.sha))?.toString()).toBe('one');
      // Classroom Y never reads Z's blob.
      expect(await native.getBlob(Y.id, first.sha)).toBeNull();
    });
  });
});
