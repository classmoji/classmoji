import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Quiz import into a new classroom: quizzes are copied wherever the quiz
 * runtime is configured and the NEW classroom does not switch them off
 * (`classroomImport.quizzesCopyable`), on ANY plan (decided for #1127). On the
 * Free plan they are copied and stay hidden: every surface still reads
 * `entitlement.quizzesVisible`, which this never changes (pinned against the
 * real rows in `classroomImport.freePlan.integration.test.ts`).
 *
 * The wizard offers "Include Quizzes" wherever the quiz runtime is configured,
 * but the flag arrives in the request body, so `classroomImport.run` decides
 * again on the classroom it is handed (created, with its owner membership,
 * before the call), after the settings copy — a copied
 * `quizzes_enabled: false` counts. Not copyable (or a failed lookup) means
 * every repository is cloned with `includeQuizzes: false`. The flag is cleared
 * on the configs the job row also stores, so the background import cannot
 * bring it back either.
 *
 * Copying the modules brings the quizzes placed in them along (with or
 * without a repository), so asking for the modules asks the same question, and
 * the job row stores the answer (`selections.quizzes`) for the background
 * modules phase, beside the modules the repository copy made (`id_maps`),
 * which that phase reuses.
 *
 * On the Free plan, what this request copied that needs Pro (quizzes, the Ask
 * Moji switch copied on) adds the one fixed note (`FREE_PLAN_COPY_NOTE`) to
 * the warnings and the success line, never counted as a skipped item.
 *
 * Moved from the webapp's create-classroom action test; the create's own
 * wiring of the import is `classroomCreate.service.test.ts`.
 */

const mocks = vi.hoisted(() => ({
  runtimeConfigured: vi.fn(),
  settingsFindUnique: vi.fn(),
  proState: vi.fn(),
  importClassroomConfig: vi.fn(),
  cloneModulesWithRelations: vi.fn(),
  copyQuizzesInNoModule: vi.fn(),
  copyImportLinks: vi.fn(),
  orderImportedModuleAssignments: vi.fn(),
  importJobCreate: vi.fn(),
  trigger: vi.fn(),
  loadImportSource: vi.fn(),
  quizzesModulesBring: vi.fn(),
}));

// The background hand-off, where a test configures Trigger.
vi.mock('@trigger.dev/sdk', () => ({
  tasks: { trigger: (...a: unknown[]) => mocks.trigger(...a) },
}));

vi.mock('../entitlement.service.ts', () => ({
  isQuizRuntimeConfigured: () => mocks.runtimeConfigured(),
  // Never asked by the import: the visibility gate is not what decides a copy.
  quizzesVisibleOrThrow: () => {
    throw new Error('the import must not read the visibility gate');
  },
}));
vi.mock('../subscription.service.ts', () => ({
  getProStateForClassroomId: (...a: unknown[]) => mocks.proState(...a),
}));
vi.mock('../classroomConfigImport.service.ts', () => ({
  importClassroomConfig: (...a: unknown[]) => mocks.importClassroomConfig(...a),
  // The quizzes the modules bring (none unless a test says; the count itself
  // is the tasks package's planMatchesModules test).
  quizzesModulesBring: (...a: unknown[]) => mocks.quizzesModulesBring(...a),
}));
// The source, read for the quizzes-left note: none unless a test gives one.
vi.mock('../classroomCreateOptions.service.ts', () => ({
  loadImportSource: (...a: unknown[]) => mocks.loadImportSource(...a),
}));
vi.mock('../repositoryImport.service.ts', () => ({
  cloneModulesWithRelations: (...a: unknown[]) => mocks.cloneModulesWithRelations(...a),
  copyQuizzesInNoModule: (...a: unknown[]) => mocks.copyQuizzesInNoModule(...a),
}));
vi.mock('../importLinks.service.ts', () => ({
  copyImportLinks: (...a: unknown[]) => mocks.copyImportLinks(...a),
  orderImportedModuleAssignments: (...a: unknown[]) => mocks.orderImportedModuleAssignments(...a),
}));
vi.mock('../emojiMapping.service.ts', () => ({
  ensureDefaultScale: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('../../git/index.ts', () => ({
  describeTokenMintError: vi.fn(() => 'mint failed'),
  getGitProvider: vi.fn(),
}));

const withIdMaps = vi.hoisted(() => vi.fn(() => ({})));
const withCounts = vi.hoisted(() => vi.fn(() => ({})));
vi.mock('../importProgress.ts', async importOriginal => {
  const real = await importOriginal<typeof import('../importProgress.ts')>();
  return {
    // The notes and their rule, as they are.
    API_KEYS_STRIPPED_NOTE: real.API_KEYS_STRIPPED_NOTE,
    FREE_PLAN_COPY_NOTE: real.FREE_PLAN_COPY_NOTE,
    MODULE_ORDER_WARNING: real.MODULE_ORDER_WARNING,
    isImportNote: real.isImportNote,
    quizzesLeftBehindNote: real.quizzesLeftBehindNote,
    applyPhaseUpdates: vi.fn(() => ({})),
    buildInitialProgress: vi.fn(() => ({})),
    buildSummaryParts: vi.fn(() => []),
    importFinishedAuditData: vi.fn(() => null),
    withCounts,
    withIdMaps,
  };
});

vi.mock('@classmoji/database', () => ({
  default: () => ({
    // The requester owns the source classroom.
    classroomMembership: {
      findMany: vi.fn().mockResolvedValue([{ role: 'OWNER', classroom_id: 'source-1' }]),
    },
    classroomSettings: { findUnique: (...a: unknown[]) => mocks.settingsFindUnique(...a) },
    repository: {
      findMany: vi.fn().mockResolvedValue([{ id: 'repo-1', template: null }, { id: 'repo-2' }]),
    },
    importJob: {
      create: (...a: unknown[]) => mocks.importJobCreate(...a),
      update: vi.fn().mockResolvedValue({}),
    },
  }),
}));

const { prepare, run, quizzesCopyable } = await import('../classroomImport.service.ts');
const { FREE_PLAN_COPY_NOTE } =
  await vi.importActual<typeof import('../importProgress.ts')>('../importProgress.ts');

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
    gitOrgLogin: 'example-org',
    target: { provider: 'GITHUB', organizationId: null },
    actor: { userId: 'user-1', role: 'OWNER', tool: 'web:classroom.import', impersonatedBy: null },
  });
};

/** The repository configs as the clone saw them, and as the job row stored them. */
const clonedConfigs = () => mocks.cloneModulesWithRelations.mock.calls[0]?.[1];
const storedJob = () =>
  (
    mocks.importJobCreate.mock.calls[0][0] as {
      data: { selections: { repositories: unknown; quizzes?: boolean }; warnings: string[] };
    }
  ).data;
const storedSelections = () => storedJob().selections;
const storedConfigs = () => storedSelections().repositories;

/** The repository copy brought `quizzes` quizzes along. */
const cloneWith = (quizzes: number) =>
  mocks.cloneModulesWithRelations.mockResolvedValue({
    repositories: [{ id: 'new-repo-1' }, { id: 'new-repo-2' }],
    assignments: [],
    quizzes: Array.from({ length: quizzes }, (_, i) => ({ id: `q-${i}` })),
    idMaps: { repositories: {}, quizzes: {}, modules: { 'src-mod-1': 'new-mod-1' } },
  });

const configSummary = (settingsNeedingPro: string[] = []) => ({
  settings_fields: settingsNeedingPro,
  settings_needing_pro: settingsNeedingPro,
  emoji_mappings: 0,
  letter_grade_mappings: 0,
  calendar_events: 0,
  calendar_event_ids: {},
  start_page_source_id: null,
});

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv('TRIGGER_SECRET_KEY', '');
  vi.stubEnv('TRIGGER_ACCESS_TOKEN', '');
  vi.spyOn(console, 'error').mockImplementation(() => {});
  mocks.runtimeConfigured.mockReturnValue(true);
  mocks.settingsFindUnique.mockResolvedValue({ quizzes_enabled: true });
  // A class on the Free plan unless a test says otherwise.
  mocks.proState.mockResolvedValue({ isPro: false });
  mocks.importClassroomConfig.mockResolvedValue(configSummary());
  cloneWith(0);
  mocks.copyQuizzesInNoModule.mockResolvedValue({ quizzes: 0, idMap: {} });
  mocks.copyImportLinks.mockResolvedValue({
    content_links: 0,
    placed_links: 0,
    calendar_links: 0,
    left_out: 0,
  });
  mocks.orderImportedModuleAssignments.mockResolvedValue({ modules: 0, assignments: 0 });
  mocks.importJobCreate.mockResolvedValue({ id: 'job-1' });
  mocks.loadImportSource.mockResolvedValue(null);
  mocks.quizzesModulesBring.mockResolvedValue(0);
});

describe('quizzesCopyable', () => {
  it('copies where the runtime is configured and quizzes are not switched off, on any plan', async () => {
    expect(await quizzesCopyable('new-classroom')).toBe(true);
    expect(mocks.settingsFindUnique).toHaveBeenCalledWith({
      where: { classroom_id: 'new-classroom' },
      select: { quizzes_enabled: true },
    });
    // The plan is never asked.
    expect(mocks.proState).not.toHaveBeenCalled();
  });

  it('does not copy where quizzes are switched off, or without the runtime', async () => {
    mocks.settingsFindUnique.mockResolvedValue({ quizzes_enabled: false });
    expect(await quizzesCopyable('new-classroom')).toBe(false);

    mocks.settingsFindUnique.mockClear();
    mocks.runtimeConfigured.mockReturnValue(false);
    expect(await quizzesCopyable('new-classroom')).toBe(false);
    expect(mocks.settingsFindUnique).not.toHaveBeenCalled();
  });
});

describe('classroom import: quizzes', () => {
  const CLEARED = [
    { id: 'repo-1', includeQuizzes: false },
    { id: 'repo-2', includeQuizzes: false },
  ];

  it('keeps the flags as asked on a class on the Free plan, in the clone and the job row', async () => {
    const result = await call();

    expect('error' in result).toBe(false);
    expect(clonedConfigs()).toEqual(REPOS);
    expect(storedConfigs()).toEqual(REPOS);
    expect(storedSelections().quizzes).toBe(true);
  });

  it('keeps them as asked on a Pro class too, as before', async () => {
    mocks.proState.mockResolvedValue({ isPro: true });

    await call();

    expect(clonedConfigs()).toEqual(REPOS);
    expect(storedConfigs()).toEqual(REPOS);
    expect(storedSelections().quizzes).toBe(true);
  });

  it('clears includeQuizzes where the new classroom switches quizzes off, in the clone and the job row', async () => {
    mocks.settingsFindUnique.mockResolvedValue({ quizzes_enabled: false });

    const result = await call();

    expect('error' in result).toBe(false);
    expect(clonedConfigs()).toEqual(CLEARED);
    expect(storedConfigs()).toEqual(CLEARED);
    expect(storedSelections().quizzes).toBe(false);
  });

  it('clears them where the quiz runtime is not configured', async () => {
    mocks.runtimeConfigured.mockReturnValue(false);

    await call();

    expect(clonedConfigs()).toEqual(CLEARED);
    expect(storedSelections().quizzes).toBe(false);
  });

  it('decides on the classroom it is handed, the one just created', async () => {
    await call();

    expect(mocks.settingsFindUnique).toHaveBeenCalledExactlyOnceWith({
      where: { classroom_id: 'new-classroom' },
      select: { quizzes_enabled: true },
    });
  });

  it('decides after the settings copy, so a copied quizzes switch counts', async () => {
    // The copy may carry `quizzes_enabled: false` from the source classroom;
    // asking before it had landed would read the new classroom's default.
    // `features` is the settings group that carries `quizzes_enabled`.
    await call(REPOS, { features: true });

    expect(mocks.importClassroomConfig).toHaveBeenCalledOnce();
    expect(mocks.importClassroomConfig.mock.calls[0][1]).toBe('new-classroom');
    expect(mocks.importClassroomConfig.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.settingsFindUnique.mock.invocationCallOrder[0]
    );
  });

  it('copies no quizzes when the lookup fails, and still finishes', async () => {
    mocks.settingsFindUnique.mockRejectedValue(new Error('db down'));

    const result = await call();

    expect('error' in result).toBe(false);
    expect((result as { successMessage?: string }).successMessage).toBeDefined();
    expect(clonedConfigs()).toEqual(CLEARED);
  });

  it('skips the lookup when no quizzes were asked for and no modules are copied', async () => {
    const plain = [{ id: 'repo-1', includeQuizzes: false }, { id: 'repo-2' }];

    await call(plain, {}, {});

    expect(mocks.settingsFindUnique).not.toHaveBeenCalled();
    expect(clonedConfigs()).toEqual(plain);
  });

  it('asks when the modules are copied, even with no quizzes asked of a repository', async () => {
    const plain = [{ id: 'repo-1', includeQuizzes: false }, { id: 'repo-2' }];

    await call(plain);

    expect(mocks.settingsFindUnique).toHaveBeenCalledOnce();
    // A repository's own choice stands; the answer is for the modules phase.
    expect(clonedConfigs()).toEqual(plain);
    expect(storedSelections().quizzes).toBe(true);
  });

  it('asks for a modules-only import too, and stores the answer for the modules phase', async () => {
    mocks.settingsFindUnique.mockResolvedValue({ quizzes_enabled: false });

    await call([]);

    expect(mocks.settingsFindUnique).toHaveBeenCalledOnce();
    expect(mocks.cloneModulesWithRelations).not.toHaveBeenCalled();
    expect(storedSelections().quizzes).toBe(false);
  });

  it('hands the modules the repository copy made to the modules phase', async () => {
    await call();

    expect(withIdMaps).toHaveBeenCalledWith(expect.anything(), {
      repositories: {},
      quizzes: {},
      modules: { 'src-mod-1': 'new-mod-1' },
      // No forms selected: none copied, none to place.
      forms: {},
      // No calendar selected: no events whose links the links phase copies.
      calendar_events: {},
    });
  });
});

describe('classroom import: quizzes in no module', () => {
  it('copies them wherever quizzes are copied, past the repository copy and its declined repositories', async () => {
    mocks.cloneModulesWithRelations.mockResolvedValue({
      repositories: [{ id: 'new-repo-1' }, { id: 'new-repo-2' }],
      assignments: [],
      quizzes: [{ id: 'q-new-1' }],
      idMaps: {
        repositories: { 'repo-1': 'new-repo-1', 'repo-2': 'new-repo-2' },
        quizzes: { 'q-src-1': 'q-new-1' },
        modules: {},
      },
    });
    mocks.copyQuizzesInNoModule.mockResolvedValue({ quizzes: 2, idMap: { loose: 'loose-new' } });

    await call();

    expect(mocks.copyQuizzesInNoModule).toHaveBeenCalledWith({
      sourceClassroomId: 'source-1',
      targetClassroomId: 'new-classroom',
      // repo-2 was picked without its quizzes: its quizzes stay behind, the
      // modules phase's rule (the job's repositories give it the same list).
      declinedRepositoryIds: ['repo-2'],
      repositoryCopies: { 'repo-1': 'new-repo-1', 'repo-2': 'new-repo-2' },
      alreadyCopied: { 'q-src-1': 'q-new-1' },
      stripDeadlines: true,
    });
    // In the quiz count, and in the map the links phase reads.
    const counts = (
      withCounts as unknown as { mock: { calls: Array<[unknown, { quizzes: number }]> } }
    ).mock.calls[0][1];
    expect(counts.quizzes).toBe(3);
    expect(withIdMaps).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ quizzes: { 'q-src-1': 'q-new-1', loose: 'loose-new' } })
    );
  });

  it('when the repository copy failed, still leaves out only the declined repositories, with no copies', async () => {
    mocks.cloneModulesWithRelations.mockRejectedValue(new Error('transaction failed'));

    await call();

    expect(mocks.copyQuizzesInNoModule).toHaveBeenCalledWith(
      expect.objectContaining({
        declinedRepositoryIds: ['repo-2'],
        repositoryCopies: {},
        alreadyCopied: {},
      })
    );
  });

  it('declines the same repositories the modules phase reads from the job', async () => {
    await call();
    const declined = (
      mocks.copyQuizzesInNoModule.mock.calls[0][0] as { declinedRepositoryIds: string[] }
    ).declinedRepositoryIds;
    const jobRepositories = storedConfigs() as Array<{ id: string; includeQuizzes?: boolean }>;
    // The task's own expression (`importModulesTask`).
    expect(declined).toEqual(jobRepositories.filter(r => r.includeQuizzes !== true).map(r => r.id));
  });

  it('copies none where quizzes are not copied', async () => {
    mocks.settingsFindUnique.mockResolvedValue({ quizzes_enabled: false });
    await call();
    expect(mocks.copyQuizzesInNoModule).not.toHaveBeenCalled();
  });

  it('copies none when neither a repository with quizzes nor the modules are asked for', async () => {
    await call([{ id: 'repo-1', includeQuizzes: false }], {}, {});
    expect(mocks.copyQuizzesInNoModule).not.toHaveBeenCalled();
  });

  it('notes them on a class on the Free plan, as any copied quiz', async () => {
    mocks.copyQuizzesInNoModule.mockResolvedValue({ quizzes: 1, idMap: { loose: 'loose-new' } });
    const result = (await call()) as { importWarnings: string[] };
    expect(result.importWarnings.filter(w => w === FREE_PLAN_COPY_NOTE)).toHaveLength(1);
  });
});

describe('classroom import: links', () => {
  it('copies the links of what it made even when the background run has a links phase', async () => {
    // A run on a worker older than that phase never copies them.
    mocks.importClassroomConfig.mockResolvedValue({
      ...configSummary(),
      calendar_events: 1,
      calendar_event_ids: { 'ev-src': 'ev-new' },
    });
    mocks.copyImportLinks.mockResolvedValue({
      content_links: 0,
      placed_links: 0,
      calendar_links: 2,
      left_out: 1,
    });

    await call(REPOS, { calendar: true });

    expect(mocks.copyImportLinks).toHaveBeenCalledTimes(1);
    expect(mocks.copyImportLinks.mock.calls[0][0]).toMatchObject({
      idMaps: { calendar_events: { 'ev-src': 'ev-new' } },
    });
    // Seeded on the job; the links phase's own counts replace them.
    expect(withCounts).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ content_links: 0, calendar_links: 2 })
    );
  });

  describe('a failed link copy is warned only when nothing will copy the links again', () => {
    const warnings = async (...args: Parameters<typeof call>) =>
      ((await call(...args)) as { importWarnings: string[] }).importWarnings;

    beforeEach(() => {
      mocks.copyImportLinks.mockRejectedValue(new Error('db down'));
    });

    it('not warned when the job with its links phase was started', async () => {
      vi.stubEnv('TRIGGER_SECRET_KEY', 'tr_dev_test');
      mocks.trigger.mockResolvedValue({ id: 'run-1' });
      expect(await warnings()).not.toContain('link copy failed');
      expect(mocks.trigger).toHaveBeenCalledTimes(1);
    });

    it('not warned when the request ends that job FAILED (no worker): a Retry redoes the copy', async () => {
      // beforeEach leaves TRIGGER_SECRET_KEY empty.
      expect(await warnings()).not.toContain('link copy failed');
      expect(mocks.importJobCreate).toHaveBeenCalledTimes(1);
      expect(storedJob().warnings).not.toContain('link copy failed');
    });

    it('not warned when the hand-off throws: the job ends FAILED, and a Retry redoes it', async () => {
      vi.stubEnv('TRIGGER_SECRET_KEY', 'tr_dev_test');
      mocks.trigger.mockRejectedValue(new Error('trigger down'));
      const result = await warnings();
      expect(result).not.toContain('link copy failed');
      expect(result).toContain('could not start the background import');
    });

    it('warned when a links phase was planned but no job could be made', async () => {
      mocks.importJobCreate.mockRejectedValue(new Error('db down'));
      const result = await warnings();
      expect(result.filter(w => w === 'link copy failed')).toHaveLength(1);
    });

    it('a failed ordering too: warned when no job could be made, not when one was', async () => {
      const ORDER_WARNING =
        "Some modules' assignments could not be put in the source class's order.";
      mocks.copyImportLinks.mockResolvedValue({
        content_links: 0,
        placed_links: 0,
        calendar_links: 0,
        left_out: 0,
      });
      mocks.orderImportedModuleAssignments.mockRejectedValue(new Error('db down'));

      // A links phase planned, a job made (ended FAILED here: no worker):
      // a Retry runs that phase, which orders them.
      const withJob = await warnings();
      expect(withJob).not.toContain(ORDER_WARNING);

      // A links phase planned, no job made: nothing will order them.
      mocks.importJobCreate.mockRejectedValue(new Error('db down'));
      const noJob = await warnings();
      expect(noJob.filter(w => w === ORDER_WARNING)).toHaveLength(1);
    });

    it('warned, once, when no links phase is planned (no job for the background)', async () => {
      const result = await warnings([{ id: 'repo-1' }], { calendar: true }, {});
      expect(result.filter(w => w === 'link copy failed')).toHaveLength(1);
      expect(mocks.importJobCreate).not.toHaveBeenCalled();
    });
  });

  it('copies the links of what this request made when no background run copies content', async () => {
    mocks.importClassroomConfig.mockResolvedValue({
      ...configSummary(),
      calendar_events: 1,
      calendar_event_ids: { 'ev-src': 'ev-new' },
    });
    mocks.copyImportLinks.mockResolvedValue({
      content_links: 0,
      placed_links: 0,
      calendar_links: 2,
      left_out: 1,
    });

    await call([{ id: 'repo-1', includeQuizzes: false }], { calendar: true }, {});

    expect(mocks.copyImportLinks).toHaveBeenCalledWith({
      sourceClassroomId: 'source-1',
      targetClassroomId: 'new-classroom',
      idMaps: {
        repositories: {},
        quizzes: {},
        forms: {},
        calendar_events: { 'ev-src': 'ev-new' },
      },
    });
  });
});

describe("classroom import: each module's assignment order", () => {
  it('orders the modules this request filled, with or without a links phase after it', async () => {
    // Without one (no content), and with one (modules): the request is the
    // backstop for a job whose links phase never runs.
    const contents: Array<Record<string, boolean>> = [{}, { modules: true }];
    for (const content of contents) {
      mocks.orderImportedModuleAssignments.mockClear();
      await call(REPOS, {}, content);
      expect(mocks.orderImportedModuleAssignments).toHaveBeenCalledExactlyOnceWith({
        sourceClassroomId: 'source-1',
        targetClassroomId: 'new-classroom',
        idMaps: {
          modules: { 'src-mod-1': 'new-mod-1' },
          repositories: {},
          quizzes: {},
          forms: {},
        },
      });
    }
  });

  it('after the links; a failure warns when no links phase is planned', async () => {
    const calls: string[] = [];
    mocks.copyImportLinks.mockImplementationOnce(async () => {
      calls.push('links');
      return { content_links: 0, placed_links: 0, calendar_links: 0, left_out: 0 };
    });
    mocks.orderImportedModuleAssignments.mockImplementationOnce(async () => {
      calls.push('order');
      throw new Error('db down');
    });

    const result = (await call([{ id: 'repo-1' }], { calendar: true }, {})) as {
      importWarnings: string[];
      successMessage: string;
    };

    expect(calls).toEqual(['links', 'order']);
    expect(result.importWarnings).toEqual([
      "Some modules' assignments could not be put in the source class's order.",
    ]);
    expect(result.successMessage).toMatch(/^Classroom created/);
  });

  it('a failure does not warn when a links phase is planned: that phase orders them', async () => {
    mocks.orderImportedModuleAssignments.mockRejectedValueOnce(new Error('db down'));
    const result = (await call(REPOS, {}, { modules: true })) as { importWarnings: string[] };
    expect(result.importWarnings).not.toContain(
      "Some modules' assignments could not be put in the source class's order."
    );
  });
});

describe('classroom import: the Free-plan note', () => {
  const notesIn = (warnings: string[]) => warnings.filter(w => w === FREE_PLAN_COPY_NOTE);

  it('notes quizzes copied onto a class on the Free plan, once, on the job and the success line', async () => {
    cloneWith(3);

    const result = (await call()) as { successMessage: string; importWarnings: string[] };

    expect(mocks.proState).toHaveBeenCalledWith('new-classroom');
    expect(notesIn(result.importWarnings)).toHaveLength(1);
    expect(notesIn(storedJob().warnings)).toHaveLength(1);
    expect(result.successMessage).toContain(FREE_PLAN_COPY_NOTE);
    // A note, not a skipped item: with no worker configured here, the one
    // item counted is the background import that could not start.
    expect(result.importWarnings).toHaveLength(2);
    expect(result.successMessage).toMatch(/\(1 item skipped/);
  });

  it('notes the Ask Moji switch copied on, with no quizzes at all', async () => {
    mocks.importClassroomConfig.mockResolvedValue(configSummary(['syllabus_bot_enabled']));

    const result = (await call([], { features: true }, {})) as {
      successMessage: string;
      importWarnings: string[];
      importJobId: string | null;
    };

    // A config-only import writes no job: the success line is where it is said.
    expect(result.importJobId).toBeNull();
    expect(result.importWarnings).toEqual([FREE_PLAN_COPY_NOTE]);
    expect(result.successMessage).toContain(FREE_PLAN_COPY_NOTE);
    expect(result.successMessage).not.toMatch(/skipped/);
  });

  it('says nothing on a Pro class, whatever was copied', async () => {
    mocks.proState.mockResolvedValue({ isPro: true });
    cloneWith(3);
    mocks.importClassroomConfig.mockResolvedValue(configSummary(['syllabus_bot_enabled']));

    const result = (await call(REPOS, { features: true })) as {
      successMessage: string;
      importWarnings: string[];
    };

    expect(result.importWarnings).not.toContain(FREE_PLAN_COPY_NOTE);
    expect(storedJob().warnings).not.toContain(FREE_PLAN_COPY_NOTE);
    expect(result.successMessage).not.toContain(FREE_PLAN_COPY_NOTE);
  });

  it('says nothing, and asks no plan, when nothing this request copied needs Pro', async () => {
    const result = (await call()) as { importWarnings: string[] };

    expect(mocks.proState).not.toHaveBeenCalled();
    expect(result.importWarnings).not.toContain(FREE_PLAN_COPY_NOTE);
  });

  it('a failed plan lookup adds no note and the import still finishes', async () => {
    cloneWith(2);
    mocks.proState.mockRejectedValue(new Error('db down'));

    const result = (await call()) as { successMessage?: string; importWarnings: string[] };

    expect(result.successMessage).toBeDefined();
    expect(result.importWarnings).not.toContain(FREE_PLAN_COPY_NOTE);
  });
});

describe('the quizzes-left note of a committed import: what was asked, and what was copied', () => {
  // repo-1: three quizzes (one in no module); repo-2: two, both placed; on no
  // repository, one in no module and one placed. Seven in all.
  const SOURCE = {
    quizzes_enabled: true,
    repositories: [
      { id: 'repo-1', _count: { quizzes: 3 }, quizzes_in_no_module: 1 },
      { id: 'repo-2', _count: { quizzes: 2 }, quizzes_in_no_module: 0 },
    ],
    quizzes_in_no_module: 1,
    placed_quizzes_without_repository: 1,
  };
  const warningsOf = async (
    config: Record<string, boolean> = {},
    source: Record<string, unknown> = SOURCE
  ) => {
    mocks.loadImportSource.mockResolvedValue(source);
    const result = await call(REPOS, config);
    return (result as { importWarnings: string[] }).importWarnings;
  };
  // repo-2 picked without its quizzes: its two stay, whatever happens.
  const REPO_2 = '2 on repositories picked without their quizzes (include their quizzes)';

  it('names those the selection leaves behind, from the source read for it', async () => {
    expect(await warningsOf()).toContain(`Quizzes not copied: 2 of the source's 7: ${REPO_2}.`);
    expect(mocks.loadImportSource).toHaveBeenCalledWith('user-1', 'source-1');
  });

  it('a copy that could not tell whether the class takes quizzes: "could not be copied", never "picked without"', async () => {
    mocks.settingsFindUnique.mockRejectedValue(new Error('database down'));
    // repo-1's three, and the two on no repository (modules on), were asked for.
    expect(await warningsOf()).toContain(
      `Quizzes not copied: 7 of the source's 7: 5 that could not be copied; ${REPO_2}.`
    );
  });

  it('the new class with quizzes off, not by the copied switch: says so', async () => {
    mocks.settingsFindUnique.mockResolvedValue({ quizzes_enabled: false });
    expect(await warningsOf()).toContain(
      `Quizzes not copied: 7 of the source's 7: 5 because this class has quizzes switched off; ${REPO_2}.`
    );
  });

  it("the source's switch, off, copied with its feature settings: the plan's clause", async () => {
    mocks.importClassroomConfig.mockResolvedValue({
      ...configSummary(),
      settings_fields: ['quizzes_enabled'],
    });
    mocks.settingsFindUnique.mockResolvedValue({ quizzes_enabled: false });
    expect(await warningsOf({ features: true }, { ...SOURCE, quizzes_enabled: false })).toContain(
      "Quizzes not copied: 7 of the source's 7: 5 kept off by the source's quizzes switch " +
        '(leave out its feature and appearance settings); 2 on repositories picked without ' +
        'their quizzes (also include their quizzes).'
    );
  });

  it("nothing asks for quizzes and the source's switch is copied off: the plan's note, switch and all", async () => {
    // Every picked repository without its quizzes, the modules off, the
    // feature settings copied, the source's quizzes off.
    const source = { ...SOURCE, quizzes_enabled: false };
    const repositories = [
      { id: 'repo-1', includeQuizzes: false },
      { id: 'repo-2', includeQuizzes: false },
    ];
    mocks.loadImportSource.mockResolvedValue(source);
    mocks.importClassroomConfig.mockResolvedValue({
      ...configSummary(),
      settings_fields: ['quizzes_enabled'],
    });
    const result = (await call(repositories, { features: true }, {})) as {
      importWarnings: string[];
    };
    const { importPlanLines } = await import('../importPlanLines.ts');
    const plan = importPlanLines({
      source,
      selectedModules: new Map(repositories.map(r => [r.id, { includeQuizzes: r.includeQuizzes }])),
      quizzesOffered: true,
      backgroundAvailable: false,
      featuresSelected: true,
      modulesSelected: false,
      duplicateTemplates: false,
      pagesSelected: false,
      lexiconSelected: false,
      sourceOrg: null,
      targetOrg: { provider: 'GITHUB', login: 'example-org' },
    }).quizzesLeft;
    // Not vacuous: the plan names the switch, and says "also" for the rest.
    expect(plan).toMatch(/^Quizzes not copied: 7 of the source's 7: quizzes are off in the source/);
    expect(plan).toContain('(also include their quizzes)');
    expect(result.importWarnings.filter(w => w.startsWith('Quizzes not copied: '))).toEqual([plan]);
  });

  it('a settings copy that failed leaves the class on: the quizzes came, and no switch is named', async () => {
    mocks.importClassroomConfig.mockRejectedValue(new Error('settings write failed'));
    const warnings = await warningsOf({ features: true }, { ...SOURCE, quizzes_enabled: false });
    expect(warnings).toContain(`Quizzes not copied: 2 of the source's 7: ${REPO_2}.`);
    expect(JSON.stringify(warnings)).not.toContain('quizzes switch');
  });
});

describe("the create's message: the quizzes the modules bring, only when they will run", () => {
  const messageOf = async () => ((await call()) as { successMessage: string }).successMessage;

  beforeEach(() => {
    // repo-1 copied with one quiz; the modules would bring two more.
    cloneWith(1);
    mocks.quizzesModulesBring.mockResolvedValue(2);
  });

  it('says so when the job is handed to the background', async () => {
    vi.stubEnv('TRIGGER_SECRET_KEY', 'tr_dev_test');
    mocks.trigger.mockResolvedValue({ id: 'run_1' });
    expect(await messageOf()).toContain('The modules bring 2 more quizzes.');
  });

  it('says nothing of them when the hand-off fails, or no background runs here', async () => {
    vi.stubEnv('TRIGGER_SECRET_KEY', 'tr_dev_test');
    mocks.trigger.mockRejectedValue(new Error('trigger down'));
    expect(await messageOf()).not.toContain('modules bring');
    // beforeEach leaves TRIGGER_SECRET_KEY empty: the job fails at once.
    vi.stubEnv('TRIGGER_SECRET_KEY', '');
    mocks.trigger.mockReset();
    expect(await messageOf()).not.toContain('modules bring');
  });
});
