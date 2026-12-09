/**
 * A class-to-class import copies each template repository into the new
 * classroom's org. A copy of a source marked as a template on Github is marked
 * too; a copy of an unmarked source stays unmarked; a failed mark costs the
 * mark, never the copy; and a resumed run marks a copy an earlier run made.
 *
 * Prisma, ContentService and the git providers are mocked: one template per
 * test, so the 15s create pacing never runs.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  classroomFindUnique: vi.fn(),
  repositoryFindMany: vi.fn(),
  repositoryUpdateMany: vi.fn(),
  listFolder: vi.fn(),
  getBlobContent: vi.fn(),
  uploadBatch: vi.fn(),
  repositoryExists: vi.fn(),
  createRepository: vi.fn(),
  deleteRepository: vi.fn(),
  isTemplateRepository: vi.fn(),
  markAsTemplate: vi.fn(),
  reportError: vi.fn(),
}));

vi.mock('@classmoji/database', () => ({
  default: () => ({
    classroom: { findUnique: (...a: unknown[]) => mocks.classroomFindUnique(...a) },
    repository: {
      findMany: (...a: unknown[]) => mocks.repositoryFindMany(...a),
      updateMany: (...a: unknown[]) => mocks.repositoryUpdateMany(...a),
    },
  }),
}));
vi.mock('@classmoji/utils/error-report', () => ({
  reportError: (...a: unknown[]) => mocks.reportError(...a),
}));
vi.mock('../../content/ContentService.ts', () => ({
  ContentService: {
    listFolder: (...a: unknown[]) => mocks.listFolder(...a),
    getBlobContent: (...a: unknown[]) => mocks.getBlobContent(...a),
    uploadBatch: (...a: unknown[]) => mocks.uploadBatch(...a),
  },
}));
// Github providers have the mark methods; a Gitlab one does not, so a call to
// either on a Gitlab org would throw and show up as a warning.
vi.mock('../../git/index.ts', () => ({
  getGitProvider: (org: { provider: string }) => ({
    repositoryExists: (...a: unknown[]) => mocks.repositoryExists(...a),
    createRepository: (...a: unknown[]) => mocks.createRepository(...a),
    deleteRepository: (...a: unknown[]) => mocks.deleteRepository(...a),
    ...(org.provider === 'GITHUB'
      ? {
          isTemplateRepository: (...a: unknown[]) => mocks.isTemplateRepository(...a),
          markAsTemplate: (...a: unknown[]) => mocks.markAsTemplate(...a),
        }
      : {}),
  }),
}));

const { duplicateImportedTemplates } = await import('../templateImport.service.ts');

const SOURCE_ID = 'source-classroom';
const TARGET_ID = 'target-classroom';

function classrooms(provider: 'GITHUB' | 'GITLAB') {
  const org = (login: string) => ({
    id: `org-${login}`,
    provider,
    login,
    github_installation_id: provider === 'GITHUB' ? '1' : null,
  });
  mocks.classroomFindUnique.mockImplementation(async ({ where }: { where: { id: string } }) =>
    where.id === SOURCE_ID
      ? { id: SOURCE_ID, slug: 'cs10-25f', git_organization: org('source-org') }
      : {
          id: TARGET_ID,
          slug: 'cs10-26w',
          content_namespace: '',
          git_organization: org('target-org'),
        }
  );
}

beforeEach(() => {
  for (const m of Object.values(mocks)) m.mockReset();
  classrooms('GITHUB');
  mocks.repositoryFindMany.mockResolvedValue([{ id: 'repo-1', template: 'source-org/lab1' }]);
  mocks.repositoryUpdateMany.mockResolvedValue({ count: 1 });
  mocks.listFolder.mockResolvedValue([
    { name: 'README.md', path: 'README.md', type: 'file', sha: 'a', size: 10 },
  ]);
  mocks.getBlobContent.mockResolvedValue({ content: 'SGk=', sha: 'a' });
  mocks.uploadBatch.mockResolvedValue(undefined);
  // The source exists; no copy by that name exists in the target yet.
  mocks.repositoryExists.mockImplementation(async (owner: string) => owner === 'source-org');
  mocks.createRepository.mockResolvedValue({});
  mocks.isTemplateRepository.mockResolvedValue(true);
  mocks.markAsTemplate.mockResolvedValue(undefined);
});

const run = (knownTemplateMap?: Record<string, string>) =>
  duplicateImportedTemplates(SOURCE_ID, TARGET_ID, ['repo-1'], { knownTemplateMap });

const DONE = {
  duplicated: 1,
  relinked: 1,
  template_map: { 'source-org/lab1': 'lab1' },
};

describe('template mark on an import copy', () => {
  it('marks the copy of a marked source, after its files are committed', async () => {
    const summary = await run();

    expect(summary).toEqual({ ...DONE, warnings: [] });
    expect(mocks.isTemplateRepository).toHaveBeenCalledWith('source-org', 'lab1');
    expect(mocks.markAsTemplate).toHaveBeenCalledTimes(1);
    expect(mocks.markAsTemplate).toHaveBeenCalledWith('target-org', 'lab1');
    const [committedAt] = mocks.uploadBatch.mock.invocationCallOrder;
    const [markedAt] = mocks.markAsTemplate.mock.invocationCallOrder;
    expect(committedAt).toBeLessThan(markedAt ?? 0);
  });

  it('leaves the copy of an unmarked source unmarked, with no call to mark it', async () => {
    mocks.isTemplateRepository.mockResolvedValue(false);

    const summary = await run();

    expect(summary).toEqual({ ...DONE, warnings: [] });
    expect(mocks.markAsTemplate).not.toHaveBeenCalled();
  });

  it('keeps the copy when the mark is refused, and says so in one warning', async () => {
    mocks.markAsTemplate.mockRejectedValue(
      Object.assign(new Error('Resource not accessible by integration'), { status: 403 })
    );

    const summary = await run();

    expect(summary).toEqual({
      ...DONE,
      warnings: [
        'template source-org/lab1: copied as lab1, but the template mark was not carried over: ' +
          'Resource not accessible by integration',
      ],
    });
    expect(mocks.deleteRepository).not.toHaveBeenCalled();
    expect(mocks.repositoryUpdateMany).toHaveBeenCalledWith({
      where: { id: { in: ['repo-1'] }, template: 'source-org/lab1' },
      data: { template: 'target-org/lab1' },
    });
  });

  it('keeps the copy when the source mark cannot be read, and marks nothing', async () => {
    mocks.isTemplateRepository.mockRejectedValue(new Error('Bad gateway'));

    const summary = await run();

    expect(summary).toEqual({
      ...DONE,
      warnings: [
        'template source-org/lab1: copied as lab1, but the template mark was not carried over: Bad gateway',
      ],
    });
    expect(mocks.markAsTemplate).not.toHaveBeenCalled();
  });

  it('marks a copy an earlier run made, without making another', async () => {
    const summary = await run({ 'source-org/lab1': 'lab1' });

    expect(summary).toEqual({ ...DONE, duplicated: 0, warnings: [] });
    expect(mocks.createRepository).not.toHaveBeenCalled();
    expect(mocks.uploadBatch).not.toHaveBeenCalled();
    expect(mocks.markAsTemplate).toHaveBeenCalledWith('target-org', 'lab1');
  });

  it('leaves a resumed copy of an unmarked source alone', async () => {
    mocks.isTemplateRepository.mockResolvedValue(false);

    const summary = await run({ 'source-org/lab1': 'lab1' });

    expect(summary).toEqual({ ...DONE, duplicated: 0, warnings: [] });
    expect(mocks.markAsTemplate).not.toHaveBeenCalled();
  });

  it('marks nothing on Gitlab, which has no template mark', async () => {
    classrooms('GITLAB');
    mocks.repositoryFindMany.mockResolvedValue([
      { id: 'repo-1', template: 'source-org/templates/lab1' },
    ]);
    mocks.repositoryExists.mockImplementation(
      async (owner: string) => owner === 'source-org/templates'
    );

    const summary = await run();

    expect(summary).toEqual({
      duplicated: 1,
      relinked: 1,
      template_map: { 'source-org/templates/lab1': 'lab1' },
      warnings: [],
    });
    expect(mocks.isTemplateRepository).not.toHaveBeenCalled();
    expect(mocks.markAsTemplate).not.toHaveBeenCalled();
  });
});
