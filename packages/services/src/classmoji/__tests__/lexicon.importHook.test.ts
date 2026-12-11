/**
 * Class-to-class import records each copied page's lexicon term uses, in the
 * TARGET classroom, from the content.json it committed, for the new page row.
 * Which ids count (only terms of the target classroom) is the recorder's rule,
 * pinned in lexicon.integration.test.ts.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../planLimits.ts', () => ({
  assertCanCreateContent: vi.fn(async () => {}),
  contentAllowance: vi.fn(async () => ({ limit: null, used: 0, remaining: null })),
  contentLimitMessage: () => '',
}));

const TERM = '11111111-1111-4111-8111-111111111111';

const classroomFindUnique = vi.fn();
const pageFindMany = vi.fn();
const pageCreate = vi.fn();

vi.mock('@classmoji/database', async () => ({
  ...(await vi.importActual<typeof import('@classmoji/database/gitIdentity')>(
    '@classmoji/database/gitIdentity'
  )),
  default: () => ({
    classroom: { findUnique: (...args: unknown[]) => classroomFindUnique(...args) },
    page: {
      findMany: (...args: unknown[]) => pageFindMany(...args),
      create: (...args: unknown[]) => pageCreate(...args),
    },
    slide: { findMany: vi.fn(async () => []), create: vi.fn() },
  }),
}));

const uploadBatch = vi.fn();
const repo = new Map<string, string>();

vi.mock('../../content/ContentService.ts', () => ({
  ContentService: {
    listFolder: vi.fn(async ({ path }: { path: string }) =>
      [...repo.keys()]
        .filter(file => file.startsWith(`${path}/`))
        .map(file => ({ type: 'file', path: file, sha: file, size: 64 }))
    ),
    getBlobContent: vi.fn(async ({ sha }: { sha: string }) => ({
      content: Buffer.from(repo.get(sha) ?? '', 'utf8').toString('base64'),
      sha,
    })),
    getMeta: vi.fn(),
    getLargeContent: vi.fn(),
    uploadBatch: (...args: unknown[]) => uploadBatch(...args),
  },
}));

vi.mock('../../git/index.ts', () => ({
  getGitProvider: () => ({ repositoryExists: async () => true }),
}));
vi.mock('../contentManifest.service.ts', () => ({ saveManifest: vi.fn() }));
vi.mock('../contentAssets.service.ts', () => ({
  lookupContentAssetsBySha: async () => new Map(),
  listContentAssetPaths: async () => new Set<string>(),
  recordContentAssets: async () => true,
}));
vi.mock('../notification.service.ts', () => ({
  runSafely: vi.fn(),
  getStudentsInClassroom: vi.fn(),
  createNotifications: vi.fn(),
}));
vi.mock('../page.service.ts', async () => ({
  ...(await vi.importActual<typeof import('../page.service.ts')>('../page.service.ts')),
  ensureContentRepo: vi.fn(),
}));
vi.mock('../deckThumbnail.service.ts', () => ({
  enqueueDeckThumbnail: vi.fn(),
  enqueueClassroomThumbnails: vi.fn(),
}));
vi.mock('../contentIndex.service.ts', () => ({ indexOneFile: vi.fn() }));

const recordUses = vi.fn();
vi.mock('../lexicon.service.ts', () => ({
  recordTermUsesFromContent: (...args: unknown[]) => recordUses(...args),
}));

const { importClassroomContent } = await import('../contentImport.service.ts');

const gitOrganization = { id: 'org-1', provider: 'GITHUB', login: 'test-org' };
const classroomRow = (id: string, slug: string) => ({
  id,
  slug,
  content_repo: `content-${slug}`,
  git_organization: gitOrganization,
});

const sourcePage = {
  id: 'src-page',
  title: 'Lab 1',
  content_path: 'pages/lab-1',
  width: null,
  show_in_student_menu: true,
  menu_order: 1,
  header_image_url: null,
  header_image_position: 50,
};

beforeEach(() => {
  vi.clearAllMocks();
  repo.clear();
  recordUses.mockResolvedValue(undefined);
  classroomFindUnique.mockImplementation(({ where }: { where: { id: string } }) =>
    where.id === 'source-class'
      ? classroomRow('source-class', 'cs52-24')
      : classroomRow('target-class', 'cs52-25')
  );
  pageFindMany.mockImplementation(({ where }: { where: { classroom_id: string } }) =>
    where.classroom_id === 'source-class' ? [sourcePage] : []
  );
  pageCreate.mockImplementation(async () => ({ id: 'new-page' }));
  uploadBatch.mockImplementation(async ({ files }: { files: Array<{ path: string }> }) => ({
    commit: 'c1',
    filesUploaded: files.length,
    files: files.map((file, index) => ({ path: file.path, sha: `sha-${index}` })),
  }));
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

describe('class-to-class import', () => {
  it('records each copied page’s term uses in the target classroom, for the new row', async () => {
    const content = JSON.stringify({
      blocks: [
        { type: 'paragraph', content: [{ type: 'text', text: 'x', styles: { term: TERM } }] },
      ],
    });
    repo.set('pages/lab-1/content.json', content);

    const summary = await importClassroomContent('source-class', 'target-class', 'user-1', {
      pages: true,
      slides: false,
    });

    expect(summary.pages).toBe(1);
    expect(recordUses).toHaveBeenCalledTimes(1);
    const [arg] = recordUses.mock.calls[0]!;
    expect(arg).toMatchObject({ classroomId: 'target-class', pageId: 'new-page' });
    expect(JSON.parse(arg.content)).toEqual(JSON.parse(content));
  });
});
