/**
 * A class-to-class import copies each template repository into the new
 * classroom's org. A copy of a source marked as a template on Github is marked
 * too; a copy of an unmarked source stays unmarked; a failed mark costs the
 * mark, never the copy; and Gitlab, which has no such mark, on either side
 * means no mark at all.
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
// Only a Github provider can mark a repository; a call to mark through a
// Gitlab one would throw and show up as a warning.
vi.mock('../../git/index.ts', () => ({
  getGitProvider: (org: { provider: string }) => ({
    getRepository: (...a: unknown[]) => mocks.getRepository(org.provider, ...a),
    repositoryExists: (...a: unknown[]) => mocks.repositoryExists(...a),
    createRepository: (...a: unknown[]) => mocks.createRepository(...a),
    deleteRepository: (...a: unknown[]) => mocks.deleteRepository(...a),
    ...(org.provider === 'GITHUB'
      ? { markAsTemplate: (...a: unknown[]) => mocks.markAsTemplate(...a) }
      : {}),
  }),
}));

const { duplicateImportedTemplates } = await import('../templateImport.service.ts');

type Provider = 'GITHUB' | 'GITLAB';

const SOURCE_ID = 'source-classroom';
const TARGET_ID = 'target-classroom';
const LOGIN: Record<Provider, { source: string; target: string }> = {
  GITHUB: { source: 'source-org', target: 'target-org' },
  GITLAB: { source: 'source-group', target: 'target-group' },
};
/** Where an import keeps templates: the org on Github, its `templates` subgroup on Gitlab. */
const templateOwner = (provider: Provider, login: string) =>
  provider === 'GITLAB' ? `${login}/templates` : login;

/** The source and target classrooms, each on its own provider. */
function setUp(sourceProvider: Provider, targetProvider: Provider, { marked = true } = {}) {
  const org = (provider: Provider, login: string) => ({
    id: `org-${login}`,
    provider,
    login,
    github_installation_id: provider === 'GITHUB' ? '1' : null,
  });
  const sourceLogin = LOGIN[sourceProvider].source;
  const sourceOwner = templateOwner(sourceProvider, sourceLogin);
  mocks.classroomFindUnique.mockImplementation(async ({ where }: { where: { id: string } }) =>
    where.id === SOURCE_ID
      ? { id: SOURCE_ID, slug: 'cs10-25f', git_organization: org(sourceProvider, sourceLogin) }
      : {
          id: TARGET_ID,
          slug: 'cs10-26w',
          content_namespace: '',
          git_organization: org(targetProvider, LOGIN[targetProvider].target),
        }
  );
  mocks.repositoryFindMany.mockResolvedValue([{ id: 'repo-1', template: `${sourceOwner}/lab1` }]);
  // The source exists, and only Github reports a template mark.
  mocks.getRepository.mockImplementation(
    async (provider: Provider, owner: string, name: string) => {
      if (owner !== sourceOwner || name !== 'lab1') {
        throw Object.assign(new Error('Not Found'), { status: 404 });
      }
      return {
        id: '7',
        name: 'lab1',
        url: `https://example.test/${owner}/lab1`,
        ...(provider === 'GITHUB' ? { is_template: marked } : {}),
      };
    }
  );
  return { sourceRef: `${sourceOwner}/lab1` };
}

beforeEach(() => {
  for (const m of Object.values(mocks)) m.mockReset();
  mocks.repositoryUpdateMany.mockResolvedValue({ count: 1 });
  mocks.listFolder.mockResolvedValue([
    { name: 'README.md', path: 'README.md', type: 'file', sha: 'a', size: 10 },
  ]);
  mocks.getBlobContent.mockResolvedValue({ content: 'SGk=', sha: 'a' });
  mocks.uploadBatch.mockResolvedValue(undefined);
  // No copy by that name exists in the target yet.
  mocks.repositoryExists.mockResolvedValue(false);
  mocks.createRepository.mockResolvedValue({});
  mocks.markAsTemplate.mockResolvedValue(undefined);
});

const run = () => duplicateImportedTemplates(SOURCE_ID, TARGET_ID, ['repo-1']);

const copied = (sourceRef: string) => ({
  duplicated: 1,
  relinked: 1,
  template_map: { [sourceRef]: 'lab1' },
});

describe('template mark on an import copy', () => {
  it('marks the copy of a marked source, once it is committed, relinked and recorded', async () => {
    const { sourceRef } = setUp('GITHUB', 'GITHUB');

    const summary = await run();

    expect(summary).toEqual({ ...copied(sourceRef), warnings: [] });
    expect(mocks.markAsTemplate).toHaveBeenCalledTimes(1);
    expect(mocks.markAsTemplate).toHaveBeenCalledWith('target-org', 'lab1');
    const [markedAt] = mocks.markAsTemplate.mock.invocationCallOrder;
    const [committedAt] = mocks.uploadBatch.mock.invocationCallOrder;
    const [relinkedAt] = mocks.repositoryUpdateMany.mock.invocationCallOrder;
    expect(committedAt).toBeLessThan(markedAt ?? 0);
    expect(relinkedAt).toBeLessThan(markedAt ?? 0);
  });

  it.each([true, false])(
    'reads the source once, for whether it exists and whether it is marked (marked: %s)',
    async marked => {
      setUp('GITHUB', 'GITHUB', { marked });

      await run();

      expect(mocks.getRepository).toHaveBeenCalledTimes(1);
      expect(mocks.getRepository).toHaveBeenCalledWith('GITHUB', 'source-org', 'lab1');
      expect(mocks.repositoryExists).not.toHaveBeenCalledWith('source-org', expect.anything());
    }
  );

  it('leaves the copy of an unmarked source unmarked, with no call to mark it', async () => {
    const { sourceRef } = setUp('GITHUB', 'GITHUB', { marked: false });

    const summary = await run();

    expect(summary).toEqual({ ...copied(sourceRef), warnings: [] });
    expect(mocks.markAsTemplate).not.toHaveBeenCalled();
  });

  it('keeps the copy when Github refuses the mark, and says so in one warning', async () => {
    const { sourceRef } = setUp('GITHUB', 'GITHUB');
    mocks.markAsTemplate.mockRejectedValue(
      Object.assign(new Error('Resource not accessible by integration'), { status: 403 })
    );

    const summary = await run();

    expect(summary).toEqual({
      ...copied(sourceRef),
      warnings: [
        'template source-org/lab1: copied as lab1, but could not mark it as a template: ' +
          'Resource not accessible by integration',
      ],
    });
    expect(mocks.deleteRepository).not.toHaveBeenCalled();
    expect(mocks.repositoryUpdateMany).toHaveBeenCalledWith({
      where: { id: { in: ['repo-1'] }, template: 'source-org/lab1' },
      data: { template: 'target-org/lab1' },
    });
  });

  it('still skips a source that no longer exists, with nothing copied or marked', async () => {
    setUp('GITHUB', 'GITHUB');
    mocks.repositoryFindMany.mockResolvedValue([{ id: 'repo-1', template: 'source-org/gone' }]);

    const summary = await run();

    expect(summary).toEqual({
      duplicated: 0,
      relinked: 0,
      template_map: {},
      warnings: ['template source-org/gone: skipped — template repository no longer exists'],
    });
    expect(mocks.createRepository).not.toHaveBeenCalled();
    expect(mocks.markAsTemplate).not.toHaveBeenCalled();
  });

  it('marks nothing when a Gitlab source is copied into a Github classroom', async () => {
    const { sourceRef } = setUp('GITLAB', 'GITHUB');

    const summary = await run();

    expect(summary).toEqual({ ...copied(sourceRef), warnings: [] });
    expect(mocks.markAsTemplate).not.toHaveBeenCalled();
  });

  it('marks nothing when a marked Github source is copied into a Gitlab classroom', async () => {
    const { sourceRef } = setUp('GITHUB', 'GITLAB');

    const summary = await run();

    expect(summary).toEqual({ ...copied(sourceRef), warnings: [] });
    expect(mocks.createRepository).toHaveBeenCalledWith('target-group/templates', 'lab1', true);
    expect(mocks.markAsTemplate).not.toHaveBeenCalled();
  });
  // Only a 404 means the source is gone: anything else is a failed read, and
  // the template is reported as not duplicated rather than as deleted.
  it.each([
    ['a 403', Object.assign(new Error('Forbidden'), { status: 403 })],
    ['a 5xx', Object.assign(new Error('Bad gateway'), { status: 502 })],
    ['a network error', new Error('socket hang up')],
  ])('treats %s on the source read as a failed duplication', async (_label, error) => {
    setUp('GITHUB', 'GITHUB');
    mocks.getRepository.mockRejectedValue(error);

    const summary = await run();

    expect(summary).toEqual({
      duplicated: 0,
      relinked: 0,
      template_map: {},
      warnings: [`template source-org/lab1: duplication failed: ${error.message}`],
    });
    expect(mocks.createRepository).not.toHaveBeenCalled();
  });

  it.each([
    ['a 5xx', Object.assign(new Error('Bad gateway'), { status: 502 }), 502],
    ['a network error', new Error('socket hang up'), undefined],
  ])('reports a mark that fails with %s, as well as warning', async (_label, error, status) => {
    const { sourceRef } = setUp('GITHUB', 'GITHUB');
    mocks.markAsTemplate.mockRejectedValue(error);

    const summary = await run();

    expect(summary.template_map).toEqual({ [sourceRef]: 'lab1' });
    expect(summary.warnings).toEqual([
      `template source-org/lab1: copied as lab1, but could not mark it as a template: ${error.message}`,
    ]);
    expect(mocks.reportError).toHaveBeenCalledTimes(1);
    expect(mocks.reportError).toHaveBeenCalledWith(error, {
      surface: 'template_import.mark',
      tags: { status },
    });
  });

  it('does not report a mark Github refuses (a 4xx): the warning is the answer', async () => {
    setUp('GITHUB', 'GITHUB');
    mocks.markAsTemplate.mockRejectedValue(
      Object.assign(new Error('Resource not accessible by integration'), { status: 403 })
    );

    const summary = await run();

    expect(summary.warnings).toHaveLength(1);
    expect(mocks.reportError).not.toHaveBeenCalled();
  });
});
