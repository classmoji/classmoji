/**
 * What lets a retried templates phase resume instead of copying again: each
 * copy is handed to `onCopied` once committed and before its rows are
 * repointed, and a row already repointed at a copy in `knownTemplateMap` is
 * left alone.
 *
 * Prisma, ContentService and the git provider are mocked: one template per
 * test, so the 15s create pacing never runs. The phase end to end, with a
 * worker that dies mid-phase, is in packages/tasks
 * (`classroomImport.templatesResume.test.ts`).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  classroomFindUnique: vi.fn(),
  repositoryFindMany: vi.fn(),
  repositoryUpdateMany: vi.fn(),
  listFolder: vi.fn(),
  getBlobContent: vi.fn(),
  uploadBatch: vi.fn(),
  getRepository: vi.fn(),
  repositoryExists: vi.fn(),
  createRepository: vi.fn(),
  deleteRepository: vi.fn(),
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
vi.mock('../../git/index.ts', () => ({
  getGitProvider: () => ({
    getRepository: (...a: unknown[]) => mocks.getRepository(...a),
    repositoryExists: (...a: unknown[]) => mocks.repositoryExists(...a),
    createRepository: (...a: unknown[]) => mocks.createRepository(...a),
    deleteRepository: (...a: unknown[]) => mocks.deleteRepository(...a),
    markAsTemplate: (...a: unknown[]) => mocks.markAsTemplate(...a),
  }),
}));

const { duplicateImportedTemplates } = await import('../templateImport.service.ts');

const SOURCE_ID = 'source-classroom';
const TARGET_ID = 'target-classroom';

beforeEach(() => {
  for (const m of Object.values(mocks)) m.mockReset();
  const org = (login: string) => ({
    id: `org-${login}`,
    provider: 'GITHUB',
    login,
    github_installation_id: '1',
  });
  mocks.classroomFindUnique.mockImplementation(async ({ where }: { where: { id: string } }) =>
    where.id === SOURCE_ID
      ? { id: SOURCE_ID, slug: 'cs10-25f', git_organization: org('source-org') }
      : {
          id: TARGET_ID,
          slug: 'cs10-26w',
          content_namespace: 'cs10-26w',
          git_organization: org('target-org'),
        }
  );
  mocks.repositoryFindMany.mockResolvedValue([{ id: 'repo-1', template: 'source-org/lab1' }]);
  mocks.repositoryUpdateMany.mockResolvedValue({ count: 1 });
  mocks.getRepository.mockResolvedValue({ id: '7', name: 'lab1', url: '', is_template: true });
  mocks.listFolder.mockResolvedValue([
    { name: 'README.md', path: 'README.md', type: 'file', sha: 'a', size: 10 },
  ]);
  mocks.getBlobContent.mockResolvedValue({ content: 'SGk=', sha: 'a' });
  mocks.uploadBatch.mockResolvedValue(undefined);
  mocks.repositoryExists.mockResolvedValue(false);
  mocks.createRepository.mockResolvedValue({});
  mocks.markAsTemplate.mockResolvedValue(undefined);
});

const run = (opts: Parameters<typeof duplicateImportedTemplates>[3] = {}) =>
  duplicateImportedTemplates(SOURCE_ID, TARGET_ID, ['repo-1'], opts);

describe('templates phase resume', () => {
  it('hands each copy to onCopied once committed, before its rows are repointed', async () => {
    const onCopied = vi.fn(async () => {});

    const summary = await run({ onCopied });

    expect(onCopied).toHaveBeenCalledTimes(1);
    expect(onCopied).toHaveBeenCalledWith('source-org/lab1', 'lab1');
    const [committedAt] = mocks.uploadBatch.mock.invocationCallOrder;
    const [recordedAt] = onCopied.mock.invocationCallOrder;
    const [relinkedAt] = mocks.repositoryUpdateMany.mock.invocationCallOrder;
    expect(committedAt).toBeLessThan(recordedAt ?? 0);
    expect(recordedAt).toBeLessThan(relinkedAt ?? 0);
    expect(summary.template_map).toEqual({ 'source-org/lab1': 'lab1' });
  });

  it('does not hand over a copy whose commit failed', async () => {
    const onCopied = vi.fn(async () => {});
    mocks.uploadBatch.mockRejectedValue(new Error('commit refused'));

    await run({ onCopied });

    expect(onCopied).not.toHaveBeenCalled();
    expect(mocks.deleteRepository).toHaveBeenCalledWith('target-org', 'lab1');
  });

  it('keeps and relinks the copy when recording it fails, with no warning', async () => {
    const onCopied = vi.fn(async () => {
      throw new Error('write failed');
    });

    const summary = await run({ onCopied });

    expect(summary).toEqual({
      duplicated: 1,
      relinked: 1,
      template_map: { 'source-org/lab1': 'lab1' },
      warnings: [],
    });
    expect(mocks.deleteRepository).not.toHaveBeenCalled();
  });

  it('leaves a row already repointed at a recorded copy alone, with no git call', async () => {
    mocks.repositoryFindMany.mockResolvedValue([{ id: 'repo-1', template: 'Target-Org/LAB1' }]);
    const onCopied = vi.fn(async () => {});

    const summary = await run({ knownTemplateMap: { 'source-org/lab1': 'lab1' }, onCopied });

    expect(summary).toEqual({
      duplicated: 0,
      relinked: 0,
      template_map: { 'source-org/lab1': 'lab1' },
      warnings: [],
    });
    expect(mocks.getRepository).not.toHaveBeenCalled();
    expect(mocks.repositoryExists).not.toHaveBeenCalled();
    expect(mocks.createRepository).not.toHaveBeenCalled();
    expect(mocks.repositoryUpdateMany).not.toHaveBeenCalled();
    expect(onCopied).not.toHaveBeenCalled();
  });

  it('leaves a row repointed at a recorded copy alone on a Gitlab target too', async () => {
    // On Gitlab the copies live in the group's `templates` subgroup.
    const org = (login: string) => ({ id: `org-${login}`, provider: 'GITLAB', login });
    mocks.classroomFindUnique.mockImplementation(async ({ where }: { where: { id: string } }) =>
      where.id === SOURCE_ID
        ? { id: SOURCE_ID, slug: 'cs10-25f', git_organization: org('source-group') }
        : {
            id: TARGET_ID,
            slug: 'cs10-26w',
            content_namespace: 'cs10-26w',
            git_organization: org('target-group'),
          }
    );
    mocks.repositoryFindMany.mockResolvedValue([
      { id: 'repo-1', template: 'target-group/templates/lab1' },
    ]);

    const summary = await run({
      knownTemplateMap: { 'source-group/templates/lab1': 'lab1' },
    });

    expect(summary).toEqual({
      duplicated: 0,
      relinked: 0,
      template_map: { 'source-group/templates/lab1': 'lab1' },
      warnings: [],
    });
    expect(mocks.getRepository).not.toHaveBeenCalled();
    expect(mocks.createRepository).not.toHaveBeenCalled();
    expect(mocks.repositoryUpdateMany).not.toHaveBeenCalled();
  });

  it('reports a reused copy under the key it was recorded with', async () => {
    // The rows spell the source in another case than the recorded key.
    mocks.repositoryFindMany.mockResolvedValue([{ id: 'repo-1', template: 'source-org/LAB1' }]);

    const summary = await run({ knownTemplateMap: { 'source-org/lab1': 'lab1' } });

    expect(summary.template_map).toEqual({ 'source-org/lab1': 'lab1' });
    expect(mocks.createRepository).not.toHaveBeenCalled();
    expect(mocks.repositoryUpdateMany).toHaveBeenCalledWith({
      where: { id: { in: ['repo-1'] }, template: 'source-org/LAB1' },
      data: { template: 'target-org/lab1' },
    });
  });

  it('still copies a template in the target org that is not a recorded copy', async () => {
    // A source template that lives in the target org under another name than
    // any recorded copy is a template to copy, not one of this import's own.
    mocks.repositoryFindMany.mockResolvedValue([{ id: 'repo-1', template: 'target-org/lab2' }]);
    mocks.repositoryExists.mockImplementation(
      async (_owner: string, name: string) => name === 'lab2'
    );

    const summary = await run({ knownTemplateMap: { 'source-org/lab1': 'lab1' } });

    expect(mocks.createRepository).toHaveBeenCalledWith('target-org', 'lab2-cs10-26w', true);
    expect(summary.template_map).toEqual({ 'target-org/lab2': 'lab2-cs10-26w' });
  });
});
