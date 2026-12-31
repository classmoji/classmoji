/**
 * Unit tests for the page content tools (content-tools plan Phase 2, §9 P2):
 * page_content_outline / page_content_get / page_content_apply +
 * page_preview_accept / page_preview_discard, plus page_asset_upload /
 * page_cover_set (issue #369).
 *
 * Focus: S1 scoping (cross-classroom → scopedNotFound, no GitHub touch), the
 * optimistic lock (stale sha → CONTENT_CONFLICT, never a clobber), preview
 * routing (draft→direct vs published→preview defaults, explicit overrides,
 * stacking onto an existing branch), legacy-HTML refusal + replace_all escape
 * hatch, and enriched audit rows. For the cover pair: upload validation before
 * any GitHub call, the stored-ref/display-url split, and the cover write going
 * to the LIVE page rather than a preview branch.
 *
 * `@classmoji/services` is mocked, EXCEPT the pure pageContent helpers
 * (previewBranchName / ensureBlockIds / applyBlockOps) which are the real
 * implementations — the tools' outline/apply behavior is only meaningful
 * against the real block semantics. ContentService is stubbed out underneath
 * so importing the real service module never touches git/prisma providers.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ToolContext } from '../../mcp/registry.ts';

const mocks = vi.hoisted(() => ({
  pageFindById: vi.fn(),
  pageQuickUpdate: vi.fn(),
  loadPageContent: vi.fn(),
  savePageContent: vi.fn(),
  getPreviewStatus: vi.fn(),
  ensurePreviewBranch: vi.fn(),
  acceptPreview: vi.fn(),
  resolvePreviewConflicts: vi.fn(),
  discardPreview: vi.fn(),
  uploadPageAsset: vi.fn(),
  uploadFileTypes: vi.fn(),
  resolvePageAssetUrl: vi.fn(),
  canonicalizePageCoverRef: vi.fn(),
  compareBranches: vi.fn(),
  auditCreate: vi.fn(),
  classroomFindAll: vi.fn(),
  findByClassroomAndUser: vi.fn(),
  assertTermMarksAddable: vi.fn(),
}));

// Stub ContentService BEFORE the real pageContent.service module loads, so
// importActual below never drags in the git-provider/octokit/prisma chain.
vi.mock('../../../../../packages/services/src/content/ContentService.ts', () => ({
  ContentService: {},
}));

vi.mock('@classmoji/services', async () => {
  const withAudit = (result: unknown) =>
    result && typeof result === 'object' && !('audit' in result)
      ? { ...result, audit: { written: 1, missed: 0 } }
      : result;
  const pure = await vi.importActual<
    typeof import('../../../../../packages/services/src/classmoji/pageContent.service.ts')
  >('../../../../../packages/services/src/classmoji/pageContent.service.ts');
  // Upload validation is pure and shared with ContentService — the tool must
  // enforce the SAME size / extension rules, so use the real ones.
  const files = await vi.importActual<
    typeof import('../../../../../packages/services/src/content/utils/validateFile.ts')
  >('../../../../../packages/services/src/content/utils/validateFile.ts');
  // The routing refusal's own guard, real: the tool recognises it by it.
  const routing = await vi.importActual<
    typeof import('../../../../../packages/services/src/media/MediaRoutingError.ts')
  >('../../../../../packages/services/src/media/MediaRoutingError.ts');
  return {
    validateFile: files.validateFile,
    MAX_FILE_SIZE: files.MAX_FILE_SIZE,
    ContentService: {
      compareBranches: (...a: unknown[]) => mocks.compareBranches(...a),
    },
    ClassmojiService: {
      // The classroom lookup a call through the registry makes.
      classroom: {
        findAll: (...a: unknown[]) => mocks.classroomFindAll(...a),
        getClassroomForUI: (c: unknown) => c,
        getTimeZone: async () => null,
      },
      classroomMembership: {
        findByClassroomAndUser: (...a: unknown[]) => mocks.findByClassroomAndUser(...a),
      },
      media: { isMediaRoutingError: routing.isMediaRoutingError },
      contentDelivery: {
        uploadFileTypes: (...a: unknown[]) => mocks.uploadFileTypes(...a),
      },
      page: {
        findById: (...a: unknown[]) => mocks.pageFindById(...a),
        quickUpdate: (...a: unknown[]) => mocks.pageQuickUpdate(...a),
      },
      pageContent: {
        // Real pure helpers — the tools' semantics depend on them.
        pageBlockOpSchema: pure.pageBlockOpSchema,
        previewBranchName: pure.previewBranchName,
        ensureBlockIds: pure.ensureBlockIds,
        applyBlockOps: pure.applyBlockOps,
        // GitHub-touching helpers — mocked.
        loadPageContent: (...a: unknown[]) => mocks.loadPageContent(...a),
        savePageContent: (...a: unknown[]) => mocks.savePageContent(...a),
        getPreviewStatus: (...a: unknown[]) => mocks.getPreviewStatus(...a),
        ensurePreviewBranch: (...a: unknown[]) => mocks.ensurePreviewBranch(...a),
        // The services that write their own audit row answer `audit`; a test
        // that sets no outcome gets a written row.
        acceptPreview: async (...a: unknown[]) => withAudit(await mocks.acceptPreview(...a)),
        resolvePreviewConflicts: async (...a: unknown[]) =>
          withAudit(await mocks.resolvePreviewConflicts(...a)),
        discardPreview: async (...a: unknown[]) => withAudit(await mocks.discardPreview(...a)),
        uploadPageAsset: async (...a: unknown[]) => withAudit(await mocks.uploadPageAsset(...a)),
        resolvePageAssetUrl: (...a: unknown[]) => mocks.resolvePageAssetUrl(...a),
        canonicalizePageCoverRef: (...a: unknown[]) => mocks.canonicalizePageCoverRef(...a),
      },
      lexicon: {
        assertTermMarksAddable: (...a: unknown[]) => mocks.assertTermMarksAddable(...a),
      },
      audit: {
        create: (...a: unknown[]) => mocks.auditCreate(...a),
        record: (row: unknown) =>
          import('../../__tests__/support/auditRecord.ts').then(m =>
            m.recordThrough(r => mocks.auditCreate(r))(row)
          ),
      },
    },
  };
});

const { callThroughRegistry, resultJson } = await import('../../__tests__/support/registryCall.ts');

const {
  MAX_CONTENT_BASE64_CHARS,
  PAGE_ASSET_MAX_BYTES,
  pageContentOutlineTool,
  pageContentGetTool,
  pageContentApplyTool,
  pageAssetUploadTool,
  pageCoverSetTool,
  pagePreviewAcceptTool,
  pagePreviewDiscardTool,
} = await import('../pageContent.ts');
const { invalidContentError } = await import('../pageContentRules.ts');
const { CODE_EXERCISE_STARTERS } = await import('@classmoji/services/code-exercise-check');

const { PageTermNotInClassroomError } = await vi.importActual<
  typeof import('../../../../../packages/services/src/classmoji/pageContent.service.ts')
>('../../../../../packages/services/src/classmoji/pageContent.service.ts');
const { addedTermMarks } = await import('@classmoji/utils');

/** A term of this page's classroom (class-1) and one of another classroom. */
const OWN_TERM_ID = '2d8f9c74-5e3a-4fab-9c4d-8b3a4f5e6d7c';
const FOREIGN_TERM_ID = '3e9a0d85-6f4b-4abc-8d5e-9c4b5a6f7e8d';
const TERM_CLASSROOM = new Map([
  [OWN_TERM_ID, 'class-1'],
  [FOREIGN_TERM_ID, 'class-2'],
]);

/**
 * The shared save rule (`ClassmojiService.lexicon.assertTermMarksAddable`)
 * over TERM_CLASSROOM: a mark `held` holds passes; one it adds must be a term
 * of `classroomId`, else `PageTermNotInClassroomError`, flagged when the id is
 * another classroom's term.
 */
function fakeTermRule(args: { classroomId: unknown; incoming: unknown; held: unknown }) {
  const unknown = addedTermMarks(args.incoming, args.held).filter(
    id => TERM_CLASSROOM.get(id as string) !== args.classroomId
  );
  if (unknown.length === 0) return Promise.resolve();
  return Promise.reject(
    new PageTermNotInClassroomError({
      otherClassroom: unknown.some(id => TERM_CLASSROOM.has(id as string)),
    })
  );
}

/**
 * The actor the tools hand the services that write their own row: the
 * caller, its role here, the tool, the MCP's client and `via`.
 */
const MCP_ACTOR = (tool: string) => ({
  userId: 'teacher-1',
  role: 'TEACHER',
  tool,
  impersonatedBy: null,
  clientId: 'c',
  via: 'mcp',
});

const CTX: ToolContext = {
  viewer: { userId: 'teacher-1', clientId: 'c', scopes: new Set(['read', 'write']) },
  classroom: {
    classroomId: 'class-1',
    role: 'TEACHER',
    status: 'ACTIVE',
    membership: { id: 'm-1', role: 'TEACHER' },
    classroom: { settings: {} },
  },
} as unknown as ToolContext;

const PAGE_ID = '11111111-1111-4111-8111-111111111111';
/** `page_content_apply`'s answer to a term mark the save service refuses. */
const TERM_REFUSAL =
  "This page names a term that isn't in this class's lexicon. lexicon_list lists this class's term ids.";
const PREVIEW_BRANCH = 'preview/pages/syllabus';

/** Published page (is_draft false) — applies default to the preview branch. */
const PAGE = {
  id: PAGE_ID,
  classroom_id: 'class-1',
  title: 'Syllabus',
  slug: 'syllabus',
  content_path: 'pages/syllabus',
  is_draft: false,
  classroom: {
    id: 'class-1',
    content_repo: 'content-test-org-cs101',
    git_organization: { provider: 'GITHUB', login: 'test-org' },
  },
};

const DRAFT_PAGE = { ...PAGE, is_draft: true };

/** A real 1×1 transparent PNG, base64 — valid alphabet, no line breaks. */
const PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';

const STORED_COVER = { url: 'pages/syllabus/assets/1700000000000-hero.png', position: 30 };
const SIGNED_COVER_URL = 'https://content.classmoji.io/c/class-1/blob-sha.png?sig=abc';

const LONG_TEXT =
  'This heading text is deliberately far longer than the eighty character preview budget ' +
  'so the outline must truncate it with an ellipsis marker';

/** BlockNote doc: 4 blocks total, one nested, one missing its id. */
const DOC = () => [
  { id: 'h1', type: 'heading', content: [{ type: 'text', text: LONG_TEXT }] },
  { type: 'paragraph', content: [{ type: 'text', text: 'Short intro' }] }, // no id → derived
  {
    id: 'list',
    type: 'bulletListItem',
    content: [{ type: 'text', text: 'top item' }],
    children: [
      { id: 'nested', type: 'bulletListItem', content: [{ type: 'text', text: 'nested item' }] },
    ],
  },
];

const jsonContent = (blocks: unknown[] = DOC(), sha = 'sha-1') => ({
  format: 'json',
  blocks,
  coverImage: null,
  sha,
});

function parse(result: { content: Array<{ text: string }> }) {
  return JSON.parse(result.content[0].text);
}

beforeEach(() => {
  for (const m of Object.values(mocks)) m.mockReset();
  mocks.pageFindById.mockResolvedValue(PAGE);
  mocks.assertTermMarksAddable.mockImplementation(fakeTermRule);
  mocks.getPreviewStatus.mockResolvedValue({ exists: false });
  mocks.loadPageContent.mockResolvedValue(jsonContent());
  // The service returns the cover AS STORED; identity by default, overridden in
  // the tests that care what canonicalization did to it.
  mocks.savePageContent.mockImplementation(async (_page, _blocks, options) => ({
    sha: 'new-sha',
    commit: 'commit-sha',
    coverImage: options?.coverImage ?? null,
  }));
  mocks.ensurePreviewBranch.mockResolvedValue({ branch: PREVIEW_BRANCH, created: true });
  mocks.auditCreate.mockResolvedValue(undefined);
  mocks.pageQuickUpdate.mockResolvedValue(undefined);
  mocks.uploadFileTypes.mockReturnValue('allowlist');
  mocks.uploadPageAsset.mockResolvedValue({
    url: 'pages/syllabus/assets/1700000000000-hero.png',
    path: 'pages/syllabus/assets/1700000000000-hero.png',
    sha: 'blob-sha',
    displayUrl: 'https://content.classmoji.io/c/class-1/blob-sha.png?sig=abc',
  });
  mocks.resolvePageAssetUrl.mockResolvedValue(
    'https://content.classmoji.io/c/class-1/blob-sha.png?sig=abc'
  );
  // Default: the ref is already canonical and belongs to this classroom. The
  // service owns the real decision; these tests own the tool's reaction to it.
  mocks.canonicalizePageCoverRef.mockImplementation(async (_page, ref) => ref);
  mocks.compareBranches.mockResolvedValue({ merge_base_sha: 'base-sha' });
  mocks.classroomFindAll.mockResolvedValue([{ id: 'class-1', status: 'ACTIVE', settings: {} }]);
  mocks.findByClassroomAndUser.mockResolvedValue({ id: 'm-1', role: 'TEACHER' });
});

// A handler called directly marks the shared context; no test inherits it.
afterEach(() => {
  delete CTX.auditIncomplete;
});

// ─── S1: cross-classroom pages are invisible to every tool ──────────────────

describe('S1 classroom scoping', () => {
  const attempts: Array<[string, () => Promise<unknown>]> = [
    [
      'page_content_outline',
      () => pageContentOutlineTool.handler({ classroom: 'org/x', page_id: PAGE_ID }, CTX),
    ],
    [
      'page_content_get',
      () => pageContentGetTool.handler({ classroom: 'org/x', page_id: PAGE_ID }, CTX),
    ],
    [
      'page_content_apply',
      () =>
        pageContentApplyTool.handler(
          {
            classroom: 'org/x',
            page_id: PAGE_ID,
            expected_sha: 'sha-1',
            ops: [{ op: 'delete', id: 'h1' }],
          },
          CTX
        ),
    ],
    [
      'page_asset_upload',
      () =>
        pageAssetUploadTool.handler(
          {
            classroom: 'org/x',
            page_id: PAGE_ID,
            filename: 'hero.png',
            content_base64: PNG_BASE64,
          },
          CTX
        ),
    ],
    [
      'page_cover_set',
      () =>
        pageCoverSetTool.handler(
          { classroom: 'org/x', page_id: PAGE_ID, url: 'pages/syllabus/assets/hero.png' },
          CTX
        ),
    ],
    [
      'page_preview_accept',
      () => pagePreviewAcceptTool.handler({ classroom: 'org/x', page_id: PAGE_ID }, CTX),
    ],
    [
      'page_preview_discard',
      () => pagePreviewDiscardTool.handler({ classroom: 'org/x', page_id: PAGE_ID }, CTX),
    ],
  ];

  it.each(attempts)(
    '%s rejects a foreign page with scopedNotFound and never touches GitHub',
    async (_name, run) => {
      mocks.pageFindById.mockResolvedValue({ ...PAGE, classroom_id: 'OTHER-classroom' });

      await expect(run()).rejects.toMatchObject({ kind: 'not_found' });

      // Loaded with the classroom chain, then rejected — no content service call.
      expect(mocks.pageFindById).toHaveBeenCalledWith(PAGE_ID, { includeClassroom: true });
      for (const fn of [
        mocks.loadPageContent,
        mocks.savePageContent,
        mocks.acceptPreview,
        mocks.discardPreview,
        mocks.ensurePreviewBranch,
        mocks.uploadPageAsset,
        mocks.auditCreate,
      ]) {
        expect(fn).not.toHaveBeenCalled();
      }
    }
  );

  it('treats a missing page identically (non-leaking)', async () => {
    mocks.pageFindById.mockResolvedValue(null);
    await expect(
      pageContentOutlineTool.handler({ classroom: 'org/x', page_id: PAGE_ID }, CTX)
    ).rejects.toMatchObject({ kind: 'not_found' });
  });
});

// ─── page_content_outline ────────────────────────────────────────────────────

describe('page_content_outline', () => {
  it('returns truncated previews, depth, children_count, and derived stable ids', async () => {
    const payload = parse(
      await pageContentOutlineTool.handler({ classroom: 'org/x', page_id: PAGE_ID }, CTX)
    );

    expect(payload).toMatchObject({
      format: 'json',
      sha: 'sha-1',
      sha_source: 'content_json',
      block_count: 4,
      has_cover_image: false,
      preview: { exists: false },
    });

    const [heading, intro, list, nested] = payload.blocks;

    // ≤80-char preview with ellipsis; the source text is far longer.
    expect(heading.id).toBe('h1');
    expect(heading.preview.length).toBe(80);
    expect(heading.preview.endsWith('…')).toBe(true);
    expect(heading.preview.startsWith('This heading text is deliberately')).toBe(true);
    expect(heading.depth).toBe(0);
    expect(heading.children_count).toBe(0);

    // Missing id filled deterministically WITHOUT writing.
    expect(intro.id).toMatch(/^b[0-9a-f]{10}$/);
    expect(intro.preview).toBe('Short intro');

    expect(list).toMatchObject({ id: 'list', depth: 0, children_count: 1 });
    expect(nested).toMatchObject({ id: 'nested', depth: 1, children_count: 0 });

    // Sha-bearing read — must bypass the cache.
    expect(mocks.loadPageContent.mock.calls[0][1]).toMatchObject({ skipCache: true });
  });

  it('previews a code exercise by its title', async () => {
    const block = (id: string, exercise: string) => ({
      id,
      type: 'codeExercise',
      props: { exercise },
    });
    mocks.loadPageContent.mockResolvedValue(
      jsonContent([
        block('one', JSON.stringify({ title: 'Greet a friend', files: [] })),
        block('none', ''),
      ])
    );
    const payload = parse(
      await pageContentOutlineTool.handler({ classroom: 'org/x', page_id: PAGE_ID }, CTX)
    );
    expect(payload.blocks.map((b: { preview: string }) => b.preview)).toEqual([
      'Greet a friend',
      '',
    ]);
  });

  it('derived ids are STABLE: outline twice yields identical ids', async () => {
    mocks.loadPageContent.mockResolvedValue(jsonContent(DOC()));
    const first = parse(
      await pageContentOutlineTool.handler({ classroom: 'org/x', page_id: PAGE_ID }, CTX)
    );
    mocks.loadPageContent.mockResolvedValue(jsonContent(DOC()));
    const second = parse(
      await pageContentOutlineTool.handler({ classroom: 'org/x', page_id: PAGE_ID }, CTX)
    );
    expect(second.blocks.map((b: { id: string }) => b.id)).toEqual(
      first.blocks.map((b: { id: string }) => b.id)
    );
  });

  it('legacy HTML page: format html, no blocks, migration guidance', async () => {
    mocks.loadPageContent.mockResolvedValue({
      format: 'html',
      blocks: '<h1>Legacy</h1>',
      coverImage: null,
      sha: 'html-sha',
    });

    const payload = parse(
      await pageContentOutlineTool.handler({ classroom: 'org/x', page_id: PAGE_ID }, CTX)
    );

    expect(payload).toMatchObject({
      format: 'html',
      sha: 'html-sha',
      sha_source: 'legacy_html',
      block_count: 0,
      blocks: [],
    });
    expect(payload.message).toMatch(/legacy HTML/);
    expect(payload.message).toMatch(/replace_all/);
    // Not a live classroom: nothing about live editing, no web-editor step.
    expect(payload.message).not.toMatch(/live/);
    expect(payload.message).not.toMatch(/web editor/);
  });

  it('reports a pending preview with commits_ahead and age', async () => {
    const twoHoursAgo = new Date(Date.now() - 2 * 3600_000).toISOString();
    mocks.getPreviewStatus.mockResolvedValue({
      exists: true,
      commits_ahead: 2,
      oldest_commit_at: twoHoursAgo,
    });

    const payload = parse(
      await pageContentOutlineTool.handler({ classroom: 'org/x', page_id: PAGE_ID }, CTX)
    );

    expect(payload.preview).toMatchObject({ exists: true, commits_ahead: 2, age: '2h' });
  });

  it("at: 'preview' reads FROM the preview branch", async () => {
    mocks.getPreviewStatus.mockResolvedValue({ exists: true, commits_ahead: 1 });

    await pageContentOutlineTool.handler(
      { classroom: 'org/x', page_id: PAGE_ID, at: 'preview' },
      CTX
    );

    expect(mocks.loadPageContent.mock.calls[0][1]).toMatchObject({
      skipCache: true,
      ref: PREVIEW_BRANCH,
    });
  });

  it("at: 'preview' without a pending preview is invalid_params", async () => {
    mocks.getPreviewStatus.mockResolvedValue({ exists: false });

    await expect(
      pageContentOutlineTool.handler({ classroom: 'org/x', page_id: PAGE_ID, at: 'preview' }, CTX)
    ).rejects.toMatchObject({ kind: 'invalid_params' });
    expect(mocks.loadPageContent).not.toHaveBeenCalled();
  });
});

// ─── page_content_get ────────────────────────────────────────────────────────

describe('page_content_get', () => {
  it('returns the whole doc with normalized ids and the sha', async () => {
    const payload = parse(
      await pageContentGetTool.handler({ classroom: 'org/x', page_id: PAGE_ID }, CTX)
    );

    expect(payload).toMatchObject({
      format: 'json',
      sha: 'sha-1',
      sha_source: 'content_json',
      block_count: 4,
    });
    expect(payload.blocks).toHaveLength(3); // top-level (nested rides inside)
    expect(payload.blocks[1].id).toMatch(/^b[0-9a-f]{10}$/); // normalized
    expect(payload.warning).toBeUndefined();
  });

  it('fetches a subset by block_ids, reaching nested blocks', async () => {
    const payload = parse(
      await pageContentGetTool.handler(
        { classroom: 'org/x', page_id: PAGE_ID, block_ids: ['nested', 'h1'] },
        CTX
      )
    );

    expect(payload.blocks).toHaveLength(2);
    expect(payload.blocks[0].id).toBe('nested');
    expect(payload.blocks[1].id).toBe('h1');
    expect(payload.block_count).toBe(4); // whole-doc count still reported
  });

  it('names an unknown block id (invalid_params)', async () => {
    await expect(
      pageContentGetTool.handler(
        { classroom: 'org/x', page_id: PAGE_ID, block_ids: ['ghost'] },
        CTX
      )
    ).rejects.toMatchObject({
      kind: 'invalid_params',
      message: expect.stringContaining("'ghost'"),
    });
  });

  it('warns on whole-doc reads of large documents (≥100 blocks)', async () => {
    const big = Array.from({ length: 120 }, (_, i) => ({
      id: `p${i}`,
      type: 'paragraph',
      content: [{ type: 'text', text: `Block ${i}` }],
    }));
    mocks.loadPageContent.mockResolvedValue(jsonContent(big, 'big-sha'));

    const whole = parse(
      await pageContentGetTool.handler({ classroom: 'org/x', page_id: PAGE_ID }, CTX)
    );
    expect(whole.warning).toMatch(/120 blocks/);

    const subset = parse(
      await pageContentGetTool.handler(
        { classroom: 'org/x', page_id: PAGE_ID, block_ids: ['p3'] },
        CTX
      )
    );
    expect(subset.warning).toBeUndefined();
  });

  it('legacy HTML page: returns the html with guidance instead of blocks', async () => {
    mocks.loadPageContent.mockResolvedValue({
      format: 'html',
      blocks: '<h1>Legacy</h1>',
      coverImage: null,
      sha: 'html-sha',
    });

    const payload = parse(
      await pageContentGetTool.handler({ classroom: 'org/x', page_id: PAGE_ID }, CTX)
    );

    expect(payload).toMatchObject({
      format: 'html',
      sha: 'html-sha',
      sha_source: 'legacy_html',
      html: '<h1>Legacy</h1>',
    });
    expect(payload.message).toMatch(/legacy HTML/);
  });
});

// ─── page_content_apply ──────────────────────────────────────────────────────

const APPLY_ARGS = {
  classroom: 'org/x',
  page_id: PAGE_ID,
  expected_sha: 'sha-1',
  ops: [
    {
      op: 'update' as const,
      id: 'h1',
      block: { type: 'heading', content: [{ type: 'text', text: 'New title' }] },
    },
  ],
};

describe('page_content_apply', () => {
  it('published page defaults to the preview branch (ensured, then committed to)', async () => {
    const payload = parse(await pageContentApplyTool.handler(APPLY_ARGS, CTX));

    expect(payload).toMatchObject({
      success: true,
      new_sha: 'new-sha',
      committed_to: 'preview',
      block_count: 4,
      applied: [{ op: 'update', id: 'h1' }],
    });

    // No existing preview → loaded from main (no ref), branch ensured, save on branch.
    expect(mocks.loadPageContent.mock.calls[0][1]).toEqual({ skipCache: true });
    expect(mocks.ensurePreviewBranch).toHaveBeenCalledTimes(1);
    const saveOpts = mocks.savePageContent.mock.calls[0][2] as Record<string, unknown>;
    expect(saveOpts).toMatchObject({ expectedSha: 'sha-1', branch: PREVIEW_BRANCH });
    expect(saveOpts.createOnly).toBeUndefined(); // an existing content.json is updated under its sha

    // The updated block landed (id preserved through the update op).
    const savedBlocks = mocks.savePageContent.mock.calls[0][1] as Array<{
      id: string;
      content: Array<{ text: string }>;
    }>;
    expect(savedBlocks[0].id).toBe('h1');
    expect(savedBlocks[0].content[0].text).toBe('New title');
  });

  it('draft page defaults to a direct commit on main', async () => {
    mocks.pageFindById.mockResolvedValue(DRAFT_PAGE);

    const payload = parse(await pageContentApplyTool.handler(APPLY_ARGS, CTX));

    expect(payload.committed_to).toBe('main');
    expect(mocks.getPreviewStatus).not.toHaveBeenCalled();
    expect(mocks.ensurePreviewBranch).not.toHaveBeenCalled();
    const saveOpts = mocks.savePageContent.mock.calls[0][2] as Record<string, unknown>;
    expect(saveOpts.branch).toBeUndefined();
    expect(saveOpts.expectedSha).toBe('sha-1');
  });

  it('a code block’s collapsible prop goes in through apply and comes back from get', async () => {
    mocks.pageFindById.mockResolvedValue(DRAFT_PAGE);
    const block = {
      id: 'code',
      type: 'codeBlock',
      props: { language: 'ts', collapsible: true },
      content: [{ type: 'text', text: 'const a = 1;' }],
    };
    await pageContentApplyTool.handler(
      {
        classroom: 'org/x',
        page_id: PAGE_ID,
        expected_sha: 'sha-1',
        ops: [{ op: 'insert', blocks: [block], position: { at: 'end' } }],
      },
      CTX
    );
    const saved = mocks.savePageContent.mock.calls[0][1] as Array<{ id: string; props?: unknown }>;
    expect(saved.find(b => b.id === 'code')?.props).toEqual({ language: 'ts', collapsible: true });

    mocks.loadPageContent.mockResolvedValue(jsonContent([...DOC(), block]));
    const payload = parse(
      await pageContentGetTool.handler(
        { classroom: 'org/x', page_id: PAGE_ID, block_ids: ['code'] },
        CTX
      )
    );
    expect(payload.blocks[0].props).toEqual({ language: 'ts', collapsible: true });
  });

  it('a heading’s step prop goes in through apply and comes back from get', async () => {
    mocks.pageFindById.mockResolvedValue(DRAFT_PAGE);
    const block = {
      id: 'step1',
      type: 'heading',
      props: { level: 2, step: true, checkable: true },
      content: [{ type: 'text', text: 'Run it' }],
    };
    await pageContentApplyTool.handler(
      {
        classroom: 'org/x',
        page_id: PAGE_ID,
        expected_sha: 'sha-1',
        ops: [{ op: 'insert', blocks: [block], position: { at: 'end' } }],
      },
      CTX
    );
    const saved = mocks.savePageContent.mock.calls[0][1] as Array<{ id: string; props?: unknown }>;
    expect(saved.find(b => b.id === 'step1')?.props).toEqual({
      level: 2,
      step: true,
      checkable: true,
    });

    mocks.loadPageContent.mockResolvedValue(jsonContent([...DOC(), block]));
    const payload = parse(
      await pageContentGetTool.handler(
        { classroom: 'org/x', page_id: PAGE_ID, block_ids: ['step1'] },
        CTX
      )
    );
    expect(payload.blocks[0].props).toEqual({ level: 2, step: true, checkable: true });
  });

  it("explicit commit overrides both defaults ('direct' on published, 'preview' on draft)", async () => {
    // Published + direct → main.
    let payload = parse(
      await pageContentApplyTool.handler({ ...APPLY_ARGS, commit: 'direct' as const }, CTX)
    );
    expect(payload.committed_to).toBe('main');
    expect(mocks.ensurePreviewBranch).not.toHaveBeenCalled();

    // Draft + preview → preview branch.
    mocks.pageFindById.mockResolvedValue(DRAFT_PAGE);
    payload = parse(
      await pageContentApplyTool.handler({ ...APPLY_ARGS, commit: 'preview' as const }, CTX)
    );
    expect(payload.committed_to).toBe('preview');
    expect(mocks.ensurePreviewBranch).toHaveBeenCalledTimes(1);
  });

  it('stacks onto an EXISTING preview: loads from the branch it will commit to', async () => {
    mocks.getPreviewStatus.mockResolvedValue({ exists: true, commits_ahead: 1 });

    await pageContentApplyTool.handler(APPLY_ARGS, CTX);

    expect(mocks.loadPageContent.mock.calls[0][1]).toMatchObject({
      skipCache: true,
      ref: PREVIEW_BRANCH,
    });
    const saveOpts = mocks.savePageContent.mock.calls[0][2] as Record<string, unknown>;
    expect(saveOpts.branch).toBe(PREVIEW_BRANCH);
  });

  it('stale expected_sha → CONTENT_CONFLICT, and the write never happens', async () => {
    await expect(
      pageContentApplyTool.handler({ ...APPLY_ARGS, expected_sha: 'stale-sha' }, CTX)
    ).rejects.toMatchObject({
      kind: 'invalid_params',
      code: 'CONTENT_CONFLICT',
      message: expect.stringContaining('page_content_get'),
    });
    expect(mocks.savePageContent).not.toHaveBeenCalled();
    expect(mocks.auditCreate).not.toHaveBeenCalled();
  });

  it('a 409 from the save (race after our read) also maps to CONTENT_CONFLICT', async () => {
    mocks.savePageContent.mockRejectedValue(
      Object.assign(new Error('File was modified by someone else'), { status: 409 })
    );

    await expect(pageContentApplyTool.handler(APPLY_ARGS, CTX)).rejects.toMatchObject({
      kind: 'invalid_params',
      code: 'CONTENT_CONFLICT',
    });
    expect(mocks.auditCreate).not.toHaveBeenCalled();
  });

  it('a 409 after THIS apply created the branch deletes the fresh (empty) preview', async () => {
    mocks.ensurePreviewBranch.mockResolvedValue({ branch: PREVIEW_BRANCH, created: true });
    mocks.savePageContent.mockRejectedValue(
      Object.assign(new Error('File was modified by someone else'), { status: 409 })
    );

    await expect(pageContentApplyTool.handler(APPLY_ARGS, CTX)).rejects.toMatchObject({
      code: 'CONTENT_CONFLICT',
    });
    expect(mocks.discardPreview).toHaveBeenCalledTimes(1);
  });

  it('a 409 while STACKING keeps the pre-existing preview branch and names the preview re-read', async () => {
    mocks.getPreviewStatus.mockResolvedValue({ exists: true, commits_ahead: 1 });
    mocks.ensurePreviewBranch.mockResolvedValue({ branch: PREVIEW_BRANCH, created: false });
    mocks.savePageContent.mockRejectedValue(Object.assign(new Error('conflict'), { status: 409 }));

    await expect(pageContentApplyTool.handler(APPLY_ARGS, CTX)).rejects.toMatchObject({
      code: 'CONTENT_CONFLICT',
      message: expect.stringContaining("at: 'preview'"),
    });
    expect(mocks.discardPreview).not.toHaveBeenCalled();
  });

  it('non-stacking conflict messages do NOT point at the preview', async () => {
    await expect(
      pageContentApplyTool.handler({ ...APPLY_ARGS, expected_sha: 'stale-sha' }, CTX)
    ).rejects.toMatchObject({
      code: 'CONTENT_CONFLICT',
      message: expect.not.stringContaining("at: 'preview'"),
    });
  });

  it('create path (no content file yet): saves WITHOUT an expectedSha lock', async () => {
    mocks.loadPageContent.mockResolvedValue({
      format: 'none',
      blocks: null,
      coverImage: null,
      sha: null,
    });

    const payload = parse(
      await pageContentApplyTool.handler(
        {
          ...APPLY_ARGS,
          commit: 'direct' as const,
          ops: [
            {
              op: 'replace_all' as const,
              blocks: [{ type: 'paragraph', content: [{ type: 'text', text: 'First' }] }],
            },
          ],
        },
        CTX
      )
    );

    expect(payload).toMatchObject({ success: true, block_count: 1 });
    const saveOpts = mocks.savePageContent.mock.calls[0][2] as Record<string, unknown>;
    // A sha-less create: put() would 409 any expectedSha against a missing
    // file, so the lock is GitHub's own create semantics (422 on existence).
    expect(saveOpts.expectedSha).toBeUndefined();
    expect(saveOpts.createOnly).toBe(true);
  });

  it('create race: a 422 from the sha-less create maps to CONTENT_CONFLICT', async () => {
    mocks.loadPageContent.mockResolvedValue({
      format: 'none',
      blocks: null,
      coverImage: null,
      sha: null,
    });
    mocks.savePageContent.mockRejectedValue(
      Object.assign(new Error('Invalid request. "sha" wasn\'t supplied.'), { status: 422 })
    );

    await expect(
      pageContentApplyTool.handler(
        {
          ...APPLY_ARGS,
          commit: 'direct' as const,
          ops: [{ op: 'replace_all' as const, blocks: [] }],
        },
        CTX
      )
    ).rejects.toMatchObject({ kind: 'invalid_params', code: 'CONTENT_CONFLICT' });
    expect(mocks.auditCreate).not.toHaveBeenCalled();
  });

  it('a failed content read errors out — a replace_all does not write over it', async () => {
    // The read rejects rather than answering format 'none' (pageContent
    // service), and replace_all is the one op a non-json read admits: it would
    // otherwise create content.json from the payload, with no sha to lock on.
    mocks.loadPageContent.mockRejectedValue(
      Object.assign(new Error('Server Error'), { status: 503 })
    );

    await expect(
      pageContentApplyTool.handler(
        {
          ...APPLY_ARGS,
          commit: 'direct' as const,
          ops: [
            {
              op: 'replace_all' as const,
              blocks: [{ type: 'paragraph', content: [{ type: 'text', text: 'Fresh' }] }],
            },
          ],
        },
        CTX
      )
    ).rejects.toMatchObject({ message: expect.stringContaining('Server Error') });

    expect(mocks.savePageContent).not.toHaveBeenCalled();
    expect(mocks.ensurePreviewBranch).not.toHaveBeenCalled();
    expect(mocks.auditCreate).not.toHaveBeenCalled();
  });

  it('a save refusing a term mark is not a conflict, and drops the fresh preview', async () => {
    mocks.ensurePreviewBranch.mockResolvedValue({ branch: PREVIEW_BRANCH, created: true });
    mocks.savePageContent.mockRejectedValue(new PageTermNotInClassroomError());
    await expect(pageContentApplyTool.handler(APPLY_ARGS, CTX)).rejects.toMatchObject({
      kind: 'invalid_params',
      code: 'UNKNOWN_TERM',
      message: TERM_REFUSAL,
    });
    expect(mocks.discardPreview).toHaveBeenCalledTimes(1);
    expect(mocks.auditCreate).not.toHaveBeenCalled();
  });

  it('on a create, a term refusal is not read as the create race', async () => {
    mocks.loadPageContent.mockResolvedValue({
      format: 'none',
      blocks: null,
      coverImage: null,
      sha: null,
    });
    mocks.savePageContent.mockRejectedValue(
      new PageTermNotInClassroomError({ otherClassroom: true })
    );
    await expect(
      pageContentApplyTool.handler(
        {
          ...APPLY_ARGS,
          commit: 'direct' as const,
          ops: [{ op: 'replace_all' as const, blocks: [] }],
        },
        CTX
      )
    ).rejects.toMatchObject({
      kind: 'invalid_params',
      code: 'UNKNOWN_TERM',
      refusal: 'other_classroom',
    });
  });

  it('a 422 when content DID exist is not swallowed as a conflict', async () => {
    mocks.savePageContent.mockRejectedValue(
      Object.assign(new Error('Validation Failed'), { status: 422 })
    );

    await expect(pageContentApplyTool.handler(APPLY_ARGS, CTX)).rejects.toMatchObject({
      message: expect.stringContaining('Validation Failed'),
    });
  });

  it('reports deterministic id re-mints for colliding client-supplied ids', async () => {
    const payload = parse(
      await pageContentApplyTool.handler(
        {
          ...APPLY_ARGS,
          ops: [
            {
              op: 'insert' as const,
              // 'h1' collides with the existing heading block's id.
              blocks: [{ id: 'h1', type: 'paragraph', content: [] }],
              position: { at: 'end' as const },
            },
          ],
        },
        CTX
      )
    );

    expect(payload.applied[0]).toMatchObject({
      op: 'insert',
      reminted_ids: [{ from: 'h1', to: expect.stringMatching(/^b[0-9a-f]{10}$/) }],
    });
    expect(payload.applied[0].ids).toEqual([payload.applied[0].reminted_ids[0].to]);
    // The saved doc has no duplicate ids.
    const savedBlocks = mocks.savePageContent.mock.calls[0][1] as Array<{ id: string }>;
    const ids = savedBlocks.map(b => b.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('an insert answers with the ids of its blocks, given or not', async () => {
    const plain = { type: 'paragraph', content: [{ type: 'text', text: 'Same' }] };
    const insert = (...blocks: unknown[]) => ({
      op: 'insert' as const,
      blocks,
      position: { at: 'start' as const },
    });
    // Two inserts of the same text: the second gets an id of its own.
    const ops = [insert({ id: 'mine', ...plain }, plain), insert({ id: 'x2', ...plain }, plain)];
    const payload = parse(await pageContentApplyTool.handler({ ...APPLY_ARGS, ops } as never, CTX));
    const saved = mocks.savePageContent.mock.calls[0][1] as Array<{ id: string }>;
    const [x2, second, mine, first] = saved.map(block => block.id);
    expect([x2, mine]).toEqual(['x2', 'mine']);
    expect(second).not.toBe(first);
    expect(payload.applied).toEqual([
      { op: 'insert', count: 2, ids: [mine, first] },
      { op: 'insert', count: 2, ids: [x2, second] },
    ]);
    // The audit row says the same.
    const { data } = mocks.auditCreate.mock.calls[0][0] as { data: { ops: unknown } };
    expect(data.ops).toEqual(payload.applied);
  });

  it('unknown block id in an op → invalid_params naming it, no write', async () => {
    await expect(
      pageContentApplyTool.handler(
        { ...APPLY_ARGS, ops: [{ op: 'delete' as const, id: 'ghost' }] },
        CTX
      )
    ).rejects.toMatchObject({
      kind: 'invalid_params',
      message: expect.stringContaining("'ghost'"),
    });
    expect(mocks.savePageContent).not.toHaveBeenCalled();
  });

  it('legacy HTML page refuses granular ops with migration guidance', async () => {
    mocks.loadPageContent.mockResolvedValue({
      format: 'html',
      blocks: '<h1>Legacy</h1>',
      coverImage: null,
      sha: 'html-sha',
    });

    await expect(
      pageContentApplyTool.handler({ ...APPLY_ARGS, expected_sha: 'html-sha' }, CTX)
    ).rejects.toMatchObject({
      kind: 'invalid_params',
      message: expect.stringMatching(/legacy HTML/),
    });
    expect(mocks.savePageContent).not.toHaveBeenCalled();
  });

  it('legacy HTML page allows replace_all (fresh wrapper, ids filled, sha still checked)', async () => {
    mocks.loadPageContent.mockResolvedValue({
      format: 'html',
      blocks: '<h1>Legacy</h1>',
      coverImage: null,
      sha: 'html-sha',
    });

    const payload = parse(
      await pageContentApplyTool.handler(
        {
          ...APPLY_ARGS,
          expected_sha: 'html-sha',
          commit: 'direct' as const,
          ops: [
            {
              op: 'replace_all' as const,
              blocks: [{ type: 'paragraph', content: [{ type: 'text', text: 'Fresh' }] }],
            },
          ],
        },
        CTX
      )
    );

    expect(payload).toMatchObject({ success: true, committed_to: 'main', block_count: 1 });
    const savedBlocks = mocks.savePageContent.mock.calls[0][1] as Array<{ id: string }>;
    expect(savedBlocks[0].id).toMatch(/^b[0-9a-f]{10}$/); // ids persisted on first apply

    // And a STALE sha against the html file still conflicts.
    mocks.savePageContent.mockClear();
    await expect(
      pageContentApplyTool.handler(
        {
          ...APPLY_ARGS,
          expected_sha: 'stale',
          ops: [{ op: 'replace_all' as const, blocks: [] }],
        },
        CTX
      )
    ).rejects.toMatchObject({ code: 'CONTENT_CONFLICT' });
    expect(mocks.savePageContent).not.toHaveBeenCalled();
  });

  describe('legacy HTML page + replace_all creates content.json', () => {
    const LEGACY = {
      format: 'html',
      blocks: '<h1>Legacy</h1><p>Old body</p>',
      coverImage: null,
      sha: 'html-sha',
    };
    const REPLACE_ARGS = {
      ...APPLY_ARGS,
      expected_sha: 'html-sha',
      ops: [
        {
          op: 'replace_all' as const,
          blocks: [
            { type: 'heading', content: [{ type: 'text', text: 'Converted' }] },
            { type: 'paragraph', content: [{ type: 'text', text: 'Body' }] },
          ],
        },
      ],
    };

    beforeEach(() => {
      mocks.loadPageContent.mockResolvedValue(LEGACY);
    });

    it('draft, direct: writes content.json on main WITHOUT index.html’s sha as the lock', async () => {
      mocks.pageFindById.mockResolvedValue(DRAFT_PAGE);

      const payload = parse(await pageContentApplyTool.handler(REPLACE_ARGS, CTX));

      expect(payload).toMatchObject({ success: true, committed_to: 'main', block_count: 2 });
      expect(mocks.ensurePreviewBranch).not.toHaveBeenCalled();
      const saveOpts = mocks.savePageContent.mock.calls[0][2] as Record<string, unknown>;
      // index.html's sha names a different file: as content.json's expectedSha
      // it would 409 every first write (GitHub sees a missing file + a sha).
      expect(saveOpts.expectedSha).toBeUndefined();
      // Create-only: a content.json made since the read is refused, not overwritten.
      expect(saveOpts.createOnly).toBe(true);
      expect(saveOpts.branch).toBeUndefined();
    });

    it('published, preview: content.json is created on the preview branch, then accept merges it', async () => {
      const payload = parse(await pageContentApplyTool.handler(REPLACE_ARGS, CTX));

      expect(payload).toMatchObject({ success: true, committed_to: 'preview', block_count: 2 });
      // No preview yet → read from main (the legacy page), branch cut, then saved on it.
      expect(mocks.loadPageContent.mock.calls[0][1]).toEqual({ skipCache: true });
      expect(mocks.ensurePreviewBranch).toHaveBeenCalledTimes(1);
      const saveOpts = mocks.savePageContent.mock.calls[0][2] as Record<string, unknown>;
      expect(saveOpts.expectedSha).toBeUndefined();
      expect(saveOpts.createOnly).toBe(true);
      expect(saveOpts.branch).toBe(PREVIEW_BRANCH);

      mocks.getPreviewStatus.mockResolvedValue({ exists: true, commits_ahead: 1 });
      mocks.acceptPreview.mockResolvedValue({ merged: true, sha: 'content-json-sha' });
      const accepted = parse(
        await pagePreviewAcceptTool.handler({ classroom: 'org/x', page_id: PAGE_ID }, CTX)
      );
      expect(accepted).toEqual({ success: true, merged: true, new_sha: 'content-json-sha' });
      expect(mocks.acceptPreview).toHaveBeenCalledTimes(1);
    });

    it('a stale legacy sha is still refused, on both paths, before any branch or write', async () => {
      for (const page of [DRAFT_PAGE, PAGE]) {
        mocks.pageFindById.mockResolvedValue(page);
        await expect(
          pageContentApplyTool.handler({ ...REPLACE_ARGS, expected_sha: 'stale-html-sha' }, CTX)
        ).rejects.toMatchObject({ code: 'CONTENT_CONFLICT' });
      }
      expect(mocks.ensurePreviewBranch).not.toHaveBeenCalled();
      expect(mocks.savePageContent).not.toHaveBeenCalled();
      expect(mocks.auditCreate).not.toHaveBeenCalled();
    });

    it('a conflict reported by the content.json create is CONTENT_CONFLICT, fresh branch cleaned up', async () => {
      for (const status of [409, 422]) {
        mocks.discardPreview.mockClear();
        mocks.savePageContent.mockRejectedValue(
          Object.assign(new Error('content.json write refused'), { status })
        );

        await expect(pageContentApplyTool.handler(REPLACE_ARGS, CTX)).rejects.toMatchObject({
          code: 'CONTENT_CONFLICT',
        });
        expect(mocks.discardPreview).toHaveBeenCalledTimes(1);
      }
      expect(mocks.auditCreate).not.toHaveBeenCalled();
    });
  });

  it('writes ONE enriched audit row per apply', async () => {
    await pageContentApplyTool.handler(
      {
        ...APPLY_ARGS,
        ops: [
          { op: 'update' as const, id: 'h1', block: { type: 'heading', content: [] } },
          { op: 'delete' as const, id: 'list' },
          {
            op: 'insert' as const,
            blocks: [{ type: 'paragraph', content: [] }],
            position: { at: 'end' as const },
          },
        ],
      },
      CTX
    );

    expect(mocks.auditCreate).toHaveBeenCalledTimes(1);
    const audit = mocks.auditCreate.mock.calls[0][0] as {
      resource_type: string;
      resource_id: string;
      action: string;
      data: Record<string, unknown>;
    };
    expect(audit).toMatchObject({
      resource_type: 'PAGES',
      resource_id: PAGE_ID,
      action: 'UPDATE',
    });
    expect(audit.data).toMatchObject({
      tool: 'page_content_apply',
      ops: [
        { op: 'update', id: 'h1' },
        { op: 'delete', id: 'list' },
        { op: 'insert', count: 1 },
      ],
      expected_sha: 'sha-1',
      new_sha: 'new-sha',
      commit_sha: 'commit-sha',
      committed_to: 'preview',
      prior_block_count: 4, // delete op present → prior count recorded
    });
  });

  it('omits prior_block_count when no destructive op is present', async () => {
    await pageContentApplyTool.handler(APPLY_ARGS, CTX);
    const audit = mocks.auditCreate.mock.calls[0][0] as { data: Record<string, unknown> };
    expect('prior_block_count' in audit.data).toBe(false);
  });
});

// ─── page_content_apply: content BlockNote cannot open ───────────────────────

describe('page_content_apply refuses content the page editor cannot open', () => {
  const run = (text: string, styles: Record<string, unknown> = {}) => ({
    type: 'text',
    text,
    styles,
  });
  const boldCode = { type: 'paragraph', content: [run('useFetcher', { bold: true, code: true })] };

  /** The refusal, with nothing written anywhere and no audit row. */
  async function refused(args: Record<string, unknown>) {
    const error = await pageContentApplyTool
      .handler(
        { classroom: 'org/x', page_id: PAGE_ID, expected_sha: 'sha-1', ...args } as never,
        CTX
      )
      .then(
        () => null,
        (e: unknown) =>
          e as { kind: string; code: string; message: string; data: { problems: unknown[] } }
      );
    expect(error).toMatchObject({ kind: 'invalid_params', code: 'INVALID_CONTENT' });
    expect(mocks.ensurePreviewBranch).not.toHaveBeenCalled();
    expect(mocks.savePageContent).not.toHaveBeenCalled();
    expect(mocks.auditCreate).not.toHaveBeenCalled();
    return error!;
  }

  it('an update making a block code AND bold, naming the block and the problem', async () => {
    const error = await refused({ ops: [{ op: 'update', id: 'h1', block: boldCode }] });
    expect(error.message).toContain(
      `block 'h1' (paragraph, "useFetcher"): inline code can't also be bold`
    );
    expect(error.message).toMatch(/^Nothing was written/);
    expect(error.data.problems).toEqual([
      {
        blockId: 'h1',
        blockType: 'paragraph',
        problem: "inline code can't also be bold",
        text: 'useFetcher',
      },
    ]);
  });

  it('a heading whose level is not 1 to 6, naming the level it has', async () => {
    const error = await refused({
      ops: [
        {
          op: 'update',
          id: 'h1',
          block: { type: 'heading', props: { level: '2 ' }, content: [run('Setup')] },
        },
      ],
    });
    expect(error.message).toContain(
      `block 'h1' (heading, "Setup"): heading level must be 1, 2, 3, 4, 5 or 6 (it is "2 ")`
    );
  });

  it('inserted blocks: code inside a link, and a link stored as a text style', async () => {
    const error = await refused({
      mode: 'live',
      ops: [
        {
          op: 'insert',
          position: { at: 'end' },
          blocks: [
            {
              id: 'new-a',
              type: 'paragraph',
              content: [
                {
                  type: 'link',
                  href: 'https://react.dev',
                  content: [run('<StrictMode>', { code: true })],
                },
              ],
            },
            {
              id: 'new-b',
              type: 'numberedListItem',
              content: [run('docs', { href: 'https://kotlinlang.org' })],
            },
          ],
        },
      ],
    });
    expect(error.data.problems).toEqual([
      expect.objectContaining({ blockId: 'new-a', problem: "inline code can't be inside a link" }),
      expect.objectContaining({ blockId: 'new-b', problem: "unknown text style 'href'" }),
    ]);
  });

  it('a guessed term style names the term style and lexicon_list; any other unknown style does not', async () => {
    const hint =
      "A lexicon term is the text style term, its value a term id from lexicon_list: { term: '<id>' }.";
    for (const style of ['lexicon', 'termId', 'glossaryTerm']) {
      mocks.ensurePreviewBranch.mockClear();
      const error = await refused({
        ops: [
          {
            op: 'update',
            id: 'h1',
            block: { type: 'paragraph', content: [run('closure', { [style]: 'id-1' })] },
          },
        ],
      });
      expect(error.data.problems, style).toEqual([
        expect.objectContaining({ problem: `unknown text style '${style}'` }),
      ]);
      expect(error.message, style).toContain(hint);
    }
    const other = await refused({
      ops: [
        {
          op: 'update',
          id: 'h1',
          block: { type: 'paragraph', content: [run('red', { colour: 'red' })] },
        },
      ],
    });
    expect(other.message).not.toContain('lexicon_list');
  });

  it('a very long unknown style name gets no term hint, and is judged quickly', () => {
    const problem = (name: string) => ({
      blockId: 'h1',
      blockType: 'paragraph',
      problem: `unknown text style '${name}'`,
    });
    const long = `${'term'.repeat(50_000)}'x`;
    const started = performance.now();
    const error = invalidContentError([problem(long)], 'Fix the blocks named and retry.');
    expect(performance.now() - started).toBeLessThan(250);
    expect(error.message).not.toContain('lexicon_list');

    const short = invalidContentError([problem('termId')], 'Fix the blocks named and retry.');
    expect(short.message).toContain(
      "A lexicon term is the text style term, its value a term id from lexicon_list: { term: '<id>' }."
    );
  });

  it('a replace_all is judged as a whole', async () => {
    const error = await refused({ ops: [{ op: 'replace_all', blocks: [boldCode] }] });
    expect(error.data.problems).toHaveLength(1);
  });

  it('a bad run already on the page does not block an edit elsewhere', async () => {
    mocks.loadPageContent.mockResolvedValue(jsonContent([...DOC(), { id: 'old', ...boldCode }]));
    const payload = parse(await pageContentApplyTool.handler(APPLY_ARGS, CTX));
    expect(payload.success).toBe(true);
    expect(mocks.savePageContent).toHaveBeenCalledTimes(1);
  });

  it('an untouched bad block hides no new problem beside it in the same tree', async () => {
    const parent = {
      id: 'parent',
      type: 'bulletListItem',
      content: [run('top')],
      children: [
        { id: 'old-href', type: 'paragraph', content: [run('x', { href: 'https://a.dev' })] },
      ],
    };
    mocks.loadPageContent.mockResolvedValue(jsonContent([...DOC(), parent]));
    const error = await refused({
      ops: [
        { op: 'insert', position: { after: 'old-href' }, blocks: [{ id: 'new', ...boldCode }] },
      ],
    });
    expect(error.data.problems).toEqual([
      expect.objectContaining({ blockId: 'new', problem: "inline code can't also be bold" }),
    ]);
  });

  it('but the block itself, once touched, must be fixed: kept bad is refused, fixed is written', async () => {
    mocks.loadPageContent.mockResolvedValue(jsonContent([...DOC(), { id: 'old', ...boldCode }]));
    await refused({
      ops: [
        { op: 'update', id: 'old', block: { ...boldCode, props: { textAlignment: 'center' } } },
      ],
    });
    const fixed = { type: 'paragraph', content: [run('useFetcher', { code: true })] };
    const payload = parse(
      await pageContentApplyTool.handler(
        { ...APPLY_ARGS, ops: [{ op: 'update', id: 'old', block: fixed }] },
        CTX
      )
    );
    expect(payload.success).toBe(true);
  });
});

// ─── page_content_apply: lexicon term marks ──────────────────────────────────

describe("page_content_apply: term marks it adds must be terms of the page's classroom", () => {
  const TERM_ID = '0b6d7a52-3c1e-4d8f-9a2b-6f1e2d3c4b5a';
  const OTHER_TERM_ID = '1c7e8b63-4d2f-4e9a-8b3c-7a2f3e4d5c6b';
  const run = (text: string, styles: Record<string, unknown> = {}) => ({
    type: 'text',
    text,
    styles,
  });

  /** The refusal: an invalid-input error, nothing written or audited. */
  async function refused(args: Record<string, unknown>) {
    const error = await pageContentApplyTool
      .handler(
        { classroom: 'org/x', page_id: PAGE_ID, expected_sha: 'sha-1', ...args } as never,
        CTX
      )
      .then(
        () => null,
        (e: unknown) => e as { kind: string; code: string; message: string; refusal?: string }
      );
    expect(error).toMatchObject({ kind: 'invalid_params', code: 'UNKNOWN_TERM' });
    // The same answer for an id of no term and another classroom's, naming
    // where this class's term ids are.
    expect(error?.message).toBe(TERM_REFUSAL);
    expect(mocks.ensurePreviewBranch).not.toHaveBeenCalled();
    expect(mocks.savePageContent).not.toHaveBeenCalled();
    expect(mocks.auditCreate).not.toHaveBeenCalled();
    return error;
  }

  it('an update whose block marks an id that is no term', async () => {
    await refused({
      ops: [
        {
          op: 'update',
          id: 'h1',
          block: { type: 'paragraph', content: [run('A '), run('closure', { term: TERM_ID })] },
        },
      ],
    });
  });

  it('inserted blocks: a term inside a link, in a child, in a table cell, with any value', async () => {
    const cases: unknown[] = [
      {
        type: 'paragraph',
        content: [
          { type: 'link', href: 'https://react.dev', content: [run('hook', { term: TERM_ID })] },
        ],
      },
      {
        type: 'bulletListItem',
        content: [run('top')],
        children: [{ type: 'paragraph', content: [run('x', { term: 'not-a-uuid' })] }],
      },
      {
        type: 'table',
        content: {
          type: 'tableContent',
          rows: [{ cells: [{ type: 'tableCell', content: [run('state', { term: TERM_ID })] }] }],
        },
      },
    ];
    for (const block of cases) {
      await refused({
        mode: 'live',
        ops: [{ op: 'insert', position: { at: 'end' }, blocks: [block] }],
      });
    }
  });

  it('a replace_all, behind ops that bring none', async () => {
    await refused({
      ops: [
        { op: 'move', id: 'h1', position: { at: 'end' } },
        {
          op: 'replace_all',
          blocks: [{ type: 'paragraph', content: [run('t', { term: TERM_ID })] }],
        },
      ],
    });
  });

  it("writes a mark of a term of the page's own classroom, asking with the page row's classroom", async () => {
    const block = {
      type: 'paragraph',
      content: [run('A '), run('closure', { term: OWN_TERM_ID })],
    };
    const payload = parse(
      await pageContentApplyTool.handler(
        { ...APPLY_ARGS, ops: [{ op: 'update', id: 'h1', block }] } as never,
        CTX
      )
    );
    expect(payload.success).toBe(true);
    expect(mocks.assertTermMarksAddable).toHaveBeenCalledWith(
      expect.objectContaining({ classroomId: PAGE.classroom_id })
    );
    expect(mocks.savePageContent).toHaveBeenCalledTimes(1);
  });

  it("another classroom's term answers exactly as an id of no term, marked other_classroom", async () => {
    const ops = (termId: string) => [
      {
        op: 'update',
        id: 'h1',
        block: { type: 'paragraph', content: [run('closure', { term: termId })] },
      },
    ];
    const foreign = await refused({ ops: ops(FOREIGN_TERM_ID) });
    const missing = await refused({ ops: ops(TERM_ID) });
    expect(foreign?.message).toBe(missing?.message);
    expect(foreign?.code).toBe(missing?.code);
    expect(foreign?.refusal).toBe('other_classroom');
    expect(missing?.refusal).toBeUndefined();
  });

  it('through the registry: the same answer, and one other_classroom row for the foreign id only', async () => {
    const args = (termId: string) => ({
      classroom: 'org/x',
      page_id: PAGE_ID,
      expected_sha: 'sha-1',
      ops: [
        {
          op: 'update',
          id: 'h1',
          block: { type: 'paragraph', content: [run('closure', { term: termId })] },
        },
      ],
    });
    const missing = await callThroughRegistry(pageContentApplyTool, args(TERM_ID), 'teacher-1');
    expect(missing.isError).toBe(true);
    expect(mocks.auditCreate).not.toHaveBeenCalled();

    const foreign = await callThroughRegistry(
      pageContentApplyTool,
      args(FOREIGN_TERM_ID),
      'teacher-1'
    );
    expect(foreign.isError).toBe(true);
    expect(foreign.content[0].text).toBe(missing.content[0].text);
    expect(mocks.savePageContent).not.toHaveBeenCalled();
    expect(mocks.auditCreate).toHaveBeenCalledTimes(1);
    expect(mocks.auditCreate.mock.calls[0][0]).toMatchObject({
      action: 'ACCESS_DENIED',
      resource_type: 'CLASSROOM',
      resource_id: 'class-1',
      role: 'TEACHER',
      data: expect.objectContaining({ tool: 'page_content_apply', reason: 'other_classroom' }),
    });
  });

  it('a term already on the page does not block an edit that brings none', async () => {
    mocks.loadPageContent.mockResolvedValue(
      jsonContent([
        ...DOC(),
        { id: 'old', type: 'paragraph', content: [run('t', { term: TERM_ID })] },
      ])
    );
    const payload = parse(await pageContentApplyTool.handler(APPLY_ARGS, CTX));
    expect(payload.success).toBe(true);
  });

  describe('a page that already marks a term', () => {
    const marked = (termId: string) => ({
      type: 'paragraph',
      content: [run('A '), run('closure', { term: termId })],
    });
    beforeEach(() => {
      mocks.loadPageContent.mockResolvedValue(
        jsonContent([...DOC(), { id: 'old', ...marked(TERM_ID) }])
      );
    });

    it('writes an edit that keeps the mark, on main and on a new preview', async () => {
      for (const mode of ['live', 'preview'] as const) {
        mocks.savePageContent.mockClear();
        const payload = parse(
          await pageContentApplyTool.handler(
            {
              ...APPLY_ARGS,
              mode,
              ops: [
                { op: 'update', id: 'old', block: marked(TERM_ID) },
                { op: 'insert', position: { at: 'end' }, blocks: [marked(TERM_ID)] },
              ],
            } as never,
            CTX
          )
        );
        expect(payload.success).toBe(true);
        expect(mocks.savePageContent).toHaveBeenCalledTimes(1);
      }
    });

    it('refuses a term id it does not mark', async () => {
      await refused({ ops: [{ op: 'update', id: 'old', block: marked(OTHER_TERM_ID) }] });
    });
  });
});

// ─── page_preview_accept ─────────────────────────────────────────────────────

describe('page_preview_accept', () => {
  const badPreview = () => [
    ...DOC(),
    {
      id: 'agent',
      type: 'paragraph',
      content: [{ type: 'text', text: 'docs', styles: { href: 'https://x.dev' } }],
    },
  ];

  it('refuses a preview holding content the page editor cannot open, merging nothing', async () => {
    mocks.getPreviewStatus.mockResolvedValue({ exists: true, commits_ahead: 1 });
    mocks.loadPageContent.mockImplementation(async (_page, options?: { ref?: string }) =>
      options?.ref === PREVIEW_BRANCH ? jsonContent(badPreview(), 'p-sha') : jsonContent()
    );
    const error = (await pagePreviewAcceptTool
      .handler({ classroom: 'org/x', page_id: PAGE_ID }, CTX)
      .catch((e: unknown) => e)) as { code: string; message: string };
    expect(error).toMatchObject({ code: 'INVALID_CONTENT' });
    expect(error.message).toContain(`block 'agent' (paragraph, "docs"): unknown text style 'href'`);
    expect(error.message).toContain("{ type: 'link', href, content: [text runs] }");
    expect(error.message).not.toContain('Inline code');
    expect(error.message).toMatch(/page_content_apply.*page_preview_discard/);
    // Judged against the page the preview started from.
    expect(mocks.loadPageContent.mock.calls.map(c => (c[1] as { ref?: string }).ref)).toEqual(
      expect.arrayContaining([PREVIEW_BRANCH, 'base-sha'])
    );
    expect(mocks.acceptPreview).not.toHaveBeenCalled();
    expect(mocks.resolvePreviewConflicts).not.toHaveBeenCalled();
    expect(mocks.auditCreate).not.toHaveBeenCalled();
  });

  it('a bad block the preview did not touch does not stop the accept', async () => {
    mocks.getPreviewStatus.mockResolvedValue({ exists: true, commits_ahead: 1 });
    mocks.loadPageContent.mockResolvedValue(jsonContent(badPreview()));
    mocks.acceptPreview.mockResolvedValue({ merged: true, sha: 'merge-sha' });
    const payload = parse(
      await pagePreviewAcceptTool.handler({ classroom: 'org/x', page_id: PAGE_ID }, CTX)
    );
    expect(payload.merged).toBe(true);
  });

  it('refuses when no preview exists (nothing to accept)', async () => {
    mocks.getPreviewStatus.mockResolvedValue({ exists: false });

    await expect(
      pagePreviewAcceptTool.handler({ classroom: 'org/x', page_id: PAGE_ID }, CTX)
    ).rejects.toMatchObject({ kind: 'invalid_params' });
    expect(mocks.acceptPreview).not.toHaveBeenCalled();
  });

  it('clean merge: success payload + audit', async () => {
    mocks.getPreviewStatus.mockResolvedValue({ exists: true, commits_ahead: 2 });
    mocks.acceptPreview.mockResolvedValue({ merged: true, sha: 'merge-sha' });

    const payload = parse(
      await pagePreviewAcceptTool.handler({ classroom: 'org/x', page_id: PAGE_ID }, CTX)
    );

    expect(payload).toEqual({ success: true, merged: true, new_sha: 'merge-sha' });
    // The service records the merge for the caller; the tool writes no row.
    expect(mocks.acceptPreview.mock.calls[0][1]).toEqual({
      actor: MCP_ACTOR('page_preview_accept'),
    });
    expect(mocks.auditCreate).not.toHaveBeenCalled();
  });

  it('a merge whose row the service could not write is marked audit_incomplete', async () => {
    mocks.getPreviewStatus.mockResolvedValue({ exists: true, commits_ahead: 2 });
    mocks.acceptPreview.mockResolvedValue({
      merged: true,
      sha: 'merge-sha',
      audit: { written: 0, missed: 1 },
    });

    const result = await pagePreviewAcceptTool.handler(
      { classroom: 'org/x', page_id: PAGE_ID },
      CTX
    );
    expect(parse(result)).toEqual({ success: true, merged: true, new_sha: 'merge-sha' });
    expect(CTX.auditIncomplete).toBe(true);
  });

  it('preview_kept (concurrent stacking apply during accept) surfaces in payload + audit', async () => {
    mocks.getPreviewStatus.mockResolvedValue({ exists: true, commits_ahead: 2 });
    mocks.acceptPreview.mockResolvedValue({
      merged: true,
      sha: 'merged-blob-sha',
      preview_kept: true,
      reason: 'Preview branch gained 1 new commit(s) during accept — retained with the newer edits',
    });

    const payload = parse(
      await pagePreviewAcceptTool.handler({ classroom: 'org/x', page_id: PAGE_ID }, CTX)
    );

    expect(payload).toMatchObject({
      success: true,
      merged: true,
      new_sha: 'merged-blob-sha',
      preview_kept: true,
      message: expect.stringContaining('preview branch was retained'),
    });

    expect(mocks.auditCreate).not.toHaveBeenCalled();
  });

  it('conflict: structured per-unit report as a NON-error payload, with guidance, no row', async () => {
    const units = [
      { id: 'h1', index: 0, ours: { id: 'h1' }, theirs: { id: 'h1' }, base: { id: 'h1' } },
    ];
    mocks.getPreviewStatus.mockResolvedValue({ exists: true, commits_ahead: 2 });
    mocks.acceptPreview.mockResolvedValue({
      merged: false,
      conflict: true,
      units,
      auto_merged: 5,
      ours_sha: 'ours-sha',
      theirs_sha: 'theirs-sha',
    });

    const result = await pagePreviewAcceptTool.handler(
      { classroom: 'org/x', page_id: PAGE_ID },
      CTX
    );
    expect(result.isError).toBeUndefined(); // ok() payload, not a tool error
    const payload = parse(result);

    expect(payload).toMatchObject({
      conflict: true,
      units,
      auto_merged: 5,
      ours_sha: 'ours-sha',
      theirs_sha: 'theirs-sha',
    });
    expect(payload.message).toMatch(/page_content_get/);
    expect(payload.message).toMatch(/page_preview_discard/);
    // The report teaches the resolutions path and names the counts.
    expect(payload.message).toMatch(/resolutions/);
    expect(payload.message).toContain('5 change(s) auto-merge cleanly');
    expect(payload.message).toContain('1 conflict(s)');

    // Nothing was merged, so nothing is recorded as changed, and no row is owed.
    expect(mocks.auditCreate).not.toHaveBeenCalled();
    expect(CTX.auditIncomplete).toBeUndefined();
  });

  it('a semantic auto-merge surfaces semantic + auto_merged in payload and audit', async () => {
    mocks.getPreviewStatus.mockResolvedValue({ exists: true, commits_ahead: 2 });
    mocks.acceptPreview.mockResolvedValue({
      merged: true,
      semantic: true,
      auto_merged: 7,
      sha: 'merge-sha',
    });

    const payload = parse(
      await pagePreviewAcceptTool.handler({ classroom: 'org/x', page_id: PAGE_ID }, CTX)
    );

    expect(payload).toEqual({
      success: true,
      merged: true,
      semantic: true,
      auto_merged: 7,
      new_sha: 'merge-sha',
    });
    expect(mocks.auditCreate).not.toHaveBeenCalled();
  });

  it('a 409 during the semantic merge maps to CONTENT_CONFLICT', async () => {
    mocks.getPreviewStatus.mockResolvedValue({ exists: true, commits_ahead: 1 });
    mocks.acceptPreview.mockRejectedValue(
      Object.assign(new Error('File was modified'), { status: 409 })
    );

    await expect(
      pagePreviewAcceptTool.handler({ classroom: 'org/x', page_id: PAGE_ID }, CTX)
    ).rejects.toMatchObject({
      kind: 'invalid_params',
      code: 'CONTENT_CONFLICT',
      message: expect.stringContaining('page_preview_accept'),
    });
    expect(mocks.auditCreate).not.toHaveBeenCalled();
  });
});

// ─── page_preview_accept — resolutions ───────────────────────────────────────

describe('page_preview_accept with resolutions', () => {
  const RESOLUTIONS = [
    { id: 'h1', choose: 'ours' as const },
    { id: '__order__', choose: 'theirs' as const },
  ];

  beforeEach(() => {
    mocks.getPreviewStatus.mockResolvedValue({ exists: true, commits_ahead: 2 });
    mocks.resolvePreviewConflicts.mockResolvedValue({
      merged: true,
      semantic: true,
      auto_merged: 4,
      resolved: RESOLUTIONS,
      sha: 'resolved-sha',
    });
  });

  it('routes to resolvePreviewConflicts and audits the choices', async () => {
    const payload = parse(
      await pagePreviewAcceptTool.handler(
        { classroom: 'org/x', page_id: PAGE_ID, resolutions: RESOLUTIONS },
        CTX
      )
    );

    expect(payload).toEqual({
      success: true,
      merged: true,
      semantic: true,
      resolved: RESOLUTIONS,
      auto_merged: 4,
      new_sha: 'resolved-sha',
    });

    expect(mocks.acceptPreview).not.toHaveBeenCalled();
    expect(mocks.resolvePreviewConflicts).toHaveBeenCalledTimes(1);
    // The service records the resolved merge for the caller.
    expect(mocks.resolvePreviewConflicts.mock.calls[0][1]).toEqual({
      resolutions: RESOLUTIONS,
      actor: MCP_ACTOR('page_preview_accept'),
    });
    expect(mocks.auditCreate).not.toHaveBeenCalled();
  });

  it('maps PreviewResolutionError to invalid_params carrying its code AND ids — no audit', async () => {
    mocks.resolvePreviewConflicts.mockRejectedValue(
      Object.assign(new Error('Every conflict needs a choice — missing: p2'), {
        name: 'PreviewResolutionError',
        code: 'UNRESOLVED_CONFLICTS',
        ids: ['p2'],
      })
    );

    await expect(
      pagePreviewAcceptTool.handler(
        { classroom: 'org/x', page_id: PAGE_ID, resolutions: RESOLUTIONS },
        CTX
      )
    ).rejects.toMatchObject({
      kind: 'invalid_params',
      code: 'UNRESOLVED_CONFLICTS',
      data: { ids: ['p2'] },
      message: expect.stringContaining('p2'),
    });
    expect(mocks.auditCreate).not.toHaveBeenCalled();
  });

  it('passes expected_ours_sha/expected_theirs_sha through to the resolve service (F3)', async () => {
    await pagePreviewAcceptTool.handler(
      {
        classroom: 'org/x',
        page_id: PAGE_ID,
        resolutions: RESOLUTIONS,
        expected_ours_sha: 'report-ours-sha',
        expected_theirs_sha: 'report-theirs-sha',
      },
      CTX
    );

    expect(mocks.resolvePreviewConflicts.mock.calls[0][1]).toEqual({
      resolutions: RESOLUTIONS,
      expectedOursSha: 'report-ours-sha',
      expectedTheirsSha: 'report-theirs-sha',
      actor: MCP_ACTOR('page_preview_accept'),
    });
  });

  it('maps a stale sha pin (CONTENT_CONFLICT PreviewResolutionError) to the CONTENT_CONFLICT code', async () => {
    mocks.resolvePreviewConflicts.mockRejectedValue(
      Object.assign(new Error('The live page changed since the conflict report — re-run accept'), {
        name: 'PreviewResolutionError',
        code: 'CONTENT_CONFLICT',
        ids: [],
      })
    );

    await expect(
      pagePreviewAcceptTool.handler(
        {
          classroom: 'org/x',
          page_id: PAGE_ID,
          resolutions: RESOLUTIONS,
          expected_ours_sha: 'stale',
        },
        CTX
      )
    ).rejects.toMatchObject({ kind: 'invalid_params', code: 'CONTENT_CONFLICT' });
    expect(mocks.auditCreate).not.toHaveBeenCalled();
  });

  it('still requires a pending preview', async () => {
    mocks.getPreviewStatus.mockResolvedValue({ exists: false });

    await expect(
      pagePreviewAcceptTool.handler(
        { classroom: 'org/x', page_id: PAGE_ID, resolutions: RESOLUTIONS },
        CTX
      )
    ).rejects.toMatchObject({ kind: 'invalid_params' });
    expect(mocks.resolvePreviewConflicts).not.toHaveBeenCalled();
  });
});

// ─── page_preview_discard ────────────────────────────────────────────────────

describe('page_preview_discard', () => {
  it('discards the preview and audits the deletion', async () => {
    mocks.discardPreview.mockResolvedValue({ discarded: true, existed: true });

    const payload = parse(
      await pagePreviewDiscardTool.handler({ classroom: 'org/x', page_id: PAGE_ID }, CTX)
    );

    expect(payload).toEqual({ success: true, discarded: true });
    // The service records the deleted branch for the caller.
    expect(mocks.discardPreview.mock.calls[0][1]).toEqual({
      actor: MCP_ACTOR('page_preview_discard'),
    });
    expect(mocks.auditCreate).not.toHaveBeenCalled();
  });

  it('is tolerant of an already-gone preview (still success, with a note, no DELETE row)', async () => {
    mocks.discardPreview.mockResolvedValue({ discarded: true, existed: false });

    const payload = parse(
      await pagePreviewDiscardTool.handler({ classroom: 'org/x', page_id: PAGE_ID }, CTX)
    );

    expect(payload).toMatchObject({
      success: true,
      discarded: true,
      note: expect.stringMatching(/already gone/),
    });
    // Nothing was deleted: the service writes no DELETE row, nor does the tool.
    expect(mocks.auditCreate).not.toHaveBeenCalled();
  });
});

// ─── The service's missed row, as a client sees it ───────────────────────────

describe('a missed service row through the registry', () => {
  const WRITTEN = { written: 1, missed: 0 };
  const MISSED = { written: 0, missed: 1 };
  const NONE = { written: 0, missed: 0 };
  const RESOLUTIONS = [{ id: 'h1', choose: 'ours' as const }];

  const cases = [
    {
      tool: pagePreviewDiscardTool,
      args: { classroom: 'org/x', page_id: PAGE_ID },
      answer: (audit: typeof WRITTEN) =>
        mocks.discardPreview.mockResolvedValue({ discarded: true, existed: true, audit }),
    },
    {
      tool: pagePreviewAcceptTool,
      args: { classroom: 'org/x', page_id: PAGE_ID, resolutions: RESOLUTIONS },
      answer: (audit: typeof WRITTEN) => {
        mocks.getPreviewStatus.mockResolvedValue({ exists: true, commits_ahead: 1 });
        mocks.resolvePreviewConflicts.mockResolvedValue({
          merged: true,
          semantic: true,
          auto_merged: 1,
          resolved: RESOLUTIONS,
          sha: 'resolved-sha',
          audit,
        });
      },
    },
    {
      tool: pageAssetUploadTool,
      args: {
        classroom: 'org/x',
        page_id: PAGE_ID,
        filename: 'hero.png',
        content_base64: PNG_BASE64,
      },
      answer: (audit: typeof WRITTEN) =>
        mocks.uploadPageAsset.mockResolvedValue({
          url: 'pages/syllabus/assets/1700000000000-hero.png',
          path: 'pages/syllabus/assets/1700000000000-hero.png',
          sha: 'blob-sha',
          displayUrl: SIGNED_COVER_URL,
          audit,
        }),
    },
  ];

  it.each(cases.map(c => [c.tool.name, c] as const))(
    '%s: the same answer, with audit_incomplete only when the row was missed',
    async (_name, { tool, args, answer }) => {
      answer(WRITTEN);
      const written = await callThroughRegistry(tool, args, 'teacher-1');
      expect(written.isError).toBeFalsy();
      expect(resultJson(written)).not.toHaveProperty('audit_incomplete');

      answer(MISSED);
      const missed = await callThroughRegistry(tool, args, 'teacher-1');
      expect(missed.isError).toBeFalsy();
      expect(resultJson(missed)).toEqual({ ...resultJson(written), audit_incomplete: true });

      // A call that owed no row (a branch already gone) gets no field.
      answer(NONE);
      expect(resultJson(await callThroughRegistry(tool, args, 'teacher-1'))).toEqual(
        resultJson(written)
      );
    }
  );
});

// ─── Cover image on the read side ────────────────────────────────────────────

describe('cover_image on reads', () => {
  it('outline reports the stored ref AND a resolved display_url', async () => {
    mocks.loadPageContent.mockResolvedValue({ ...jsonContent(), coverImage: STORED_COVER });

    const payload = parse(
      await pageContentOutlineTool.handler({ classroom: 'org/x', page_id: PAGE_ID }, CTX)
    );

    // has_cover_image stays for compatibility; cover_image is the useful one.
    expect(payload.has_cover_image).toBe(true);
    expect(payload.cover_image).toEqual({
      url: STORED_COVER.url,
      display_url: SIGNED_COVER_URL,
      position: 30,
    });
    expect(mocks.resolvePageAssetUrl).toHaveBeenCalledWith(PAGE, STORED_COVER.url);
  });

  it('display_url is null when nothing can be signed — never the bare path', async () => {
    mocks.loadPageContent.mockResolvedValue({ ...jsonContent(), coverImage: STORED_COVER });
    mocks.resolvePageAssetUrl.mockResolvedValue(null);

    const payload = parse(
      await pageContentOutlineTool.handler({ classroom: 'org/x', page_id: PAGE_ID }, CTX)
    );

    expect(payload.cover_image).toEqual({
      url: STORED_COVER.url,
      display_url: null,
      position: 30,
    });
  });

  it('defaults a stored cover with no position to 50', async () => {
    mocks.loadPageContent.mockResolvedValue({
      ...jsonContent(),
      coverImage: { url: STORED_COVER.url },
    });

    const payload = parse(
      await pageContentOutlineTool.handler({ classroom: 'org/x', page_id: PAGE_ID }, CTX)
    );

    expect(payload.cover_image.position).toBe(50);
  });

  it('outline and get both report null when there is no cover', async () => {
    const outline = parse(
      await pageContentOutlineTool.handler({ classroom: 'org/x', page_id: PAGE_ID }, CTX)
    );
    const got = parse(
      await pageContentGetTool.handler({ classroom: 'org/x', page_id: PAGE_ID }, CTX)
    );

    expect(outline.cover_image).toBeNull();
    expect(got.cover_image).toBeNull();
    expect(mocks.resolvePageAssetUrl).not.toHaveBeenCalled();
  });

  it('get carries cover_image on the block_ids path too', async () => {
    mocks.loadPageContent.mockResolvedValue({ ...jsonContent(), coverImage: STORED_COVER });

    const payload = parse(
      await pageContentGetTool.handler(
        { classroom: 'org/x', page_id: PAGE_ID, block_ids: ['h1'] },
        CTX
      )
    );

    expect(payload.blocks).toHaveLength(1);
    expect(payload.cover_image).toMatchObject({ url: STORED_COVER.url, position: 30 });
  });

  it('a legacy HTML page reports cover_image null (nowhere to store one)', async () => {
    mocks.loadPageContent.mockResolvedValue({
      format: 'html',
      blocks: '<h1>Legacy</h1>',
      coverImage: null,
      sha: 'html-sha',
    });

    const payload = parse(
      await pageContentOutlineTool.handler({ classroom: 'org/x', page_id: PAGE_ID }, CTX)
    );
    expect(payload.cover_image).toBeNull();
  });
});

// ─── page_asset_upload ───────────────────────────────────────────────────────

describe('page_asset_upload', () => {
  const upload = (args: Record<string, unknown> = {}) =>
    pageAssetUploadTool.handler(
      {
        classroom: 'org/x',
        page_id: PAGE_ID,
        filename: 'hero.png',
        content_base64: PNG_BASE64,
        ...args,
      } as never,
      CTX
    );

  it('commits the decoded bytes and returns the STORED ref plus a display url', async () => {
    const payload = parse(await upload());

    const [page, buffer, filename] = mocks.uploadPageAsset.mock.calls[0];
    expect(page).toBe(PAGE);
    expect(Buffer.isBuffer(buffer)).toBe(true);
    expect(buffer).toEqual(Buffer.from(PNG_BASE64, 'base64'));
    expect(filename).toBe('hero.png');

    expect(payload).toEqual({
      success: true,
      path: 'pages/syllabus/assets/1700000000000-hero.png',
      url: 'pages/syllabus/assets/1700000000000-hero.png',
      display_url: SIGNED_COVER_URL,
      sha: 'blob-sha',
      size: buffer.length,
    });
  });

  it('points a file the storage router sends to media at file_upload_start', async () => {
    const { MediaRoutingError } =
      await import('../../../../../packages/services/src/media/MediaRoutingError.ts');
    // Media is only ever on for a classroom the delivery layer serves, which is
    // one whose repository takes any file type.
    mocks.uploadFileTypes.mockReturnValueOnce('any');
    mocks.uploadPageAsset.mockRejectedValueOnce(
      new MediaRoutingError('USE_MEDIA', 'Videos in this class are stored in media storage.')
    );

    const thrown = await upload({ filename: 'intro.mp4' }).catch(error => error);
    expect(thrown).toMatchObject({ kind: 'invalid_params', code: 'USE_MEDIA' });
    expect(thrown.message).toContain('file_upload_start');
    expect(mocks.auditCreate).not.toHaveBeenCalled();
  });

  it('hands the service the caller, which records the upload against the page', async () => {
    await upload();

    expect(mocks.uploadPageAsset.mock.calls[0][3]).toEqual({
      actor: MCP_ACTOR('page_asset_upload'),
    });
    expect(mocks.auditCreate).not.toHaveBeenCalled();
  });

  it('accepts a whole data: URL, not just the payload', async () => {
    await upload({ content_base64: `data:image/png;base64,${PNG_BASE64}` });

    expect(mocks.uploadPageAsset.mock.calls[0][1]).toEqual(Buffer.from(PNG_BASE64, 'base64'));
  });

  it('accepts 76-column wrapped base64 — encoders emit it and it is not payload', async () => {
    const wrapped = (PNG_BASE64.match(/.{1,76}/g) ?? []).join('\n');

    await upload({ content_base64: wrapped });

    expect(mocks.uploadPageAsset.mock.calls[0][1]).toEqual(Buffer.from(PNG_BASE64, 'base64'));
  });

  it('derives its cap from the 8 MiB request body, below the 35 MB repository cap', () => {
    // A cap above what the body can carry would never fire: Fastify would
    // answer a bare 413 first. So the cap is what fits, not the repository's.
    expect(MAX_CONTENT_BASE64_CHARS).toBeLessThan(8 * 1024 * 1024);
    expect(PAGE_ASSET_MAX_BYTES).toBeLessThan(35 * 1024 * 1024);
    expect(PAGE_ASSET_MAX_BYTES).toBeGreaterThan(5 * 1024 * 1024);
    expect(pageAssetUploadTool.description).toContain('5.7 MB');
  });

  it('a file at the cap, CRLF-wrapped with a data: prefix, fits both the schema and the body', () => {
    const atCap = Buffer.alloc(PAGE_ASSET_MAX_BYTES).toString('base64');
    const wrapped = `data:image/png;base64,${(atCap.match(/.{1,76}/g) ?? []).join('\r\n')}`;

    expect(pageAssetUploadTool.inputSchema.content_base64.safeParse(wrapped).success).toBe(true);
    // The whole JSON-RPC request, escaped as it would travel, under Fastify's limit.
    const body = JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: 'page_asset_upload',
        arguments: {
          classroom: 'org/x',
          page_id: PAGE_ID,
          filename: 'hero.png',
          content_base64: wrapped,
        },
      },
    });
    expect(Buffer.byteLength(body)).toBeLessThan(8 * 1024 * 1024);
  });

  it('refuses a disallowed extension BEFORE touching the repo', async () => {
    await expect(upload({ filename: 'notes.txt' })).rejects.toMatchObject({
      kind: 'invalid_params',
      message: expect.stringContaining('Invalid file type'),
    });
    expect(mocks.uploadPageAsset).not.toHaveBeenCalled();
    expect(mocks.auditCreate).not.toHaveBeenCalled();
  });

  it('tells an agent that sent a path to send just the file name', async () => {
    for (const filename of ['assets/hero.png', 'C:\\Users\\me\\hero.png']) {
      await expect(upload({ filename })).rejects.toMatchObject({
        kind: 'invalid_params',
        message: 'File names cannot contain "/" or "\\". Send just the file name, without folders.',
      });
    }
    expect(mocks.uploadPageAsset).not.toHaveBeenCalled();
  });

  it('adds no folder hint to other refusals', async () => {
    await expect(upload({ filename: 'notes.txt' })).rejects.toMatchObject({
      message: expect.not.stringContaining('without folders'),
    });
  });

  it('accepts any extension where the classroom policy says so', async () => {
    mocks.uploadFileTypes.mockReturnValue('any');

    await upload({ filename: 'notes.ipynb' });

    expect(mocks.uploadFileTypes).toHaveBeenCalledWith(PAGE.classroom);
    expect(mocks.uploadPageAsset.mock.calls[0][2]).toBe('notes.ipynb');
  });

  it('refuses a file over the cap, in bytes not characters', async () => {
    const oversize = Buffer.alloc(PAGE_ASSET_MAX_BYTES + 3).toString('base64');

    await expect(upload({ content_base64: oversize })).rejects.toMatchObject({
      kind: 'invalid_params',
      message: expect.stringContaining('page_asset_upload takes up to 5.7 MB'),
    });
    expect(mocks.uploadPageAsset).not.toHaveBeenCalled();

    // The schema's character cap is the outer sanity ceiling — it is what stops
    // an absurd payload before the bytes are ever decoded (handlers are called
    // directly here, so it does not run).
    const absurd = Buffer.alloc(6 * 1024 * 1024).toString('base64');
    expect(pageAssetUploadTool.inputSchema.content_base64.safeParse(absurd).success).toBe(false);
    expect(pageAssetUploadTool.inputSchema.content_base64.safeParse(PNG_BASE64).success).toBe(true);
  });

  it('refuses garbage base64 rather than committing whatever decodes', async () => {
    const error = await upload({ content_base64: 'not base64 at all!!' }).catch((e: unknown) => e);

    expect(error).toMatchObject({ kind: 'invalid_params' });
    expect((error as Error).message).toContain('not valid base64');
    // The padding rule is the one an agent gets wrong silently, so say it.
    expect((error as Error).message).toContain('multiple of 4');
    expect(mocks.uploadPageAsset).not.toHaveBeenCalled();
  });

  it('refuses unpadded base64 rather than decoding a truncated file', async () => {
    await expect(upload({ content_base64: PNG_BASE64.replace(/=+$/, '') })).rejects.toMatchObject({
      kind: 'invalid_params',
      message: expect.stringContaining('multiple of 4'),
    });
    expect(mocks.uploadPageAsset).not.toHaveBeenCalled();
  });

  it('refuses base64 that decodes to nothing', async () => {
    await expect(upload({ content_base64: '' })).rejects.toMatchObject({
      kind: 'invalid_params',
      message: expect.stringContaining('zero bytes'),
    });
    expect(mocks.uploadPageAsset).not.toHaveBeenCalled();
  });
});

// ─── page_cover_set ──────────────────────────────────────────────────────────

describe('page_cover_set', () => {
  const setCover = (args: Record<string, unknown>) =>
    pageCoverSetTool.handler({ classroom: 'org/x', page_id: PAGE_ID, ...args } as never, CTX);

  const savedCover = () => mocks.savePageContent.mock.calls[0][2].coverImage;

  it('sets a cover, CAS-locked on the content sha, and stamps the page row', async () => {
    const existingBlocks = DOC();
    mocks.loadPageContent.mockResolvedValue(jsonContent(existingBlocks));

    const payload = parse(await setCover({ url: STORED_COVER.url, position: 20 }));

    const [page, blocks, options] = mocks.savePageContent.mock.calls[0];
    expect(page).toBe(PAGE);
    // Cover-only write: the blocks go back exactly as they were read — the same
    // array object, not a re-derived copy with fresh ids.
    expect(blocks).toBe(existingBlocks);
    expect(options).toMatchObject({
      coverImage: { url: STORED_COVER.url, position: 20 },
      expectedSha: 'sha-1',
    });
    // Never a preview branch — a cover change is live, like the web editor's.
    expect(options.branch).toBeUndefined();
    expect(mocks.loadPageContent.mock.calls[0][1]).toMatchObject({ skipCache: true });

    expect(mocks.pageQuickUpdate).toHaveBeenCalledWith(PAGE_ID, { updated_at: expect.any(Date) });
    expect(payload).toMatchObject({
      success: true,
      new_sha: 'new-sha',
      cover_image: { url: STORED_COVER.url, display_url: SIGNED_COVER_URL, position: 20 },
    });
  });

  it('defaults a brand-new cover to position 50', async () => {
    await setCover({ url: STORED_COVER.url });
    expect(savedCover()).toEqual({ url: STORED_COVER.url, position: 50 });
  });

  it('keeps the current position when only the image changes', async () => {
    mocks.loadPageContent.mockResolvedValue({ ...jsonContent(), coverImage: STORED_COVER });

    await setCover({ url: 'pages/syllabus/assets/other.jpg' });

    expect(savedCover()).toEqual({ url: 'pages/syllabus/assets/other.jpg', position: 30 });
  });

  it('repositions without a url, keeping the current image', async () => {
    mocks.loadPageContent.mockResolvedValue({ ...jsonContent(), coverImage: STORED_COVER });

    await setCover({ position: 80 });

    expect(savedCover()).toEqual({ url: STORED_COVER.url, position: 80 });
  });

  it('removes the cover on url: null', async () => {
    mocks.loadPageContent.mockResolvedValue({ ...jsonContent(), coverImage: STORED_COVER });

    const payload = parse(await setCover({ url: null }));

    expect(savedCover()).toBeNull();
    expect(payload.cover_image).toBeNull();
    expect(mocks.auditCreate.mock.calls[0][0].data).toMatchObject({
      removed: true,
      prior_url: STORED_COVER.url,
    });
  });

  it('removing an absent cover is an idempotent no-op — no commit at all', async () => {
    const payload = parse(await setCover({ url: null }));

    expect(payload).toMatchObject({ success: true, cover_image: null, unchanged: true });
    expect(mocks.savePageContent).not.toHaveBeenCalled();
    expect(mocks.pageQuickUpdate).not.toHaveBeenCalled();
    expect(mocks.auditCreate).not.toHaveBeenCalled();
  });

  it('refuses a call that expresses no change', async () => {
    await expect(setCover({})).rejects.toMatchObject({ kind: 'invalid_params' });
    expect(mocks.loadPageContent).not.toHaveBeenCalled();
    expect(mocks.savePageContent).not.toHaveBeenCalled();
  });

  it('refuses to reposition a cover that does not exist', async () => {
    await expect(setCover({ position: 80 })).rejects.toMatchObject({
      kind: 'invalid_params',
      message: expect.stringContaining('no cover image to reposition'),
    });
    expect(mocks.savePageContent).not.toHaveBeenCalled();
  });

  it('refuses a non-image ref even though uploads allow .pdf', async () => {
    await expect(setCover({ url: 'pages/syllabus/assets/handout.pdf' })).rejects.toMatchObject({
      kind: 'invalid_params',
      message: expect.stringContaining('must be an image'),
    });
    expect(mocks.loadPageContent).not.toHaveBeenCalled();
    expect(mocks.savePageContent).not.toHaveBeenCalled();
  });

  it('names the in-band fix in the legacy refusal, and that the web editor does not convert it', async () => {
    mocks.loadPageContent.mockResolvedValue({
      format: 'html',
      blocks: '<h1>Legacy</h1>',
      coverImage: null,
      sha: 'html-sha',
    });

    const error = await setCover({ url: STORED_COVER.url }).catch((e: unknown) => e);

    expect((error as Error).message).toContain('page_content_apply replace_all');
    // The web editor's cover save refuses a legacy page too: nothing converts it there.
    expect((error as Error).message).toContain('Opening it in the web editor does not convert it');
    expect((error as Error).message).toContain('the Classmoji team converts such pages');
    expect((error as Error).message).not.toContain('set the cover in the web editor');
    expect((error as Error).message).not.toContain('open it once');
  });

  it('refuses a legacy HTML page instead of dropping its content', async () => {
    mocks.loadPageContent.mockResolvedValue({
      format: 'html',
      blocks: '<h1>Legacy</h1>',
      coverImage: null,
      sha: 'html-sha',
    });

    await expect(setCover({ url: STORED_COVER.url })).rejects.toMatchObject({
      kind: 'invalid_params',
      message: expect.stringContaining('legacy HTML'),
    });
    expect(mocks.savePageContent).not.toHaveBeenCalled();
  });

  it('refuses a page with no readable content.json rather than writing blank blocks', async () => {
    // THE regression this guards: loadPageContent returns format 'none' for any
    // unreadable read, a GitHub 5xx included — not only for a genuinely empty
    // page. Writing blocks here would replace a live document with one empty
    // paragraph, and with no sha to lock on there would be no CAS to stop it.
    mocks.loadPageContent.mockResolvedValue({
      format: 'none',
      blocks: null,
      coverImage: null,
      sha: null,
    });

    await expect(setCover({ url: STORED_COVER.url })).rejects.toMatchObject({
      kind: 'invalid_params',
      message: expect.stringContaining('page_content_apply replace_all'),
    });
    expect(mocks.savePageContent).not.toHaveBeenCalled();
    expect(mocks.pageQuickUpdate).not.toHaveBeenCalled();
  });

  it('refuses a json read that came back without a sha (nothing to lock on)', async () => {
    mocks.loadPageContent.mockResolvedValue({ ...jsonContent(), sha: null });

    await expect(setCover({ url: STORED_COVER.url })).rejects.toMatchObject({
      kind: 'invalid_params',
    });
    expect(mocks.savePageContent).not.toHaveBeenCalled();
  });

  it('every write is CAS-locked — no call ever omits expectedSha', async () => {
    mocks.loadPageContent.mockResolvedValue({ ...jsonContent(), coverImage: STORED_COVER });

    await setCover({ url: 'pages/syllabus/assets/other.jpg' });
    await setCover({ position: 12 });
    await setCover({ url: null });

    expect(mocks.savePageContent).toHaveBeenCalledTimes(3);
    for (const [, , options] of mocks.savePageContent.mock.calls) {
      expect(options.expectedSha).toBe('sha-1');
    }
  });

  it('canonicalises the ref and echoes what was STORED, not what was passed', async () => {
    // An agent hands back the signed display_url it was shown. Storing that
    // would freeze one viewer's tier and expiry into content.json.
    const signed = 'https://content.classmoji.io/c/class-1/blob-sha.png?sig=abc';
    mocks.canonicalizePageCoverRef.mockResolvedValue(STORED_COVER.url);

    const payload = parse(await setCover({ url: signed }));

    expect(mocks.canonicalizePageCoverRef).toHaveBeenCalledWith(PAGE, signed);
    expect(savedCover()).toEqual({ url: STORED_COVER.url, position: 50 });
    expect(payload.cover_image.url).toBe(STORED_COVER.url);
  });

  it('accepts a media:// image ref, which has no extension, and lets the service decide', async () => {
    const ref = 'media://77777777-8888-4999-8aaa-bbbbbbbbbbbb';
    mocks.canonicalizePageCoverRef.mockResolvedValue(ref);

    const payload = parse(await setCover({ url: ref }));

    expect(mocks.canonicalizePageCoverRef).toHaveBeenCalledWith(PAGE, ref);
    expect(savedCover()).toEqual({ url: ref, position: 50 });
    expect(payload.success).toBe(true);
  });

  it('still refuses a signed media URL whose variant is not an image', async () => {
    await expect(
      setCover({
        url: 'https://content.classmoji.io/c/class-1/media/77777777-8888-4999-8aaa-bbbbbbbbbbbb/orig.mp4?sig=x',
      })
    ).rejects.toMatchObject({ kind: 'invalid_params' });
    expect(mocks.canonicalizePageCoverRef).not.toHaveBeenCalled();
  });

  it('refuses a ref the service will not claim for this classroom', async () => {
    // An external host in a cover beacons every class-site visitor, so a
    // prompt-injected agent must not be able to point one there.
    mocks.canonicalizePageCoverRef.mockResolvedValue(null);

    await expect(setCover({ url: 'https://evil.example.com/tracker.png' })).rejects.toMatchObject({
      kind: 'invalid_params',
      message: expect.stringContaining('page_asset_upload'),
    });
    expect(mocks.savePageContent).not.toHaveBeenCalled();
    expect(mocks.pageQuickUpdate).not.toHaveBeenCalled();
    expect(mocks.auditCreate).not.toHaveBeenCalled();
  });

  it('setting the cover it already has is a no-op — no commit, no stamp', async () => {
    mocks.loadPageContent.mockResolvedValue({ ...jsonContent(), coverImage: STORED_COVER });

    const payload = parse(
      await setCover({ url: STORED_COVER.url, position: STORED_COVER.position })
    );

    expect(payload).toMatchObject({ success: true, unchanged: true });
    expect(payload.cover_image).toMatchObject({ url: STORED_COVER.url, position: 30 });
    expect(mocks.savePageContent).not.toHaveBeenCalled();
    expect(mocks.pageQuickUpdate).not.toHaveBeenCalled();
    expect(mocks.auditCreate).not.toHaveBeenCalled();
  });

  it('the no-op compares the CANONICAL ref, so a signed url for the same file is one', async () => {
    mocks.loadPageContent.mockResolvedValue({ ...jsonContent(), coverImage: STORED_COVER });
    mocks.canonicalizePageCoverRef.mockResolvedValue(STORED_COVER.url);

    const payload = parse(
      await setCover({ url: 'https://content.classmoji.io/c/class-1/blob-sha.png?sig=abc' })
    );

    expect(payload.unchanged).toBe(true);
    expect(mocks.savePageContent).not.toHaveBeenCalled();
  });

  it('audits before stamping, so a stamp failure cannot lose the audit row', async () => {
    const order: string[] = [];
    mocks.auditCreate.mockImplementation(async () => void order.push('audit'));
    mocks.pageQuickUpdate.mockImplementation(async () => void order.push('stamp'));

    await setCover({ url: STORED_COVER.url });

    expect(order).toEqual(['audit', 'stamp']);
  });

  it('maps a 409 to CONTENT_CONFLICT and leaves the page row alone', async () => {
    mocks.savePageContent.mockRejectedValue(Object.assign(new Error('conflict'), { status: 409 }));

    const error = await setCover({ url: STORED_COVER.url }).catch((e: unknown) => e);

    expect(error).toMatchObject({ kind: 'invalid_params', code: 'CONTENT_CONFLICT' });
    // This tool takes no sha, so page_content_apply's "re-read for a fresh one"
    // would send the agent after an argument that does not exist.
    expect((error as Error).message).toContain('call page_cover_set again');
    expect((error as Error).message).not.toContain('page_content_get');
    expect(mocks.pageQuickUpdate).not.toHaveBeenCalled();
    expect(mocks.auditCreate).not.toHaveBeenCalled();
  });
});

// ─── Code exercises ──────────────────────────────────────────────────────────

describe('code exercises on a page', () => {
  const SHORT = {
    starter: 'python',
    title: 'Ten squares',
    files: [{ path: 'squares.py', content: 'print([n * n for n in range(1, 11)])' }],
  };
  const block = (exercise: unknown, id = 'ex1') => ({
    id,
    type: 'codeExercise',
    props: { exercise },
  });
  const insert = (...blocks: unknown[]) => ({ op: 'insert', position: { at: 'end' }, blocks });
  const args = (...ops: unknown[]) => ({
    classroom: 'org/x',
    page_id: PAGE_ID,
    expected_sha: 'sha-1',
    ops,
  });
  const apply = async (...ops: unknown[]) =>
    parse(await pageContentApplyTool.handler(args(...ops) as never, CTX));
  const refused = (...ops: unknown[]) =>
    pageContentApplyTool.handler(args(...ops) as never, CTX).then(
      () => expect.fail('the write was not refused'),
      error => error as { code: string; message: string }
    );
  const saved = (id = 'ex1') =>
    JSON.parse(
      (
        (mocks.savePageContent.mock.calls.at(-1)?.[1] ?? []) as Array<{
          id: string;
          props: { exercise: string };
        }>
      ).find(b => b.id === id)?.props.exercise ?? ''
    );

  it('stay code exercises when a change leaves the type out', async () => {
    await apply(insert({ id: 'ex1', props: { exercise: SHORT } }));
    const held = JSON.stringify(saved());
    const update = async (change: object) => {
      mocks.loadPageContent.mockResolvedValue(jsonContent([block(held)]));
      return { op: 'update', id: 'ex1', block: change };
    };
    await apply(await update({ props: { exercise: { title: 'Renamed' } } }));
    expect(saved()).toMatchObject({ title: 'Renamed', revision: 2 });
    const error = await refused(await update({ props: { title: 'Renamed' } }));
    expect(error.message).toContain("{ type: 'codeExercise', props: { exercise } }");
    // With a type it is replaced, as any block is.
    await apply(await update({ type: 'paragraph', content: 'Gone' }));
    expect(mocks.savePageContent.mock.calls.at(-1)?.[1]).toMatchObject([{ type: 'paragraph' }]);
  });

  it('that are not on the page are an unknown block, not a bad exercise', async () => {
    const update = (id: string) => ({ op: 'update', id, block: block({ title: 'New' }, id) });
    expect((await refused(update('gone'))).message).toMatch(/^Unknown block id 'gone' in update/);
    expect((await refused(insert(block(SHORT)), update('gone'))).message).toMatch(/^Unknown block/);
    // One an earlier op brings is there.
    await apply(insert(block(SHORT)), update('ex1'));
    expect(saved()).toMatchObject({ title: 'New' });
    // On a block that is there, the exercise is what is wrong.
    expect(await refused(update('h1'))).toMatchObject({ code: 'INVALID_EXERCISE' });
  });

  it('are built from a starter and files, with the rest filled in', async () => {
    const payload = await apply(insert(block(SHORT)));
    expect(payload).not.toHaveProperty('warnings');
    expect(saved()).toMatchObject({
      format: 'mojishell.exercise',
      title: 'Ten squares',
      language: 'python',
      entry: 'squares.py',
      revision: 1,
      files: [{ ...SHORT.files[0], role: 'starter' }],
    });
    expect(mocks.auditCreate.mock.calls[0][0].data).toMatchObject({ tool: 'page_content_apply' });
  });

  it('are changed in part, keeping their id, and go back unchanged as read', async () => {
    await apply(insert(block(SHORT)));
    const before = saved();
    mocks.loadPageContent.mockResolvedValue(jsonContent([block(JSON.stringify(before))]));

    await apply({ op: 'update', id: 'ex1', block: block({ title: 'Squares' }) });
    expect(saved()).toEqual({ ...before, title: 'Squares', revision: 2 });

    await apply({ op: 'replace_all', blocks: [block(JSON.stringify(before))] });
    expect(saved()).toEqual(before);
  });

  it('nested in other blocks are built too', async () => {
    await apply(insert({ id: 'p9', type: 'paragraph', children: [block(SHORT)] }));
    const [parent] = (mocks.savePageContent.mock.calls[0][1] as unknown[]).slice(-1) as Array<{
      children: Array<{ props: { exercise: string } }>;
    }>;
    expect(JSON.parse(parent.children[0].props.exercise).title).toBe('Ten squares');
  });

  it.each<[string, unknown, RegExp]>([
    ['an entry that is no file', { ...SHORT, entry: 'nope.py' }, /No file is named “nope.py”/],
    [
      'a path out of the exercise',
      { ...SHORT, files: [{ path: '../../etc/passwd', content: '' }] },
      /etc\/passwd/,
    ],
    ['files as an object', { ...SHORT, files: { 'a.py': '' } }, /not an object keyed by file name/],
    ['no files', { ...SHORT, files: [] }, /at least one file/],
    ['an unknown starter', { ...SHORT, starter: 'cobol' }, /The starters are web, /],
    ['text that is not JSON', '{not json', /not a JSON object/],
    ['no exercise', undefined, /has no exercise: the block is \{ type: 'codeExercise'/],
    ['an empty one', '', /has no exercise/],
  ])('with %s are refused, writing nothing', async (_name, exercise, message) => {
    const error = await refused(insert(block(exercise)));
    expect(error).toMatchObject({ kind: 'invalid_params', code: 'INVALID_EXERCISE' });
    expect(error.message).toMatch(message);
    expect(error.message).toContain("block 'ex1'");
    expect(mocks.savePageContent).not.toHaveBeenCalled();
    expect(mocks.ensurePreviewBranch).not.toHaveBeenCalled();
    expect(mocks.auditCreate).not.toHaveBeenCalled();
  });

  it('given by other props are refused with the shape to use', async () => {
    const props = { title: 'T', language: 'python', code: 'print(1)' };
    const error = await refused(insert({ type: 'codeExercise', props }));
    expect(error.message).toContain('it has no “title”, “language”, “code”');
    expect(error.message).toContain("{ type: 'codeExercise', props: { exercise } }");
    expect(error.message).toContain('at ops[0].blocks[0]');
  });

  it('that are broken and already stored do not block other edits, and reads name them', async () => {
    const broken = JSON.stringify({ format: 'mojishell.exercise', files: [] });
    mocks.loadPageContent.mockResolvedValue(
      jsonContent([...DOC(), block(broken), block('', 'none')])
    );
    await apply({ op: 'delete', id: 'h1' });
    expect(saved()).toEqual(JSON.parse(broken));

    const read = { classroom: 'org/x', page_id: PAGE_ID };
    const outline = parse(await pageContentOutlineTool.handler(read, CTX));
    expect(outline.exercise_problems).toEqual([
      expect.objectContaining({
        block_id: 'ex1',
        shown: 'This exercise cannot be shown. Something in how it was written is not valid.',
      }),
      expect.objectContaining({ block_id: 'none' }),
    ]);
    const one = parse(await pageContentGetTool.handler({ ...read, block_ids: ['ex1'] }, CTX));
    expect(one.exercise_problems).toHaveLength(1);
    const other = parse(await pageContentGetTool.handler({ ...read, block_ids: ['h1'] }, CTX));
    expect(other).not.toHaveProperty('exercise_problems');
  });

  it('say so when readers can find a hidden file, or cannot run them', async () => {
    const files = [...SHORT.files, { path: 'answer.py', content: '42', role: 'hidden' }];
    mocks.pageFindById.mockResolvedValue({
      ...PAGE,
      classroom: { ...PAGE.classroom, code_exercises_enabled: false },
    });
    const { warnings } = await apply(insert(block({ ...SHORT, files })));
    expect(warnings).toEqual([
      expect.stringContaining('answer.py is not shown in the editor'),
      expect.stringContaining('off for this class'),
    ]);
  });

  it('cannot be written by a student, or into another class’s page', async () => {
    mocks.findByClassroomAndUser.mockResolvedValue({ id: 'm-2', role: 'STUDENT' });
    const op = args(insert(block(SHORT)));
    const student = await callThroughRegistry(pageContentApplyTool, op, 'student-1');
    expect(student.isError).toBe(true);

    mocks.findByClassroomAndUser.mockResolvedValue({ id: 'm-1', role: 'TEACHER' });
    mocks.pageFindById.mockResolvedValue({ ...PAGE, classroom_id: 'class-2' });
    const foreign = await callThroughRegistry(pageContentApplyTool, op, 'teacher-1');
    expect(foreign.isError).toBe(true);
    expect(mocks.savePageContent).not.toHaveBeenCalled();
  });

  it('are explained where the client looks, with every starter', () => {
    const text = pageContentApplyTool.inputSchema.ops.description ?? '';
    for (const starter of CODE_EXERCISE_STARTERS) expect(text).toContain(starter);
    expect(Buffer.byteLength(pageContentApplyTool.description, 'utf8')).toBeLessThan(1500);
  });
});

// ─── Tool declarations ───────────────────────────────────────────────────────

describe('page asset/cover tool declarations', () => {
  const NEW_TOOLS = [pageAssetUploadTool, pageCoverSetTool];

  it('declares the write scope and the OWNER/TEACHER tier', () => {
    for (const tool of NEW_TOOLS) {
      expect(tool.scope).toBe('write');
      expect(tool.roles).toEqual(['OWNER', 'TEACHER']);
      expect(tool.inputSchema).toHaveProperty('classroom');
    }
  });

  it('annotates both as non-destructive but open-world (they commit to GitHub)', () => {
    for (const tool of NEW_TOOLS) {
      expect(tool.annotations).toMatchObject({ destructive: false, openWorld: true });
    }
    expect(pageCoverSetTool.annotations?.idempotent).toBe(true);
  });

  /** Same 1,500-byte ceiling forms.test.ts guards — the connector DROPS a tool over it. */
  it('keeps both descriptions well under the 2 KB a client will cut', () => {
    for (const tool of NEW_TOOLS) {
      expect(new TextEncoder().encode(tool.description).length).toBeLessThan(1500);
    }
  });
});
