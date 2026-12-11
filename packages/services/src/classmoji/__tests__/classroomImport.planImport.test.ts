import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * `classroomImport.planImport` without a database: what an import `prepare`
 * checked would copy, from the source read for the caller (stubbed here; the
 * read and its scoping are `classroomCreateOptions`' own tests, and the counts
 * against a real import are `classroomImport.planMatchesCopy.integration`).
 */

const mocks = vi.hoisted(() => ({
  loadImportSource: vi.fn(),
  quizRuntime: vi.fn(),
  triggerConfigured: vi.fn(),
  assignmentFindMany: vi.fn(),
  mediaCount: vi.fn(),
  sourceSettings: vi.fn(),
  latestSubscription: vi.fn(),
}));

vi.mock('@classmoji/database', () => ({
  default: () => ({
    assignment: { findMany: (...a: unknown[]) => mocks.assignmentFindMany(...a) },
    mediaObject: { count: (...a: unknown[]) => mocks.mediaCount(...a) },
    classroomSettings: { findUnique: (...a: unknown[]) => mocks.sourceSettings(...a) },
    subscription: { findFirst: (...a: unknown[]) => mocks.latestSubscription(...a) },
  }),
}));
vi.mock('@trigger.dev/sdk', () => ({ tasks: { trigger: vi.fn() } }));
vi.mock('../classroomCreateOptions.service.ts', () => ({
  loadImportSource: (...a: unknown[]) => mocks.loadImportSource(...a),
}));
vi.mock('../entitlement.service.ts', async importOriginal => ({
  ...(await importOriginal<typeof import('../entitlement.service.ts')>()),
  isQuizRuntimeConfigured: () => mocks.quizRuntime(),
}));
vi.mock('../../helper/triggerConfig.ts', () => ({
  isTriggerConfigured: () => mocks.triggerConfigured(),
}));

const { planImport, REPOSITORIES_OUTSIDE_SOURCE_WARNING: OUTSIDE } =
  await import('../classroomImport.service.ts');
const { TEMPLATE_COPY_PLAN_NOTE } = await import('@classmoji/utils/import-templates');
const {
  FREE_PLAN_COPY_NOTE,
  LEXICON_LEFT_NOTE,
  SOURCE_SETTINGS_MISSING_NOTE,
  quizzesLeftBehindNote,
} = await import('../importProgress.ts');
const { projectTemplateNote } = await import('@classmoji/utils');

/**
 * The quizzes-left notes of the fixture's requests (seven quizzes in the
 * source): the default one leaves hw2's two, picked without them; with the
 * modules off, the placed one on no repository too; hw1 alone without its
 * quizzes, hw1's three.
 */
const LEFT = quizzesLeftBehindNote({
  total: 7,
  ofRepositoriesWithout: 2,
  placed: 0,
  inNoModule: 0,
});
const LEFT_WITHOUT_MODULES = quizzesLeftBehindNote({
  total: 7,
  ofRepositoriesWithout: 2,
  placed: 1,
  inNoModule: 0,
});
const LEFT_HW1 = quizzesLeftBehindNote({
  total: 7,
  ofRepositoriesWithout: 3,
  placed: 0,
  inNoModule: 0,
});

type State = Parameters<typeof planImport>[0];
type Target = Parameters<typeof planImport>[2];

/** The new classroom: a Github organization other than the source's. */
const OTHER_ORG: Target = { provider: 'GITHUB', organizationId: 'org-y', login: 'other' };

const state = (over: Partial<State> = {}): State => ({
  preparedFor: 'user-a',
  sourceClassroomId: 'class-x',
  configSelections: { grading: true, gradeScales: true, calendar: true, features: false },
  contentSelections: { pages: true, slides: true, modules: true, forms: true },
  anyConfigSelected: true,
  requestedRepos: [
    { id: 'repo-2', includeQuizzes: false },
    { id: 'outside', includeQuizzes: true },
    { id: 'repo-1', includeQuizzes: true },
  ],
  importRequested: true,
  importWarnings: ['a note'],
  unreachableSourceOrg: null,
  githubUnavailableNote: null,
  ...over,
});

/** A source as `loadImportSource` reads it. */
const SOURCE = {
  id: 'class-x',
  slug: 'cs1',
  name: 'CS 1',
  git_organization: { id: 'org-x', login: 'school', provider: 'GITHUB' },
  quizzes_enabled: true,
  repositories: [
    {
      id: 'repo-1',
      title: 'hw1',
      template: 'school/hw1',
      type: 'INDIVIDUAL',
      _count: { assignments: 2, quizzes: 3 },
      quizzes_in_no_module: 1,
      has_project_template: false,
    },
    {
      id: 'repo-2',
      title: 'hw2',
      template: 'school/hw2',
      type: 'GROUP',
      _count: { assignments: 1, quizzes: 2 },
      quizzes_in_no_module: 2,
      has_project_template: false,
    },
  ],
  _count: {
    pages: 4,
    slides: 5,
    modules: 6,
    forms: 7,
    calendar_events: 8,
    emoji_mappings: 9,
    letter_grade_mappings: 10,
  },
  quizzes_in_no_module: 1,
  placed_quizzes_without_repository: 1,
  is_owner: true,
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.loadImportSource.mockResolvedValue(SOURCE);
  mocks.quizRuntime.mockReturnValue(true);
  mocks.triggerConfigured.mockReturnValue(true);
  // The source modules holding an assignment the request copies.
  mocks.assignmentFindMany.mockResolvedValue([{ module_id: 'm1' }, { module_id: 'm2' }]);
  // The source's media library.
  mocks.mediaCount.mockResolvedValue(12);
  // The creator is on Pro unless a test says otherwise: no Free-plan note.
  mocks.latestSubscription.mockResolvedValue({ tier: 'PRO', ends_at: null });
  mocks.sourceSettings.mockResolvedValue({ syllabus_bot_enabled: false });
});

const planOf = async (s: State, target: Target = OTHER_ORG) => {
  const planned = await planImport(s, s.preparedFor, target);
  if ('error' in planned || !planned.plan) throw new Error('expected a plan');
  return planned.plan;
};

describe('planImport', () => {
  it('plans nothing, reading nothing, when no import was asked for', async () => {
    expect(await planImport(state({ importRequested: false }), 'user-a', OTHER_ORG)).toEqual({
      plan: null,
    });
    expect(mocks.loadImportSource).not.toHaveBeenCalled();
  });

  it('throws for a state checked for another user, before reading anything', async () => {
    await expect(planImport(state(), 'user-b', OTHER_ORG)).rejects.toThrow(
      'classroomImport.planImport: the state was prepared for another user'
    );
    expect(mocks.loadImportSource).not.toHaveBeenCalled();
  });

  it("reads the state's source for the caller, and refuses one they may not import from", async () => {
    mocks.loadImportSource.mockResolvedValue(null);
    expect(await planImport(state(), 'user-a', OTHER_ORG)).toEqual({
      error: 'You must own or teach the source classroom to import from it',
    });
    expect(mocks.loadImportSource).toHaveBeenCalledExactlyOnceWith('user-a', 'class-x');
  });

  it('keeps the requested repositories of the source, in order, and counts the others', async () => {
    const plan = await planOf(state());
    expect(plan.repositories).toEqual([
      { id: 'repo-2', title: 'hw2', quizzes: false },
      { id: 'repo-1', title: 'hw1', quizzes: true },
    ]);
    expect(plan.repositoriesOutsideSource).toBe(1);
    expect(plan.source).toEqual({
      id: 'class-x',
      slug: 'cs1',
      name: 'CS 1',
      organization: 'school',
    });
    // 'outside' is not the source's: skipped, as the commit says.
    expect(plan.warnings).toEqual(['a note', OUTSIDE, LEFT]);
  });

  it('counts each kind from the source under its switch', async () => {
    const plan = await planOf(state());
    expect(plan.counts).toMatchObject({
      repositories: 2,
      repositoryAssignments: 3,
      forms: 7,
      pages: 4,
      slides: 5,
      mediaFiles: 12,
      modules: 6,
      calendarEvents: 8,
      gradeMappings: 19,
      // repo-1 with its quizzes (3); repo-2 picked without them, none of its
      // own; on no repository, 1 in no module and 1 placed (the modules).
      quizzes: 3 + 1 + 1,
    });
    const off = await planOf(
      state({ configSelections: {}, contentSelections: {}, requestedRepos: [] })
    );
    expect(off.counts).toMatchObject({
      repositories: 0,
      forms: 0,
      pages: 0,
      slides: 0,
      mediaFiles: 0,
      modules: 0,
      calendarEvents: 0,
      gradeMappings: 0,
      quizzes: 0,
    });
  });

  it('brings no quizzes where quizzes are not offered, or the copied switch turns them off', async () => {
    mocks.quizRuntime.mockReturnValue(false);
    let plan = await planOf(state());
    expect(plan.repositories.map(r => r.quizzes)).toEqual([false, false]);
    expect(plan.counts.quizzes).toBe(0);

    mocks.quizRuntime.mockReturnValue(true);
    mocks.loadImportSource.mockResolvedValue({ ...SOURCE, quizzes_enabled: false });
    plan = await planOf(state({ configSelections: { features: true } }));
    expect(plan.counts.quizzes).toBe(0);
  });

  it('promises nothing the background copies where it cannot run, and says why', async () => {
    mocks.triggerConfigured.mockReturnValue(false);
    const plan = await planOf(state());
    expect(plan).toMatchObject({ runsInBackground: true, backgroundAvailable: false });
    expect(plan.counts).toMatchObject({
      pages: 0,
      slides: 0,
      mediaFiles: 0,
      // Not the source's 6: only those the request's copies place into.
      modules: 2,
      // repo-1 with its quizzes, and the one in no module on no repository;
      // the placed one on no repository came only with the modules.
      quizzes: 3 + 1,
      // In the request: unchanged.
      repositories: 2,
      forms: 7,
      calendarEvents: 8,
      gradeMappings: 19,
    });
    expect(plan.warnings).toEqual([
      'a note',
      OUTSIDE,
      // By the Modules switch as chosen: the background's own note says why
      // the placed quizzes do not come.
      LEFT,
      'background import service unavailable — import not started',
    ]);
  });

  it('adds no background note when nothing runs in the background', async () => {
    mocks.triggerConfigured.mockReturnValue(false);
    const plan = await planOf(state({ contentSelections: { forms: true } }));
    expect(plan).toMatchObject({
      runsInBackground: false,
      warnings: ['a note', OUTSIDE, LEFT_WITHOUT_MODULES],
    });
  });

  it('without the Modules switch, counts the modules the request places assignments in', async () => {
    const plan = await planOf(state({ contentSelections: { forms: true } }));
    expect(plan.counts.modules).toBe(2);
    // One read, in the source: the picked repositories' assignments, the placed
    // quizzes of the one picked with its quizzes, and the forms' assignments.
    expect(mocks.assignmentFindMany).toHaveBeenCalledExactlyOnceWith({
      where: {
        module: { classroom_id: 'class-x' },
        OR: [
          { repository_id: { in: ['repo-2', 'repo-1'] } },
          { quiz: { repository_id: { in: ['repo-1'] } } },
          { form: { classroom_id: 'class-x' } },
        ],
      },
      distinct: ['module_id'],
      select: { module_id: true },
    });
  });

  it('with the Modules switch, the source modules, and reads nothing more', async () => {
    expect((await planOf(state())).counts.modules).toBe(6);
    expect(mocks.assignmentFindMany).not.toHaveBeenCalled();
  });

  it('places nothing, and reads nothing, with no repository and no forms', async () => {
    const plan = await planOf(state({ requestedRepos: [], contentSelections: { pages: true } }));
    expect(plan.counts.modules).toBe(0);
    expect(mocks.assignmentFindMany).not.toHaveBeenCalled();
  });

  it("reports only the parser's switch names, each as a boolean", async () => {
    const plan = await planOf(
      state({
        configSelections: { grading: true, settings: true, apiKeys: 1 as never },
        contentSelections: { pages: true, bogus: true, forms: false },
      })
    );
    expect(plan.settings).toEqual({ grading: true, apiKeys: false });
    expect(plan.content).toEqual({ pages: true, forms: false });
  });

  it("counts the source's media library with its pages or decks, by the copy's own rule", async () => {
    expect((await planOf(state())).counts.mediaFiles).toBe(12);
    expect(mocks.mediaCount).toHaveBeenCalledExactlyOnceWith({
      where: { classroom_id: 'class-x', status: 'READY', deleted_at: null },
    });
    mocks.mediaCount.mockClear();
    expect((await planOf(state({ contentSelections: { slides: true } }))).counts.mediaFiles).toBe(
      12
    );
  });

  it('counts no media library without pages or decks, and reads nothing for it', async () => {
    const plan = await planOf(state({ contentSelections: { modules: true, forms: true } }));
    expect(plan.counts.mediaFiles).toBe(0);
    expect(mocks.mediaCount).not.toHaveBeenCalled();
  });

  it('counts no media library where the background cannot run, and says why', async () => {
    mocks.triggerConfigured.mockReturnValue(false);
    const plan = await planOf(state());
    expect(plan.counts.mediaFiles).toBe(0);
    expect(plan.warnings).toContain('background import service unavailable — import not started');
    expect(mocks.mediaCount).not.toHaveBeenCalled();
  });
});

describe('planImport: the lexicon', () => {
  /** The source with these counts in place of the fixture's. */
  const withCounts = (counts: { pages?: number; lexicon_terms?: number }) =>
    mocks.loadImportSource.mockResolvedValue({
      ...SOURCE,
      _count: { ...SOURCE._count, lexicon_terms: 0, ...counts },
    });
  /** Settings only, with the Lexicon switch as given: nothing else runs in the background. */
  const settingsOnly = (lexicon: boolean) =>
    state({ requestedRepos: [], contentSelections: { lexicon } });

  it('runs nothing in the background for a source with no terms, the switch on', async () => {
    withCounts({ lexicon_terms: 0 });
    const plan = await planOf(settingsOnly(true));
    expect(plan.runsInBackground).toBe(false);
    expect(plan.counts.lexiconTerms).toBe(0);
  });

  it('runs the lexicon in the background for a source with terms, and counts them', async () => {
    withCounts({ lexicon_terms: 3 });
    const plan = await planOf(settingsOnly(true));
    expect(plan.runsInBackground).toBe(true);
    expect(plan.counts.lexiconTerms).toBe(3);
    // Switched off: nothing runs.
    expect((await planOf(settingsOnly(false))).runsInBackground).toBe(false);
  });

  it('says the term marks are lost only when pages are copied without the lexicon', async () => {
    withCounts({ lexicon_terms: 3, pages: 4 });
    const pagesOnly = (lexicon: boolean) =>
      state({ requestedRepos: [], contentSelections: { pages: true, lexicon } });
    expect((await planOf(pagesOnly(false))).warnings).toContain(LEXICON_LEFT_NOTE);
    expect((await planOf(pagesOnly(true))).warnings).not.toContain(LEXICON_LEFT_NOTE);
  });

  it('gives no lexicon note for a source with terms and no pages, the Pages switch on', async () => {
    withCounts({ lexicon_terms: 3, pages: 0 });
    const plan = await planOf(
      state({ requestedRepos: [], contentSelections: { pages: true, lexicon: false } })
    );
    expect(plan.warnings).not.toContain(LEXICON_LEFT_NOTE);
  });

  it('gives no lexicon note for a source with pages and no terms', async () => {
    withCounts({ lexicon_terms: 0, pages: 4 });
    const plan = await planOf(
      state({ requestedRepos: [], contentSelections: { pages: true, lexicon: false } })
    );
    expect(plan.warnings).not.toContain(LEXICON_LEFT_NOTE);
  });
});

describe('planImport: the Free-plan note', () => {
  const NOTE = FREE_PLAN_COPY_NOTE;
  /** A request that copies nothing needing Pro: settings and calendar, no quizzes or forms. */
  const plain = (over: Partial<State> = {}) =>
    state({
      configSelections: { grading: true, calendar: true, features: false },
      contentSelections: { pages: false, slides: false, modules: false, forms: false },
      requestedRepos: [{ id: 'repo-2', includeQuizzes: false }],
      ...over,
    });

  it('comes first in the warnings for a Free creator when quizzes or forms are copied', async () => {
    mocks.latestSubscription.mockResolvedValue({ tier: 'FREE', ends_at: null });
    expect((await planOf(state())).warnings[0]).toBe(NOTE);
    expect((await planOf(plain({ contentSelections: { forms: true } }))).warnings[0]).toBe(NOTE);
  });

  it('comes for the Ask Moji switch copied on, and for the media library', async () => {
    mocks.latestSubscription.mockResolvedValue(null);
    mocks.sourceSettings.mockResolvedValue({ syllabus_bot_enabled: true });
    expect((await planOf(plain({ configSelections: { features: true } }))).warnings).toContain(
      NOTE
    );
    mocks.sourceSettings.mockResolvedValue({ syllabus_bot_enabled: false });
    expect((await planOf(plain({ contentSelections: { pages: true } }))).warnings).toContain(NOTE);
  });

  it('is left out when nothing copied needs Pro, or the creator is on Pro', async () => {
    mocks.latestSubscription.mockResolvedValue({ tier: 'FREE', ends_at: null });
    expect((await planOf(plain())).warnings).not.toContain(NOTE);
    mocks.latestSubscription.mockResolvedValue({ tier: 'PRO', ends_at: null });
    expect((await planOf(state())).warnings).not.toContain(NOTE);
    // A Pro row that has ended is the Free plan.
    mocks.latestSubscription.mockResolvedValue({ tier: 'PRO', ends_at: new Date(1) });
    expect((await planOf(state())).warnings[0]).toBe(NOTE);
  });
});

describe('planImport: a source with no settings row', () => {
  it('says no settings are copied when a settings group is asked for, and still counts the rest', async () => {
    mocks.sourceSettings.mockResolvedValue(null);
    const plan = await planOf(
      state({ configSelections: { grading: true, gradeScales: true, calendar: true } })
    );
    expect(plan.warnings).toEqual(['a note', SOURCE_SETTINGS_MISSING_NOTE, OUTSIDE, LEFT]);
    expect(plan.counts).toMatchObject({ gradeMappings: 19, calendarEvents: 8 });
  });

  it('reads no settings row when no settings group is asked for', async () => {
    mocks.sourceSettings.mockResolvedValue(null);
    const plan = await planOf(state({ configSelections: { gradeScales: true, calendar: true } }));
    expect(mocks.sourceSettings).not.toHaveBeenCalled();
    expect(plan.warnings).not.toContain(SOURCE_SETTINGS_MISSING_NOTE);
  });
});

describe('planImport: a failed plan lookup', () => {
  it('adds no Free-plan note and still answers the plan, as the commit does', async () => {
    mocks.latestSubscription.mockRejectedValue(new Error('database down'));
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const plan = await planOf(state());
    expect(plan.warnings).not.toContain(FREE_PLAN_COPY_NOTE);
  });
});

describe('planImport: a copied Github Project template', () => {
  /** The source with hw2 (a team repository) set up with a project template. */
  const withTemplate = (title = 'hw2') => ({
    ...SOURCE,
    repositories: SOURCE.repositories.map(r =>
      r.id === 'repo-2' ? { ...r, title, has_project_template: true } : r
    ),
  });

  it("names the repository, under its copy's title, when the new class is in another Github organization", async () => {
    mocks.loadImportSource.mockResolvedValue(withTemplate('Team Project!'));
    const plan = await planOf(state());
    expect(plan.warnings).toEqual(['a note', OUTSIDE, projectTemplateNote(['team-project']), LEFT]);
  });

  it('says nothing about an individual repository with a template: only teams get boards', async () => {
    // hw1 (INDIVIDUAL) holds a template too; only hw2 (GROUP) is named.
    mocks.loadImportSource.mockResolvedValue({
      ...SOURCE,
      repositories: SOURCE.repositories.map(r => ({ ...r, has_project_template: true })),
    });
    expect((await planOf(state())).warnings).toEqual([
      'a note',
      OUTSIDE,
      projectTemplateNote(['hw2']),
      LEFT,
    ]);
    expect(
      (await planOf(state({ requestedRepos: [{ id: 'repo-1', includeQuizzes: false }] }))).warnings
    ).toEqual(['a note', LEFT_HW1]);
  });

  it('is one note for several team repositories, in title order whatever the order asked', async () => {
    mocks.loadImportSource.mockResolvedValue({
      ...SOURCE,
      repositories: SOURCE.repositories.map(r => ({
        ...r,
        type: 'GROUP',
        has_project_template: true,
      })),
    });
    expect((await planOf(state())).warnings).toEqual([
      'a note',
      OUTSIDE,
      projectTemplateNote(['hw1', 'hw2']),
      LEFT,
    ]);
  });

  it('says it for an organization Classmoji has not recorded yet', async () => {
    mocks.loadImportSource.mockResolvedValue(withTemplate());
    const plan = await planOf(state(), {
      provider: 'GITHUB',
      organizationId: null,
      login: 'unrecorded',
    });
    expect(plan.warnings).toContain(projectTemplateNote(['hw2']));
  });

  it('says nothing within the same organization, in a Gitlab class, or for a repository not picked', async () => {
    mocks.loadImportSource.mockResolvedValue(withTemplate());
    expect(
      (await planOf(state(), { provider: 'GITHUB', organizationId: 'org-x', login: 'school' }))
        .warnings
    ).toEqual(['a note', OUTSIDE, LEFT]);
    expect(
      (await planOf(state(), { provider: 'GITLAB', organizationId: 'org-y', login: 'group' }))
        .warnings
    ).toEqual(['a note', OUTSIDE, LEFT]);
    expect(
      (await planOf(state({ requestedRepos: [{ id: 'repo-1', includeQuizzes: false }] }))).warnings
    ).toEqual(['a note', LEFT_HW1]);
  });

  it('comes after the settings note and before the background one, as the commit orders them', async () => {
    mocks.loadImportSource.mockResolvedValue(withTemplate());
    mocks.sourceSettings.mockResolvedValue(null);
    mocks.triggerConfigured.mockReturnValue(false);
    const plan = await planOf(state());
    expect(plan.warnings).toEqual([
      'a note',
      SOURCE_SETTINGS_MISSING_NOTE,
      OUTSIDE,
      projectTemplateNote(['hw2']),
      LEFT,
      'background import service unavailable — import not started',
    ]);
  });
});

describe('planImport: the quizzes a selection leaves behind', () => {
  it('counts every quiz of the repositories picked without them, as an import of all of them does', async () => {
    const plan = await planOf(
      state({
        requestedRepos: [
          { id: 'repo-1', includeQuizzes: false },
          { id: 'repo-2', includeQuizzes: false },
        ],
      })
    );
    // Only the two on no repository come (the placed one with the modules).
    expect(plan.counts.quizzes).toBe(2);
    expect(plan.warnings).toContain(
      quizzesLeftBehindNote({ total: 7, ofRepositoriesWithout: 5, placed: 0, inNoModule: 0 })
    );
  });

  it('with nothing that copies quizzes, says what would bring each kind', async () => {
    const plan = await planOf(
      state({
        requestedRepos: [{ id: 'repo-2', includeQuizzes: false }],
        contentSelections: { forms: true },
      })
    );
    expect(plan.counts.quizzes).toBe(0);
    // hw2's two; hw1's two placed and the placed one on no repository; hw1's
    // one in no module and the one on no repository.
    expect(plan.warnings).toContain(
      quizzesLeftBehindNote({ total: 7, ofRepositoriesWithout: 2, placed: 3, inNoModule: 2 })
    );
  });

  it('credits the copied quizzes switch only with what the rest of the selection would copy', async () => {
    mocks.loadImportSource.mockResolvedValue({ ...SOURCE, quizzes_enabled: false });
    const plan = await planOf(
      state({ configSelections: { ...state().configSelections, features: true } })
    );
    expect(plan.counts.quizzes).toBe(0);
    expect(plan.warnings).toContain(
      quizzesLeftBehindNote({
        total: 7,
        // hw2 picked without its quizzes stays for that reason; hw1's three
        // and the two on no repository (modules on) are kept off by the switch.
        ofRepositoriesWithout: 2,
        placed: 0,
        inNoModule: 0,
        switchedOff: 5,
        sourceSwitchOff: true,
      })
    );
    // hw2's advice brings nothing alone while the switch is off: it says so.
    expect(plan.warnings.join(' ')).toContain(
      '2 on repositories picked without their quizzes (also include their quizzes)'
    );
  });

  it('says nothing when every quiz comes, or where the import copies no quizzes', async () => {
    const every = await planOf(
      state({
        requestedRepos: [
          { id: 'repo-1', includeQuizzes: true },
          { id: 'repo-2', includeQuizzes: true },
        ],
      })
    );
    expect(every.counts.quizzes).toBe(7);
    expect(JSON.stringify(every.warnings)).not.toContain('Quizzes not copied');
    mocks.quizRuntime.mockReturnValue(false);
    expect(JSON.stringify((await planOf(state())).warnings)).not.toContain('Quizzes not copied');
  });
});

describe('planImport: the template copies', () => {
  /** The default request with the template copies on. */
  const withCopies = (over: Partial<State> = {}) =>
    state({
      contentSelections: { duplicateTemplates: true, modules: true },
      // Both with their quizzes, and the modules: no quizzes-left note here.
      requestedRepos: [
        { id: 'repo-1', includeQuizzes: true },
        { id: 'repo-2', includeQuizzes: true },
      ],
      ...over,
    });
  /** The source with hw1 made from a template in another organization. */
  const foreign = {
    ...SOURCE,
    repositories: SOURCE.repositories.map(r =>
      r.id === 'repo-1' ? { ...r, template: 'elsewhere/hw1' } : r
    ),
  };

  it("names a template neither organization owns, as the copy's phase does, and says the rest is the copy's", async () => {
    mocks.loadImportSource.mockResolvedValue(foreign);
    const plan = await planOf(withCopies());
    expect(plan.warnings).toEqual([
      'a note',
      // hw2's template, the source's own, is read through an installation,
      // so the plan's own line, first.
      TEMPLATE_COPY_PLAN_NOTE,
      'template elsewhere/hw1: not readable from other — keeping the original link',
    ]);
  });

  it("says only the plan's line when every template is one the import can read", async () => {
    expect((await planOf(withCopies())).warnings).toEqual(['a note', TEMPLATE_COPY_PLAN_NOTE]);
  });

  it("adds no plan's line when no template can be read", async () => {
    mocks.loadImportSource.mockResolvedValue(foreign);
    const plan = await planOf(
      withCopies({ requestedRepos: [{ id: 'repo-1', includeQuizzes: true }] })
    );
    expect(plan.warnings).toEqual([
      'a note',
      'template elsewhere/hw1: not readable from other — keeping the original link',
    ]);
  });

  it('says nothing of templates without the copies, or where the background cannot run', async () => {
    mocks.loadImportSource.mockResolvedValue(foreign);
    expect((await planOf(withCopies({ contentSelections: { modules: true } }))).warnings).toEqual([
      'a note',
    ]);
    mocks.triggerConfigured.mockReturnValue(false);
    expect((await planOf(withCopies())).warnings).toEqual([
      'a note',
      'background import service unavailable — import not started',
    ]);
  });
});

describe('planImport: what reaches an agent, and what the commit also says', () => {
  it('gives no quizzes-left note for a selection that asks for no coursework', async () => {
    // No repository picked, the modules not copied: pages and settings only.
    const plan = await planOf(
      state({ requestedRepos: [], contentSelections: { pages: true, forms: true } })
    );
    expect(JSON.stringify(plan.warnings)).not.toContain('Quizzes not copied');
    // The same with a repository picked: the note is there.
    const picked = await planOf(
      state({
        requestedRepos: [{ id: 'repo-2', includeQuizzes: false }],
        contentSelections: { pages: true, forms: true },
      })
    );
    expect(JSON.stringify(picked.warnings)).toContain('Quizzes not copied');
  });

  it("keeps the plan's template line within the 50 an agent is handed, after 50 unreadable templates", async () => {
    const { agentWarnings } = await import('../classroomImport.service.ts');
    const repositories = [
      ...Array.from({ length: 50 }, (_, n) => ({
        ...SOURCE.repositories[0],
        id: `far-${n}`,
        title: `far-${n}`,
        template: `elsewhere-${n}/t`,
        _count: { assignments: 0, quizzes: 0 },
        quizzes_in_no_module: 0,
      })),
      {
        ...SOURCE.repositories[1],
        _count: { assignments: 0, quizzes: 0 },
        quizzes_in_no_module: 0,
      },
    ];
    mocks.loadImportSource.mockResolvedValue({
      ...SOURCE,
      repositories,
      quizzes_in_no_module: 0,
      placed_quizzes_without_repository: 0,
    });
    const plan = await planOf(
      state({
        importWarnings: [],
        contentSelections: { duplicateTemplates: true },
        requestedRepos: repositories.map(r => ({ id: r.id, includeQuizzes: true })),
      })
    );
    expect(plan.warnings).toHaveLength(51);
    expect(agentWarnings(plan.warnings)).toHaveLength(50);
    expect(agentWarnings(plan.warnings)).toContain(TEMPLATE_COPY_PLAN_NOTE);
  });

  it('says requested repositories outside the source are skipped, only when some are', async () => {
    expect((await planOf(state())).warnings).toContain(OUTSIDE);
    expect(
      (await planOf(state({ requestedRepos: [{ id: 'repo-1', includeQuizzes: true }] }))).warnings
    ).not.toContain(OUTSIDE);
  });
});

describe('planImport and the Review step: one selection, the same lines', () => {
  it("gives the lines `importPlanLines` gives the Review step, in the plan's order", async () => {
    const { importPlanLines } = await import('../importPlanLines.ts');
    const source = {
      ...SOURCE,
      repositories: SOURCE.repositories.map(r =>
        r.id === 'repo-1' ? { ...r, template: 'elsewhere/hw1' } : r
      ),
    };
    mocks.loadImportSource.mockResolvedValue(source);
    const requestedRepos = [
      { id: 'repo-1', includeQuizzes: true },
      { id: 'repo-2', includeQuizzes: false },
    ];
    const plan = await planOf(
      state({
        importWarnings: [],
        requestedRepos,
        contentSelections: { duplicateTemplates: true },
      })
    );
    // The Review step's arguments for the same selection.
    const lines = importPlanLines({
      source,
      selectedModules: new Map(
        requestedRepos.map(r => [r.id, { includeQuizzes: r.includeQuizzes }])
      ),
      quizzesOffered: true,
      backgroundAvailable: true,
      featuresSelected: false,
      modulesSelected: false,
      duplicateTemplates: true,
      pagesSelected: false,
      lexiconSelected: false,
      sourceOrg: { provider: 'GITHUB', login: 'school' },
      targetOrg: { provider: 'GITHUB', login: 'other' },
    });
    // Not vacuous: a quizzes note, the general template line and one unreadable.
    expect(lines.quizzesLeft).toMatch(/^Quizzes not copied: /);
    expect(lines.templateLines).toEqual([
      'template elsewhere/hw1: not readable from other — keeping the original link',
    ]);
    // The plan gives the general template line as well; the Review step only
    // the specific ones.
    expect(lines.templateNote).toBe(TEMPLATE_COPY_PLAN_NOTE);
    expect(plan.warnings).toEqual([lines.quizzesLeft, lines.templateNote, ...lines.templateLines]);
  });
});
