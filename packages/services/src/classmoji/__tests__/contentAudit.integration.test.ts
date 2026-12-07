/**
 * The page and deck services write the audit row of each change they make,
 * against a REAL Postgres (the git provider and the content side effects are
 * stubbed): one row with exactly the actor's fields (a pages or slides actor,
 * and an MCP one under View as), written after the change; no row when
 * nothing changed (a conflict merged nothing, a branch already gone) or for
 * `actor: null`; a saved change that reports `missed` when its row could not
 * be written (an actor with no user row, which the `audit_logs.user_id`
 * foreign key refuses). A row lands in the classroom of the page or deck the
 * service was given, whatever the actor says.
 *
 * Covers pageContent.acceptPreview (a git merge and a semantic one),
 * resolvePreviewConflicts, discardPreview and uploadPageAsset,
 * acceptDeckPreview, resolveDeckPreviewConflicts and discardDeckPreview, and
 * slideService.createSlide and deleteSlide.
 *
 * SAFETY: fixtures are namespaced with a fresh uuid and torn down in afterAll
 * (deleting the git organization cascades classrooms, slides and audit rows).
 * Skipped unless DATABASE_URL names a LOCAL, non-shared database, like the
 * other integration tests here.
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { randomUUID } from 'node:crypto';

import getPrisma from '@classmoji/database';
import type { AuditActor } from '../audit.service.ts';

const git = vi.hoisted(() => ({
  mergeBranch: vi.fn(),
  getContent: vi.fn(),
  compareBranches: vi.fn(),
  deleteBranch: vi.fn(),
  upload: vi.fn(),
  deleteFolder: vi.fn(),
  put: vi.fn(),
  getMeta: vi.fn(),
}));

vi.mock('../../content/ContentService.ts', () => ({
  ContentService: {
    mergeBranch: (...a: unknown[]) => git.mergeBranch(...a),
    getContent: (...a: unknown[]) => git.getContent(...a),
    compareBranches: (...a: unknown[]) => git.compareBranches(...a),
    deleteBranch: (...a: unknown[]) => git.deleteBranch(...a),
    upload: (...a: unknown[]) => git.upload(...a),
    deleteFolder: (...a: unknown[]) => git.deleteFolder(...a),
    put: (...a: unknown[]) => git.put(...a),
    getMeta: (...a: unknown[]) => git.getMeta(...a),
  },
}));
// The content side effects of a commit: none of them is what these tests are about.
vi.mock('../contentAssets.service.ts', () => ({
  recordContentAsset: async () => true,
  recordContentAssets: async () => true,
  resolveContentBranch: async () => 'main',
  removeContentAssetFolder: async () => {},
  lookupContentAssetsBySha: async () => new Map(),
}));
vi.mock('../contentIndex.service.ts', () => ({ indexOneFile: async () => {} }));
vi.mock('../deckThumbnail.service.ts', () => ({ enqueueDeckThumbnail: async () => {} }));
vi.mock('../contentManifest.service.ts', () => ({ saveManifest: async () => {} }));
vi.mock('../../media/uploadCapability.ts', () => ({ assertRepoTarget: async () => {} }));
vi.mock('../page.service.ts', async importOriginal => ({
  ...(await importOriginal<Record<string, unknown>>()),
  ensureContentRepo: async () => {},
}));
vi.mock('../../slides/slideContent.service.ts', async importOriginal => ({
  ...(await importOriginal<Record<string, unknown>>()),
  saveDeck: async () => ({ sha: 'deck-sha', commit: 'deck-commit', html: '<html></html>' }),
}));

const pageContent = await import('../pageContent.service.ts');
const deckPreview = await import('../../slides/deckPreview.service.ts');
const slideService = await import('../../slides/slide.service.ts');

const DATABASE_URL = process.env.DATABASE_URL ?? '';
const isLocal = /@(localhost|127\.0\.0\.1)[:/]/.test(DATABASE_URL);
const isSharedDevDb = /\/classmoji(\?|$)/.test(DATABASE_URL);
const RUN = Boolean(DATABASE_URL) && isLocal && !isSharedDevDb;

describe.skipIf(!RUN)('page and deck services write their audit rows (integration)', () => {
  const suite = randomUUID().slice(0, 8);
  const prisma = getPrisma();
  const userIds: string[] = [];
  let orgId: string;
  let serial = 0;

  interface Fixture {
    classroomId: string;
    ownerId: string;
  }
  let X: Fixture;
  let Y: Fixture;

  const makeUser = async (label: string) => {
    const user = await prisma.user.create({
      data: { email: `contentaudit-${label}-${++serial}-${suite}@example.test` },
      select: { id: true },
    });
    userIds.push(user.id);
    return user.id;
  };

  const makeClassroom = async (label: string): Promise<Fixture> => {
    const row = await prisma.classroom.create({
      data: {
        slug: `contentaudit-${label}-${suite}`,
        git_org_id: orgId,
        name: `Content audit ${label} ${suite}`,
        content_namespace: `contentaudit-${label}-${suite}`,
        content_repo: `content-contentaudit-${label}-${suite}`,
      },
      select: { id: true },
    });
    const ownerId = await makeUser(`owner-${label}`);
    await prisma.classroomMembership.create({
      data: { classroom_id: row.id, user_id: ownerId, role: 'OWNER', has_accepted_invite: true },
    });
    return { classroomId: row.id, ownerId };
  };

  const SELECT = {
    user_id: true,
    classroom_id: true,
    role: true,
    resource_type: true,
    resource_id: true,
    action: true,
    data: true,
  } as const;
  const rowsIn = (classroomId: string) =>
    prisma.auditLog.findMany({
      where: { classroom_id: classroomId },
      orderBy: { timestamp: 'asc' },
      select: SELECT,
    });
  /** The rows `fn` added in each of X and Y. */
  const newRows = async <T>(fn: () => Promise<T>) => {
    const [x, y] = [(await rowsIn(X.classroomId)).length, (await rowsIn(Y.classroomId)).length];
    const value = await fn();
    return {
      value,
      x: (await rowsIn(X.classroomId)).slice(x),
      y: (await rowsIn(Y.classroomId)).slice(y),
    };
  };

  const pagesActor = (f: Fixture, tool: string): AuditActor => ({
    userId: f.ownerId,
    role: 'OWNER',
    tool,
    impersonatedBy: null,
  });
  const ADMIN = randomUUID();
  const mcpActor = (f: Fixture, tool: string): AuditActor => ({
    userId: f.ownerId,
    role: 'OWNER',
    tool,
    impersonatedBy: ADMIN,
    clientId: 'client-1',
    via: 'mcp',
  });
  const MCP_KEYS = { via: 'mcp', client_id: 'client-1', impersonated_by: ADMIN };
  const ghost = (tool: string): AuditActor => ({ userId: randomUUID(), role: 'OWNER', tool });
  const quietly = async <T>(fn: () => Promise<T>) => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      return await fn();
    } finally {
      logged.mockRestore();
    }
  };

  const gitOrg = () => ({ provider: 'GITHUB', login: `ca-${suite}` });
  const pageIn = (f: Fixture) => ({
    id: randomUUID(),
    title: 'Syllabus',
    content_path: `pages/syllabus-${++serial}`,
    classroom_id: f.classroomId,
    classroom: {
      id: f.classroomId,
      content_repo: `content-${suite}`,
      git_organization: gitOrg(),
    },
  });
  const deckIn = (f: Fixture) => ({
    id: randomUUID(),
    title: 'Week 1',
    content_path: `slides/week-${++serial}`,
    kind: 'DECK',
    classroom_id: f.classroomId,
    classroom: {
      id: f.classroomId,
      content_repo: `content-${suite}`,
      git_organization: gitOrg(),
    },
  });

  beforeAll(async () => {
    const org = await prisma.gitOrganization.create({
      data: {
        provider: 'GITHUB',
        provider_id: `contentaudit-${suite}`,
        login: `ca-${suite}`,
        github_installation_id: `inst-${suite}`,
      },
    });
    orgId = org.id;
    X = await makeClassroom('x');
    Y = await makeClassroom('y');
  });

  afterAll(async () => {
    if (orgId) await prisma.gitOrganization.delete({ where: { id: orgId } }).catch(() => {});
    await prisma.user.deleteMany({ where: { id: { in: userIds } } }).catch(() => {});
  });

  beforeEach(() => {
    vi.clearAllMocks();
    git.mergeBranch.mockResolvedValue({ merged: true, sha: 'merge-commit' });
    git.getContent.mockResolvedValue({
      content: JSON.stringify({ blocks: [{ id: 'a', type: 'paragraph', content: [] }] }),
      sha: 'merged-blob',
    });
    git.compareBranches.mockResolvedValue({ ahead_by: 0, head_sha: 'h' });
    git.deleteBranch.mockResolvedValue(undefined);
    git.upload.mockImplementation(async ({ folder, filename }: Record<string, string>) => ({
      path: `${folder}/${filename}`,
      sha: 'asset-sha',
      url: `https://raw.example/${folder}/${filename}`,
    }));
    git.deleteFolder.mockResolvedValue(undefined);
    git.put.mockResolvedValue({ sha: 'merged-sha', commit: 'merge-commit' });
    // The branch guard: the branch's file still is the theirs the merge read.
    git.getMeta.mockImplementation(async ({ ref }: { ref?: string }) =>
      ref?.startsWith('preview/') ? { sha: 'theirs-sha', size: 1 } : { sha: 'ours-sha', size: 1 }
    );
  });

  const block = (id: string, text: string) => ({
    id,
    type: 'paragraph',
    content: [{ type: 'text', text }],
  });
  const slideDeck = (slides: Array<{ id: string; html: string }>) =>
    JSON.stringify({ version: 1, theme: 'white', codeTheme: 'github', slides });
  /**
   * A git conflict and the three sides the semantic merge reads: ours = main,
   * theirs = the preview branch, base = the fork point.
   */
  const primeThreeWay = (sides: { base: string; ours: string; theirs: string }) => {
    git.mergeBranch.mockResolvedValue({ merged: false, conflict: true });
    git.compareBranches.mockResolvedValue({
      ahead_by: 1,
      behind_by: 1,
      base_sha: 'main-head',
      head_sha: 'preview-head',
      merge_base_sha: 'fork-point',
      commits: [],
    });
    git.getContent.mockImplementation(async ({ ref }: { ref?: string }) => {
      if (ref?.startsWith('preview/')) return { content: sides.theirs, sha: 'theirs-sha' };
      if (ref === 'fork-point') return { content: sides.base, sha: 'base-sha' };
      return { content: sides.ours, sha: 'ours-sha' };
    });
  };
  const wrapped = (blocks: unknown[]) => JSON.stringify({ blocks });

  it('acceptPreview: one PAGES / UPDATE row for a merge, in the page’s classroom', async () => {
    const page = pageIn(X);
    const { value, x, y } = await newRows(() =>
      pageContent.acceptPreview(page, { actor: pagesActor(X, 'pages:page.preview_accept') })
    );
    expect(value).toMatchObject({ merged: true, sha: 'merged-blob' });
    expect(value.audit).toEqual({ written: 1, missed: 0 });
    expect(x).toEqual([
      {
        user_id: X.ownerId,
        classroom_id: X.classroomId,
        role: 'OWNER',
        resource_type: 'PAGES',
        resource_id: page.id,
        action: 'UPDATE',
        data: { tool: 'pages:page.preview_accept', outcome: 'merged', new_sha: 'merged-blob' },
      },
    ]);
    expect(y).toEqual([]);
  });

  it('acceptPreview: the MCP actor under View as, and a kept branch with its reason', async () => {
    git.compareBranches.mockResolvedValue({ ahead_by: 1, head_sha: 'h2' });
    const page = pageIn(X);
    const { x } = await newRows(() =>
      pageContent.acceptPreview(page, { actor: mcpActor(X, 'page_preview_accept') })
    );
    expect(x.map(r => r.data)).toEqual([
      {
        ...MCP_KEYS,
        tool: 'page_preview_accept',
        outcome: 'merged',
        new_sha: 'merged-blob',
        preview_kept: true,
        reason: expect.stringContaining('retained'),
      },
    ]);
    expect(git.deleteBranch).not.toHaveBeenCalled();
  });

  it('acceptPreview: a conflict the semantic merge reports writes no row', async () => {
    // Both sides edited block `a`: a conflict report, and nothing merged.
    primeThreeWay({
      base: wrapped([block('a', 'original')]),
      ours: wrapped([block('a', 'main')]),
      theirs: wrapped([block('a', 'preview')]),
    });
    const page = pageIn(X);
    const { value, x, y } = await newRows(() =>
      pageContent.acceptPreview(page, { actor: pagesActor(X, 'pages:page.preview_accept') })
    );
    expect(value).toMatchObject({
      merged: false,
      conflict: true,
      audit: { written: 0, missed: 0 },
    });
    if (value.merged) throw new Error('unreachable');
    expect(value.units.map(unit => unit.id)).toEqual(['a']);
    expect(git.put).not.toHaveBeenCalled();
    expect([...x, ...y]).toEqual([]);
  });

  it('acceptPreview: a merge that found main already holding the preview is `no_changes`', async () => {
    git.mergeBranch.mockResolvedValue({ merged: true, noop: true });
    const page = pageIn(X);
    const { x } = await newRows(() =>
      pageContent.acceptPreview(page, { actor: pagesActor(X, 'pages:page.preview_accept') })
    );
    expect(x.map(r => [r.resource_id, r.action, r.data])).toEqual([
      [
        page.id,
        'UPDATE',
        { tool: 'pages:page.preview_accept', outcome: 'no_changes', new_sha: 'merged-blob' },
      ],
    ]);
  });

  it('acceptPreview: `actor: null` writes none; a row the database refuses is missed', async () => {
    const none = await newRows(() => pageContent.acceptPreview(pageIn(X), { actor: null }));
    expect(none.value.audit).toEqual({ written: 0, missed: 0 });
    expect(none.x).toEqual([]);
    const missed = await quietly(() =>
      newRows(() => pageContent.acceptPreview(pageIn(X), { actor: ghost('pages:x') }))
    );
    expect(missed.value).toMatchObject({ merged: true });
    expect(missed.value.audit).toEqual({ written: 0, missed: 1 });
    expect(missed.x).toEqual([]);
  });

  it('discardPreview: a deleted branch is one PAGES / DELETE row; one already gone writes none', async () => {
    const page = pageIn(Y);
    const gone = await newRows(() =>
      pageContent.discardPreview(page, { actor: pagesActor(Y, 'pages:page.preview_discard') })
    );
    expect(gone.y).toEqual([
      {
        user_id: Y.ownerId,
        classroom_id: Y.classroomId,
        role: 'OWNER',
        resource_type: 'PAGES',
        resource_id: page.id,
        action: 'DELETE',
        data: { tool: 'pages:page.preview_discard', existed: true },
      },
    ]);
    expect(gone.x).toEqual([]);

    git.deleteBranch.mockRejectedValue(
      Object.assign(new Error('Reference does not exist'), { status: 422 })
    );
    const already = await newRows(() =>
      pageContent.discardPreview(page, { actor: pagesActor(Y, 'pages:page.preview_discard') })
    );
    expect(already.value).toEqual({
      discarded: true,
      existed: false,
      audit: { written: 0, missed: 0 },
    });
    expect(already.y).toEqual([]);
  });

  it('uploadPageAsset: the committed file is one PAGES / UPDATE row (path, sha, size)', async () => {
    const page = pageIn(X);
    const { value, x } = await newRows(() =>
      pageContent.uploadPageAsset(page, Buffer.from('12345'), 'chart.png', {
        actor: mcpActor(X, 'page_asset_upload'),
      })
    );
    expect(value.path).toBe(`${page.content_path}/assets/chart.png`);
    expect(x).toEqual([
      expect.objectContaining({
        resource_type: 'PAGES',
        resource_id: page.id,
        action: 'UPDATE',
        data: {
          ...MCP_KEYS,
          tool: 'page_asset_upload',
          path: `${page.content_path}/assets/chart.png`,
          sha: 'asset-sha',
          size: 5,
        },
      }),
    ]);

    const refused = await newRows(() =>
      (git.upload.mockRejectedValueOnce(new Error('upload refused')),
      pageContent.uploadPageAsset(page, Buffer.from('1'), 'x.png', {
        actor: pagesActor(X, 'pages:page.asset_upload'),
      })).catch((error: unknown) => error)
    );
    expect(refused.value).toBeInstanceOf(Error);
    expect(refused.x).toEqual([]);
  });

  it('acceptDeckPreview: one SLIDES / UPDATE row for a merge; none for a conflict', async () => {
    // An unreadable merged deck: the merge stands, the artifact is not regenerated.
    git.getContent.mockResolvedValue({ content: 'not-json{', sha: 'merged-deck' });
    const deck = deckIn(X);
    const merged = await newRows(() =>
      deckPreview.acceptDeckPreview(deck, { actor: pagesActor(X, 'slides:deck.preview_accept') })
    );
    expect(merged.x).toEqual([
      {
        user_id: X.ownerId,
        classroom_id: X.classroomId,
        role: 'OWNER',
        resource_type: 'SLIDES',
        resource_id: deck.id,
        action: 'UPDATE',
        data: {
          tool: 'slides:deck.preview_accept',
          outcome: 'merged',
          new_sha: 'merged-deck',
          html_regenerated: false,
        },
      },
    ]);

    // Both sides edited slide `aaa`: a conflict report, and nothing merged.
    primeThreeWay({
      base: slideDeck([{ id: 'aaa', html: '<p>original</p>' }]),
      ours: slideDeck([{ id: 'aaa', html: '<p>main</p>' }]),
      theirs: slideDeck([{ id: 'aaa', html: '<p>preview</p>' }]),
    });
    const conflict = await newRows(() =>
      deckPreview.acceptDeckPreview(deckIn(X), {
        actor: pagesActor(X, 'slides:deck.preview_accept'),
      })
    );
    expect(conflict.value).toMatchObject({
      merged: false,
      conflict: true,
      audit: { written: 0, missed: 0 },
    });
    if (conflict.value.merged) throw new Error('unreachable');
    expect(conflict.value.units.map(unit => unit.id)).toEqual(['aaa']);
    expect([...conflict.x, ...conflict.y]).toEqual([]);
  });

  it('discardDeckPreview: a deleted branch is one SLIDES / DELETE row; one already gone writes none', async () => {
    const deck = deckIn(Y);
    const gone = await newRows(() =>
      deckPreview.discardDeckPreview(deck, { actor: mcpActor(Y, 'deck_preview_discard') })
    );
    expect(gone.y.map(r => [r.resource_id, r.action, r.data])).toEqual([
      [deck.id, 'DELETE', { ...MCP_KEYS, tool: 'deck_preview_discard', existed: true }],
    ]);
    git.deleteBranch.mockRejectedValue(Object.assign(new Error('Not Found'), { status: 404 }));
    const already = await newRows(() =>
      deckPreview.discardDeckPreview(deck, { actor: mcpActor(Y, 'deck_preview_discard') })
    );
    expect(already.y).toEqual([]);
    expect(already.value.audit).toEqual({ written: 0, missed: 0 });
  });

  it('createSlide and deleteSlide: SLIDES / CREATE and DELETE with the title, in the deck’s classroom', async () => {
    const title = `Week ${++serial} ${suite}`;
    const created = await newRows(() =>
      slideService.createSlide({
        classroomId: X.classroomId,
        title,
        createdBy: X.ownerId,
        actor: pagesActor(X, 'slides:slide.create'),
      })
    );
    const slideId = created.value.slide.id;
    expect(created.value.audit).toEqual({ written: 1, missed: 0 });
    expect(created.x).toEqual([
      {
        user_id: X.ownerId,
        classroom_id: X.classroomId,
        role: 'OWNER',
        resource_type: 'SLIDES',
        resource_id: slideId,
        action: 'CREATE',
        data: { tool: 'slides:slide.create', title },
      },
    ]);
    expect(created.y).toEqual([]);

    // The deck reads no shared theme (its deck.json is not there).
    git.getContent.mockResolvedValue(null);
    const deleted = await newRows(() =>
      slideService.deleteSlide({ slideId, actor: mcpActor(X, 'slide_delete') })
    );
    expect(deleted.value.audit).toEqual({ written: 1, missed: 0 });
    expect(deleted.x.map(r => [r.resource_id, r.action, r.data])).toEqual([
      [slideId, 'DELETE', { ...MCP_KEYS, tool: 'slide_delete', title }],
    ]);
    expect(await prisma.slide.findUnique({ where: { id: slideId } })).toBeNull();
  });

  it('createSlide: a refused create (an unknown classroom) writes no row; `actor: null` none', async () => {
    const refused = await newRows(() =>
      slideService
        .createSlide({
          classroomId: randomUUID(),
          title: 'Nowhere',
          createdBy: X.ownerId,
          actor: pagesActor(X, 'slides:slide.create'),
        })
        .catch((error: unknown) => error)
    );
    expect(refused.value).toBeInstanceOf(Error);
    expect([...refused.x, ...refused.y]).toEqual([]);

    const none = await newRows(() =>
      slideService.createSlide({
        classroomId: Y.classroomId,
        title: `Quiet ${suite}`,
        createdBy: Y.ownerId,
        actor: null,
      })
    );
    expect(none.value.audit).toEqual({ written: 0, missed: 0 });
    expect(none.y).toEqual([]);
  });

  it('acceptPreview: a semantic merge records `semantic` and the auto-merged count', async () => {
    primeThreeWay({
      base: wrapped([block('a', 'one'), block('b', 'two')]),
      ours: wrapped([block('a', 'one MAIN'), block('b', 'two')]),
      theirs: wrapped([block('a', 'one'), block('b', 'two PREVIEW')]),
    });
    const page = pageIn(X);
    const { value, x } = await newRows(() =>
      pageContent.acceptPreview(page, { actor: pagesActor(X, 'pages:page.preview_accept') })
    );
    expect(value).toMatchObject({ merged: true, semantic: true, auto_merged: 2 });
    expect(x.map(r => [r.resource_id, r.action, r.data])).toEqual([
      [
        page.id,
        'UPDATE',
        {
          tool: 'pages:page.preview_accept',
          outcome: 'merged',
          new_sha: 'merged-sha',
          semantic: true,
          auto_merged: 2,
        },
      ],
    ]);
  });

  it('resolvePreviewConflicts: the resolved merge records the choices; a refused one none', async () => {
    const sides = {
      base: wrapped([block('a', 'original'), block('b', 'two')]),
      ours: wrapped([block('a', 'main'), block('b', 'two')]),
      theirs: wrapped([block('a', 'preview'), block('b', 'two PREVIEW')]),
    };
    primeThreeWay(sides);
    const page = pageIn(X);
    const resolved = await newRows(() =>
      pageContent.resolvePreviewConflicts(page, {
        resolutions: [{ id: 'a', choose: 'ours' }],
        actor: mcpActor(X, 'page_preview_accept'),
      })
    );
    expect(resolved.value.audit).toEqual({ written: 1, missed: 0 });
    expect(resolved.x.map(r => [r.resource_id, r.action, r.data])).toEqual([
      [
        page.id,
        'UPDATE',
        {
          ...MCP_KEYS,
          tool: 'page_preview_accept',
          outcome: 'merged',
          semantic: true,
          resolutions: [{ id: 'a', choose: 'ours' }],
          resolutions_count: 1,
          auto_merged: 1,
          new_sha: 'merged-sha',
        },
      ],
    ]);

    primeThreeWay(sides);
    const refused = await newRows(() =>
      pageContent
        .resolvePreviewConflicts(pageIn(X), {
          resolutions: [{ id: 'not-a-conflict', choose: 'ours' }],
          actor: mcpActor(X, 'page_preview_accept'),
        })
        .catch((error: unknown) => error)
    );
    expect(refused.value).toMatchObject({ name: 'PreviewResolutionError' });
    expect(refused.x).toEqual([]);
  });

  it('resolveDeckPreviewConflicts: the resolved merge records the choices', async () => {
    primeThreeWay({
      base: slideDeck([
        { id: 'aaa', html: '<p>original</p>' },
        { id: 'bbb', html: '<p>two</p>' },
      ]),
      ours: slideDeck([
        { id: 'aaa', html: '<p>main</p>' },
        { id: 'bbb', html: '<p>two</p>' },
      ]),
      theirs: slideDeck([
        { id: 'aaa', html: '<p>preview</p>' },
        { id: 'bbb', html: '<p>two edited</p>' },
      ]),
    });
    const deck = deckIn(Y);
    const { value, y } = await quietly(() =>
      newRows(() =>
        deckPreview.resolveDeckPreviewConflicts(deck, {
          resolutions: [{ id: 'aaa', choose: 'ours' }],
          actor: pagesActor(Y, 'slides:deck.preview_accept'),
        })
      )
    );
    expect(value).toMatchObject({ merged: true, semantic: true, auto_merged: 1 });
    expect(y).toEqual([
      {
        user_id: Y.ownerId,
        classroom_id: Y.classroomId,
        role: 'OWNER',
        resource_type: 'SLIDES',
        resource_id: deck.id,
        action: 'UPDATE',
        data: {
          tool: 'slides:deck.preview_accept',
          outcome: 'merged',
          semantic: true,
          resolutions: [{ id: 'aaa', choose: 'ours' }],
          resolutions_count: 1,
          auto_merged: 1,
          new_sha: value.sha,
          html_regenerated: true,
        },
      },
    ]);
  });

  it("a row is the page's classroom's, whoever the actor is", async () => {
    // The ids come from the page row the service was handed, never from the actor.
    const page = pageIn(X);
    const { x, y } = await newRows(() =>
      pageContent.discardPreview(page, { actor: pagesActor(Y, 'pages:page.preview_discard') })
    );
    expect(x.map(r => [r.user_id, r.classroom_id, r.resource_id])).toEqual([
      [Y.ownerId, X.classroomId, page.id],
    ]);
    expect(y).toEqual([]);
  });
});
