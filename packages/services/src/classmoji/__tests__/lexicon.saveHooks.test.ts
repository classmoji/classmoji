/**
 * Where a page's lexicon term uses are recorded: beside the content-index
 * hook, on every path that commits a page's content.json to the default
 * branch, from the bytes that path has in hand.
 *
 *   - a page save (and so the live-editing checkpoint, which calls
 *     `recordPageFile` with the content it pushed);
 *   - a page create;
 *   - accepting a preview (which never goes through `savePageContent`);
 *
 * and never for a preview-branch save, a call without the bytes, or a file
 * that is not the page's content.json. A page save refuses a document carrying
 * a term mark (pageContent.termRefusal.test.ts), so its hook is shown on a
 * plain document; the other paths take the marked one. The recorder itself (scoping, never
 * throwing) is lexicon.service.test.ts and lexicon.integration.test.ts; the
 * class-to-class import's hook is lexicon.importHook.test.ts.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const CLASSROOM_ID = '3f2504e0-4f89-41d3-9a0c-0305e82c3301';
const TERM = '11111111-1111-4111-8111-111111111111';

const pageCreateMock = vi.fn();
const classroomFindUniqueMock = vi.fn();

vi.mock('../planLimits.ts', () => ({
  assertCanCreateContent: vi.fn(async () => {}),
  contentAllowance: vi.fn(async () => ({ limit: null, used: 0, remaining: null })),
  contentLimitMessage: () => '',
}));

vi.mock('@classmoji/database', async () => ({
  ...(await vi.importActual<typeof import('@classmoji/database/gitIdentity')>(
    '@classmoji/database/gitIdentity'
  )),
  default: () => ({
    classroom: { findUnique: (...args: unknown[]) => classroomFindUniqueMock(...args) },
    page: {
      create: (...args: unknown[]) => pageCreateMock(...args),
      findFirst: vi.fn(async () => null),
      findUnique: vi.fn(),
      updateMany: vi.fn(async () => ({ count: 1 })),
    },
  }),
}));

const getContentMock = vi.fn();
const putMock = vi.fn();
const uploadBatchMock = vi.fn();
const mergeBranchMock = vi.fn();
const compareBranchesMock = vi.fn();
vi.mock('../../content/ContentService.ts', () => ({
  ContentService: {
    getContent: (...args: unknown[]) => getContentMock(...args),
    put: (...args: unknown[]) => putMock(...args),
    getMeta: vi.fn(async () => null),
    uploadBatch: (...args: unknown[]) => uploadBatchMock(...args),
    deleteFolder: vi.fn(),
    deleteBranch: vi.fn(async () => {
      throw Object.assign(new Error('Reference does not exist'), { status: 422 });
    }),
    mergeBranch: (...args: unknown[]) => mergeBranchMock(...args),
    compareBranches: (...args: unknown[]) => compareBranchesMock(...args),
  },
}));

vi.mock('../contentAssets.service.ts', () => ({
  ensureContentAssets: async () => null,
  recordContentAsset: async () => true,
  recordContentAssets: async () => true,
  removeContentAssetFolder: vi.fn(),
  lookupContentAsset: async () => null,
  lookupContentAssets: async () => new Map(),
  lookupContentAssetBySha: async () => null,
  lookupContentTree: async () => null,
  resolveContentBranch: async () => 'main',
}));

vi.mock('../../git/index.ts', () => ({
  getGitProvider: () => ({ repositoryExists: async () => true, createContentRepository: vi.fn() }),
}));
vi.mock('../contentManifest.service.ts', () => ({ saveManifest: async () => undefined }));
vi.mock('../notification.service.ts', () => ({
  runSafely: vi.fn(),
  getStudentsInClassroom: vi.fn(),
  createNotifications: vi.fn(),
}));
vi.mock('../deckThumbnail.service.ts', () => ({ enqueueDeckThumbnail: vi.fn() }));
vi.mock('../contentIndex.service.ts', () => ({ indexOneFile: vi.fn(async () => ({})) }));

/** The unit under observation. */
const recordUses = vi.fn();
vi.mock('../lexicon.service.ts', () => ({
  recordTermUsesFromContent: (...args: unknown[]) => recordUses(...args),
}));

const { savePageContent, acceptPreview, previewBranchName, recordPageFile } =
  await import('../pageContent.service.ts');
const { createPage } = await import('../page.service.ts');

const classroom = {
  id: CLASSROOM_ID,
  name: 'Test Class',
  content_repo: 'content-test-org-cs101',
  content_key_version: 4,
  content_delivery_enabled: false,
  git_organization: { id: 'org-1', provider: 'GITHUB', login: 'test-org' },
};
const page = { id: 'page-1', title: 'Lab 1', content_path: 'pages/lab-1', classroom };

const plainBlocks = [
  { id: 'b1', type: 'paragraph', content: [{ type: 'text', text: 'closure', styles: {} }] },
];

const termBlocks = [
  {
    id: 'b1',
    type: 'paragraph',
    content: [{ type: 'text', text: 'closure', styles: { term: TERM } }],
  },
];

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  recordUses.mockResolvedValue(undefined);
  getContentMock.mockResolvedValue(null);
  putMock.mockResolvedValue({ sha: 'new-sha', commit: 'commit-1' });
  uploadBatchMock.mockImplementation(async ({ files }: { files: Array<{ path: string }> }) => ({
    commit: 'commit-2',
    filesUploaded: files.length,
    files: files.map((file, index) => ({ path: file.path, sha: `sha-${index}` })),
  }));
  mergeBranchMock.mockResolvedValue({ merged: true, sha: 'merge-commit-1' });
  compareBranchesMock.mockResolvedValue({ ahead_by: 0, merge_base_sha: 'base-sha' });
  classroomFindUniqueMock.mockResolvedValue(classroom);
  pageCreateMock.mockImplementation((args: { data: Record<string, unknown> }) => ({
    id: 'page-new',
    ...args.data,
  }));
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('a page save', () => {
  it('records the uses from the committed content.json, awaited', async () => {
    let finished = false;
    recordUses.mockImplementation(async () => {
      await new Promise(resolve => setTimeout(resolve, 5));
      finished = true;
    });
    await savePageContent(page, plainBlocks);
    expect(finished).toBe(true);
    expect(recordUses).toHaveBeenCalledTimes(1);
    const [arg] = recordUses.mock.calls[0]!;
    expect(arg).toMatchObject({ classroomId: CLASSROOM_ID, pageId: 'page-1' });
    expect(arg.content).toBe(putMock.mock.calls[0]![0].content);
  });

  it('records nothing for a preview-branch save', async () => {
    await savePageContent(page, plainBlocks, { branch: previewBranchName('pages/lab-1') });
    expect(recordUses).not.toHaveBeenCalled();
  });
});

describe('recordPageFile (the checkpoint worker’s record step)', () => {
  const content = JSON.stringify({ blocks: termBlocks });

  it('records for a page target carrying its id', async () => {
    await recordPageFile(page as never, 'pages/lab-1/content.json', 'sha-1', content, {
      awaitTail: true,
    });
    expect(recordUses).toHaveBeenCalledWith({
      classroomId: CLASSROOM_ID,
      pageId: 'page-1',
      content,
    });
  });

  it('records nothing without the bytes, for another file, or without a page id', async () => {
    await recordPageFile(page as never, 'pages/lab-1/content.json', 'sha-1');
    await recordPageFile(page as never, 'pages/lab-1/assets/notes.json', 'sha-1', content);
    const { id: _id, ...noId } = page;
    await recordPageFile(noId as never, 'pages/lab-1/content.json', 'sha-1', content);
    expect(recordUses).not.toHaveBeenCalled();
  });
});

describe('a page create', () => {
  it('records the uses for the new row, from the content.json it committed', async () => {
    await createPage({
      classroomId: CLASSROOM_ID,
      title: 'My New Page',
      createdBy: 'user-1',
      blocks: termBlocks,
    });
    expect(recordUses).toHaveBeenCalledTimes(1);
    const [arg] = recordUses.mock.calls[0]!;
    expect(arg).toMatchObject({ classroomId: CLASSROOM_ID, pageId: 'page-new' });
    expect(arg.content).toBe(putMock.mock.calls[0]![0].content);
  });

  it('records a blank page too (clearing nothing, harmlessly)', async () => {
    await createPage({ classroomId: CLASSROOM_ID, title: 'Blank', createdBy: 'user-1' });
    expect(recordUses).toHaveBeenCalledWith(
      expect.objectContaining({ classroomId: CLASSROOM_ID, pageId: 'page-new' })
    );
  });
});

describe('accepting a page preview', () => {
  const MERGED_JSON = JSON.stringify({ blocks: termBlocks });

  it('records the uses from the MERGED bytes', async () => {
    getContentMock.mockResolvedValue({ sha: 'merged-sha', content: MERGED_JSON });
    await acceptPreview(page, { actor: null });
    expect(recordUses).toHaveBeenCalledWith({
      classroomId: CLASSROOM_ID,
      pageId: 'page-1',
      content: MERGED_JSON,
    });
  });

  it('records nothing when the merge did not happen', async () => {
    mergeBranchMock.mockResolvedValue({ merged: false });
    compareBranchesMock.mockResolvedValue(null);
    await acceptPreview(page, { actor: null }).catch(() => undefined);
    expect(recordUses).not.toHaveBeenCalled();
  });
});
