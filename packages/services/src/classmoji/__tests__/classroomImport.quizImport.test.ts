import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Quiz import into a new classroom follows whether the NEW classroom shows
 * quizzes: `entitlement.quizzesVisibleOrThrow` (the quiz runtime is
 * configured, Pro, quizzes not switched off).
 *
 * The wizard offers "Include Quizzes" to Pro creators only, where the quiz
 * runtime is configured, but the flag arrives in the request body, so
 * `classroomImport.run` decides again on the classroom it is handed (created,
 * with its owner membership, before the call), after the settings copy — a
 * copied `quizzes_enabled: false` counts. Hidden quizzes (or a failed lookup)
 * mean every repository is cloned with `includeQuizzes: false`. The flag is
 * cleared on the configs the job row also stores, so the background import
 * cannot bring it back either.
 *
 * Copying the modules brings the quizzes placed in them along (with or
 * without a repository), so asking for the modules asks the same question, and
 * the job row stores the answer (`selections.quizzes`) for the background
 * modules phase, beside the modules the repository copy made (`id_maps`),
 * which that phase reuses.
 *
 * Moved from the webapp's create-classroom action test; the action's own
 * wiring stays there (apps/webapp `_user.create-classroom`
 * `action.quizImport.test.ts`).
 */

const mocks = vi.hoisted(() => ({
  quizzesVisible: vi.fn(),
  importClassroomConfig: vi.fn(),
  cloneModulesWithRelations: vi.fn(),
  importJobCreate: vi.fn(),
}));

vi.mock('../entitlement.service.ts', () => ({
  quizzesVisibleOrThrow: (...a: unknown[]) => mocks.quizzesVisible(...a),
}));
vi.mock('../classroomConfigImport.service.ts', () => ({
  importClassroomConfig: (...a: unknown[]) => mocks.importClassroomConfig(...a),
}));
vi.mock('../repositoryImport.service.ts', () => ({
  cloneModulesWithRelations: (...a: unknown[]) => mocks.cloneModulesWithRelations(...a),
}));
vi.mock('../emojiMapping.service.ts', () => ({
  ensureDefaultScale: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('../templateImport.service.ts', () => ({ groupTemplateRefs: vi.fn(() => []) }));
vi.mock('../../git/index.ts', () => ({
  describeTokenMintError: vi.fn(() => 'mint failed'),
  getGitProvider: vi.fn(),
}));

const withIdMaps = vi.hoisted(() => vi.fn(() => ({})));
vi.mock('../importProgress.ts', async importOriginal => ({
  // The note's text, as classroomImportSource re-exports it.
  API_KEYS_STRIPPED_NOTE: (await importOriginal<typeof import('../importProgress.ts')>())
    .API_KEYS_STRIPPED_NOTE,
  applyPhaseUpdates: vi.fn(() => ({})),
  buildInitialProgress: vi.fn(() => ({})),
  buildSummaryParts: vi.fn(() => []),
  importFinishedAuditData: vi.fn(() => null),
  withCounts: vi.fn(() => ({})),
  withIdMaps,
}));

vi.mock('@classmoji/database', () => ({
  default: () => ({
    // The requester owns the source classroom.
    classroomMembership: { findMany: vi.fn().mockResolvedValue([{ role: 'OWNER' }]) },
    repository: {
      findMany: vi.fn().mockResolvedValue([{ id: 'repo-1', template: null }, { id: 'repo-2' }]),
    },
    importJob: {
      create: (...a: unknown[]) => mocks.importJobCreate(...a),
      update: vi.fn().mockResolvedValue({}),
    },
  }),
}));

const { prepare, run } = await import('../classroomImport.service.ts');

const REPOS = [
  { id: 'repo-1', includeQuizzes: true },
  { id: 'repo-2', includeQuizzes: false },
];

const NEW_CLASSROOM = { id: 'new-classroom', slug: 'web-dev' };

/** What the create action does: the checks, then (classroom created) the import. */
const call = async (
  repositories: Array<{ id: string; includeQuizzes?: boolean }> = REPOS,
  config: Record<string, boolean> = {},
  // Modules alone: pure DB here, and enough to write the job row.
  content: Record<string, boolean> = { modules: true }
) => {
  const prepared = await prepare('user-1', {
    sourceClassroomId: 'source-1',
    repositories,
    config,
    content,
  });
  if ('error' in prepared) return { error: prepared.error };
  return run({
    state: prepared.state,
    classroom: NEW_CLASSROOM,
    gitOrgLogin: 'cs52-org',
    actor: { userId: 'user-1', role: 'OWNER', tool: 'web:classroom.import', impersonatedBy: null },
  });
};

/** The repository configs as the clone saw them, and as the job row stored them. */
const clonedConfigs = () => mocks.cloneModulesWithRelations.mock.calls[0]?.[1];
const storedSelections = () =>
  (
    mocks.importJobCreate.mock.calls[0]?.[0] as {
      data: { selections: { repositories: unknown; quizzes?: boolean } };
    }
  ).data.selections;
const storedConfigs = () => storedSelections().repositories;

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv('TRIGGER_SECRET_KEY', '');
  vi.stubEnv('TRIGGER_ACCESS_TOKEN', '');
  vi.spyOn(console, 'error').mockImplementation(() => {});
  mocks.quizzesVisible.mockResolvedValue(true);
  mocks.importClassroomConfig.mockResolvedValue({
    settings_fields: [],
    emoji_mappings: 0,
    letter_grade_mappings: 0,
    calendar_events: 0,
  });
  mocks.cloneModulesWithRelations.mockResolvedValue({
    repositories: [{ id: 'new-repo-1' }, { id: 'new-repo-2' }],
    assignments: [],
    quizzes: [],
    idMaps: { repositories: {}, quizzes: {}, modules: { 'src-mod-1': 'new-mod-1' } },
  });
  mocks.importJobCreate.mockResolvedValue({ id: 'job-1' });
});

describe('classroom import: quizzes', () => {
  const CLEARED = [
    { id: 'repo-1', includeQuizzes: false },
    { id: 'repo-2', includeQuizzes: false },
  ];

  it('clears includeQuizzes where the new classroom hides quizzes, in the clone and the job row', async () => {
    mocks.quizzesVisible.mockResolvedValue(false);

    const result = await call();

    expect('error' in result).toBe(false);
    expect(clonedConfigs()).toEqual(CLEARED);
    expect(storedConfigs()).toEqual(CLEARED);
  });

  it('keeps the flags as asked where the new classroom shows quizzes', async () => {
    await call();

    expect(clonedConfigs()).toEqual(REPOS);
    expect(storedConfigs()).toEqual(REPOS);
  });

  it('decides on the classroom it is handed, the one just created', async () => {
    mocks.quizzesVisible.mockResolvedValue(false);

    await call();

    expect(mocks.quizzesVisible).toHaveBeenCalledExactlyOnceWith('new-classroom');
  });

  it('decides after the settings copy, so a copied quizzes switch counts', async () => {
    // The copy may carry `quizzes_enabled: false` from the source classroom;
    // asking before it had landed would read the new classroom's default.
    await call(REPOS, { settings: true });

    expect(mocks.importClassroomConfig).toHaveBeenCalledOnce();
    expect(mocks.importClassroomConfig.mock.calls[0][1]).toBe('new-classroom');
    expect(mocks.importClassroomConfig.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.quizzesVisible.mock.invocationCallOrder[0]
    );
  });

  it('copies no quizzes when the visibility lookup fails, and still finishes', async () => {
    mocks.quizzesVisible.mockRejectedValue(new Error('db down'));

    const result = await call();

    expect('error' in result).toBe(false);
    expect((result as { successMessage?: string }).successMessage).toBeDefined();
    expect(clonedConfigs()).toEqual(CLEARED);
  });

  it('skips the lookup when no quizzes were asked for and no modules are copied', async () => {
    const plain = [{ id: 'repo-1', includeQuizzes: false }, { id: 'repo-2' }];

    await call(plain, {}, {});

    expect(mocks.quizzesVisible).not.toHaveBeenCalled();
    expect(clonedConfigs()).toEqual(plain);
  });

  it('asks when the modules are copied, even with no quizzes asked of a repository', async () => {
    const plain = [{ id: 'repo-1', includeQuizzes: false }, { id: 'repo-2' }];

    await call(plain);

    expect(mocks.quizzesVisible).toHaveBeenCalledExactlyOnceWith('new-classroom');
    // A repository's own choice stands; the answer is for the modules phase.
    expect(clonedConfigs()).toEqual(plain);
    expect(storedSelections().quizzes).toBe(true);
  });

  it('asks for a modules-only import too, and stores the answer for the modules phase', async () => {
    mocks.quizzesVisible.mockResolvedValue(false);

    await call([]);

    expect(mocks.quizzesVisible).toHaveBeenCalledExactlyOnceWith('new-classroom');
    expect(mocks.cloneModulesWithRelations).not.toHaveBeenCalled();
    expect(storedSelections().quizzes).toBe(false);
  });

  it('hands the modules the repository copy made to the modules phase', async () => {
    await call();

    expect(withIdMaps).toHaveBeenCalledWith(expect.anything(), {
      repositories: {},
      quizzes: {},
      modules: { 'src-mod-1': 'new-mod-1' },
    });
  });
});
