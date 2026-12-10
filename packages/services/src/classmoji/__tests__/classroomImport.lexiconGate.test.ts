/**
 * The Lexicon switch hands the background run a phase only for a source with
 * terms (`backgroundPhases`, the rule the plan reads too): with none, an
 * import that asks for nothing else in the background makes no job, and a job
 * made for other work carries the phase as `skipped` (so the content phase
 * drops every term mark: `importTermMap`). A failed count runs the phase.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  jobCreate: vi.fn(),
  termCount: vi.fn(),
  pageCount: vi.fn(),
  trigger: vi.fn(),
}));

vi.mock('@classmoji/database', () => ({
  default: () => ({
    importJob: {
      create: (...a: unknown[]) => mocks.jobCreate(...a),
      update: vi.fn(),
    },
    lexiconTerm: { count: (...a: unknown[]) => mocks.termCount(...a) },
    page: { count: (...a: unknown[]) => mocks.pageCount(...a) },
    mediaObject: { count: async () => 0 },
    slide: { count: async () => 0 },
    repository: { findMany: async () => [] },
  }),
}));
vi.mock('../emojiMapping.service.ts', () => ({ ensureDefaultScale: vi.fn() }));
vi.mock('../../git/index.ts', () => ({
  describeTokenMintError: () => '',
  getGitProvider: () => ({}),
}));
vi.mock('../../helper/triggerConfig.ts', () => ({ isTriggerConfigured: () => true }));
vi.mock('@trigger.dev/sdk', () => ({
  tasks: { trigger: (...a: unknown[]) => mocks.trigger(...a) },
}));
vi.mock('../entitlement.service.ts', () => ({
  quizzesVisibleOrThrow: async () => true,
  isQuizRuntimeConfigured: () => false,
}));
vi.mock('../audit.service.ts', async importOriginal => ({
  ...(await importOriginal<typeof import('../audit.service.ts')>()),
  recordForActor: vi.fn(),
}));

const { run, backgroundPhases } = await import('../classroomImport.service.ts');
const { LEXICON_LEFT_NOTE } = await import('../importProgress.ts');

const SOURCE = 'class-source';
const CREATOR = {
  userId: 'creator-1',
  role: 'OWNER' as const,
  tool: 'web:classroom.import',
  impersonatedBy: null as string | null,
};

const importWith = (contentSelections: Record<string, boolean>) =>
  run({
    state: {
      preparedFor: CREATOR.userId,
      sourceClassroomId: SOURCE,
      configSelections: {},
      contentSelections,
      anyConfigSelected: false,
      requestedRepos: [],
      importRequested: true,
      importWarnings: [],
      unreachableSourceOrg: null,
      githubUnavailableNote: null,
    },
    classroom: { id: 'class-new', slug: 'cs-new' },
    gitOrgLogin: 'acme',
    target: { provider: 'GITHUB', organizationId: null },
    actor: CREATOR,
  });

/** The progress the created job was given. */
const createdProgress = () => {
  const [args] = mocks.jobCreate.mock.calls[0] as [
    { data: { progress: { phases: Record<string, { status: string; total?: number }> } } },
  ];
  return args.data.progress;
};

beforeEach(() => {
  for (const m of Object.values(mocks)) m.mockReset();
  mocks.jobCreate.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => ({
    id: 'job-1',
    classroom_id: 'class-new',
    source_classroom_id: SOURCE,
    requested_by: CREATOR.userId,
    status: 'PENDING',
    phase: null,
    progress: data.progress,
    warnings: [],
  }));
  mocks.trigger.mockResolvedValue({ id: 'run-1' });
  mocks.pageCount.mockResolvedValue(0);
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

describe('backgroundPhases: the lexicon', () => {
  it('runs only when asked for, from a source with terms', () => {
    expect(backgroundPhases({ lexicon: true }, 0, true).lexicon).toBe(true);
    expect(backgroundPhases({ lexicon: true }, 0, false).lexicon).toBe(false);
    expect(backgroundPhases({ lexicon: false }, 0, true).lexicon).toBe(false);
  });
});

describe('classroomImport.run: the lexicon phase', () => {
  it('makes no job for a source with no terms when nothing else runs in the background', async () => {
    mocks.termCount.mockResolvedValue(0);

    const result = await importWith({ lexicon: true });

    expect(mocks.termCount).toHaveBeenCalledWith({ where: { classroom_id: SOURCE } });
    expect(mocks.jobCreate).not.toHaveBeenCalled();
    expect(mocks.trigger).not.toHaveBeenCalled();
    expect(result.importJobId).toBeNull();
  });

  it('makes a job with the phase pending for a source with terms', async () => {
    mocks.termCount.mockResolvedValue(3);

    const result = await importWith({ lexicon: true });

    expect(result.importJobId).toBe('job-1');
    expect(createdProgress().phases.lexicon).toEqual({ status: 'pending' });
  });

  it('skips the phase for a source with no terms in a job made for other work', async () => {
    mocks.termCount.mockResolvedValue(0);

    await importWith({ lexicon: true, modules: true });

    // Present and skipped, never absent: absent is a job made before the
    // lexicon was copied, whose pages keep their marks.
    expect(createdProgress().phases.lexicon).toEqual({ status: 'skipped' });
  });

  it('runs the phase when the count fails', async () => {
    mocks.termCount.mockRejectedValue(new Error('db blip'));

    const result = await importWith({ lexicon: true });

    expect(result.importJobId).toBe('job-1');
    expect(createdProgress().phases.lexicon).toEqual({ status: 'pending' });
  });
});

describe('classroomImport.run: the note on pages copied without the lexicon', () => {
  it('adds it for a source with terms and pages, and sizes the pages bar from the pages', async () => {
    // Different counts, so the terms and pages can never be read for each other.
    mocks.termCount.mockResolvedValue(3);
    mocks.pageCount.mockResolvedValue(5);

    const result = await importWith({ pages: true, lexicon: false });

    expect(result.importWarnings).toContain(LEXICON_LEFT_NOTE);
    expect(createdProgress().phases.pages).toMatchObject({ status: 'pending', total: 5 });
    // The pages read once, for the note and the bar.
    expect(mocks.pageCount).toHaveBeenCalledOnce();
  });

  it('adds none for a source with terms and no pages', async () => {
    mocks.termCount.mockResolvedValue(3);
    mocks.pageCount.mockResolvedValue(0);

    const result = await importWith({ pages: true, lexicon: false });

    expect(result.importWarnings).not.toContain(LEXICON_LEFT_NOTE);
  });

  it('adds none for a source with pages and no terms', async () => {
    mocks.termCount.mockResolvedValue(0);
    mocks.pageCount.mockResolvedValue(5);

    const result = await importWith({ pages: true, lexicon: false });

    expect(result.importWarnings).not.toContain(LEXICON_LEFT_NOTE);
  });
});
