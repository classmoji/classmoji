/**
 * Create-classroom offers quiz import wherever the quiz runtime (Trigger) is
 * configured, on any plan, and tells a creator who is not on Pro what needs
 * Pro (decided for #1127: an import copies everything, and the usual gates
 * keep quizzes hidden on the Free plan).
 *
 * The new classroom's only owner is its creator, so its Pro state is theirs:
 * the loader reads the creator's current subscription with the same test the
 * classroom resolver applies per owner (tier PRO and still active) as `onPro`.
 * Without the quiz runtime the repository picker has no quiz columns and the
 * review step never mentions quizzes. The action re-decides the quiz copy on
 * the created classroom (`classroomImport.quizzesCopyable`).
 */

import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  getCurrent: vi.fn(),
}));

vi.mock('@classmoji/auth/server', () => ({
  getAuthSession: vi.fn().mockResolvedValue({ userId: 'user-1', token: 'gh-token' }),
  clearRevokedToken: vi.fn(),
}));

// The real activity test, so a lapsed PRO row is judged exactly as the
// classroom resolver judges it. Its only import is the database, mocked below.
vi.mock('@classmoji/services', async () => {
  const subscription =
    await import('../../../../../../packages/services/src/classmoji/subscription.service.ts');
  // The real runtime predicate, read from the env each test stubs.
  const entitlement =
    await import('../../../../../../packages/services/src/classmoji/entitlement.service.ts');
  return {
    ClassmojiService: {
      entitlement: { isQuizRuntimeConfigured: entitlement.isQuizRuntimeConfigured },
      user: { findById: vi.fn().mockResolvedValue({ id: 'user-1', login: 'instructor' }) },
      gitOrganization: { syncUserInstallations: vi.fn().mockResolvedValue([]) },
      // No import sources.
      classroomCreateOptions: { loadImportableClassrooms: vi.fn().mockResolvedValue([]) },
      subscription: {
        getCurrent: (...a: unknown[]) => mocks.getCurrent(...a),
        isSubscriptionActive: subscription.isSubscriptionActive,
      },
    },
    GitHubProvider: {
      getUserOctokit: () => ({
        rest: {
          users: { getAuthenticated: vi.fn().mockResolvedValue({ data: { login: 'instructor' } }) },
        },
      }),
    },
  };
});

vi.mock('@classmoji/database', () => ({
  default: () => ({
    // A Github-connected creator: the Github side of the form.
    account: { findMany: vi.fn().mockResolvedValue([{ provider_id: 'github' }]) },
    gitOrganization: { findMany: vi.fn().mockResolvedValue([]) },
    classroom: { findMany: vi.fn().mockResolvedValue([]) },
  }),
}));

// The Gitlab side of the form is not under test: Gitlab is not configured.
vi.mock('../gitlabOptions.server', () => ({
  loadGitLabOptions: async () => ({
    enabled: false,
    connection: null,
    host: null,
    groups: [],
    error: null,
  }),
}));

// The loader is under test here, and the two leaf components below; the rest
// of the wizard only needs to import.
vi.mock('~/hooks', () => ({
  useGlobalFetcher: () => ({}),
  useGitHubAppInstallPopup: () => ({}),
}));
vi.mock('~/constants', () => ({ ActionTypes: {} }));
// Not under test here: a deployment with no Gitlab configured.
vi.mock('../gitlabOptions.server', () => ({
  loadGitLabOptions: vi.fn().mockResolvedValue({
    enabled: false,
    connection: null,
    host: null,
    groups: [],
    error: null,
  }),
}));
vi.mock('../StepBasicInfo', () => ({ default: () => null }));
vi.mock('../action', () => ({ action: vi.fn() }));

const { loader } = await import('../route.tsx');
const ModuleImportTable = (await import('../ModuleImportTable.tsx')).default;
const StepReview = (await import('../StepReview.tsx')).default;
const StepImportModules = (await import('../StepImportModules.tsx')).default;

const load = async () =>
  (await loader({
    request: new Request('http://localhost/create-classroom'),
    params: {},
  } as never)) as { quizzesOffered: boolean; onPro: boolean };

const DAY = 24 * 60 * 60 * 1000;

describe('create-classroom loader — quiz import follows the runtime, the notice the plan', () => {
  beforeEach(() => {
    mocks.getCurrent.mockReset();
    vi.unstubAllEnvs();
    vi.stubEnv('TRIGGER_SECRET_KEY', 'tr_dev_test');
    vi.stubEnv('TRIGGER_ACCESS_TOKEN', '');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('offers it to a creator on an active Pro subscription, who is on Pro', async () => {
    mocks.getCurrent.mockResolvedValue({ id: 's-1', tier: 'PRO', ends_at: null });
    expect(await load()).toMatchObject({ quizzesOffered: true, onPro: true });
    expect(mocks.getCurrent).toHaveBeenCalledWith('user-1');
  });

  it('withholds it when the quiz runtime is not configured, on any plan', async () => {
    vi.stubEnv('TRIGGER_SECRET_KEY', '');
    mocks.getCurrent.mockResolvedValue({ id: 's-1', tier: 'PRO', ends_at: null });
    expect(await load()).toMatchObject({ quizzesOffered: false, onPro: true });
    mocks.getCurrent.mockResolvedValue({ id: null, tier: 'FREE' });
    expect(await load()).toMatchObject({ quizzesOffered: false, onPro: false });
  });

  it('offers it to a free creator too, who is not on Pro', async () => {
    mocks.getCurrent.mockResolvedValue({ id: null, tier: 'FREE' });
    expect(await load()).toMatchObject({ quizzesOffered: true, onPro: false });
  });

  it('reads a lapsed Pro subscription as not on Pro', async () => {
    mocks.getCurrent.mockResolvedValue({
      id: 's-1',
      tier: 'PRO',
      ends_at: new Date(Date.now() - DAY),
    });
    expect(await load()).toMatchObject({ quizzesOffered: true, onPro: false });
  });
});

const REPOSITORIES = [
  { id: 'repo-1', title: 'lab-1', type: 'INDIVIDUAL', _count: { assignments: 2, quizzes: 3 } },
];

const FREE_NOTICE = 'Your new class starts on the Free plan.';

describe('repository picker and review — quizzes without the runtime, the Free-plan notice', () => {
  const table = (quizzesOffered: boolean) =>
    renderToStaticMarkup(
      createElement(ModuleImportTable, {
        repositories: REPOSITORIES,
        selectedModules: new Map([['repo-1', { includeQuizzes: false }]]),
        onModuleToggle: () => {},
        onQuizToggle: () => {},
        quizzesOffered,
      })
    );

  const review = (quizzesOffered: boolean, onPro = true) =>
    renderToStaticMarkup(
      createElement(StepReview, {
        formValues: { git_org_id: 'org-1', name: 'Web Dev', slug: 'web-dev', content_repo: '' },
        gitOrgs: [{ id: 'org-1', login: 'cs52-org', avatar_url: null, classrooms: [] }],
        slugPreview: 'web-dev',
        importEnabled: true,
        sourceClassroom: {
          id: 'source-1',
          name: 'CS 52',
          is_owner: true,
          repositories: REPOSITORIES,
        },
        selectedModules: new Map([['repo-1', { includeQuizzes: false }]]),
        quizzesOffered,
        backgroundAvailable: false,
        onPro,
      })
    );

  const step = (quizzesOffered: boolean, onPro = true) =>
    renderToStaticMarkup(
      createElement(StepImportModules, {
        importableClassrooms: [
          { id: 'source-1', name: 'CS 52', is_owner: true, repositories: REPOSITORIES },
        ],
        importEnabled: true,
        setImportEnabled: () => {},
        sourceClassroomId: 'source-1',
        setSourceClassroomId: () => {},
        selectedModules: new Map([['repo-1', { includeQuizzes: false }]]),
        setSelectedModules: () => {},
        importSelections: {
          grading: true,
          gradeScales: true,
          tokens: true,
          features: true,
          aiConfig: true,
          apiKeys: false,
          calendar: false,
          pages: true,
          slides: true,
          modules: true,
          forms: true,
          lexicon: true,
          duplicateTemplates: true,
        },
        setImportSelections: () => {},
        quizzesOffered,
        onPro,
      })
    );

  it('shows the quiz columns wherever quiz import is offered', () => {
    const html = table(true);
    expect(html).toContain('Include Quizzes');
    expect(html).toContain('Quizzes');
  });

  it('leaves the quiz columns out without the quiz runtime', () => {
    const html = table(false);
    expect(html).toContain('Assignments');
    expect(html).not.toMatch(/quiz/i);
  });

  it('keeps the import step free of quizzes without the quiz runtime', () => {
    expect(step(true)).toContain('AI &amp; quiz config');
    expect(step(true)).toContain('Repositories and quizzes will start');
    expect(step(false)).toContain('AI config');
    expect(step(false)).not.toMatch(/quiz/i);
  });

  it('keeps the review step free of quizzes without the quiz runtime', () => {
    expect(review(true)).toMatch(/Quizzes/);
    expect(review(false)).not.toMatch(/quiz/i);
    expect(review(false)).toContain('Repositories will start unpublished.');
  });

  it('tells a creator not on Pro, on both steps, that what needs Pro is copied anyway', () => {
    for (const html of [step(true, false), review(true, false)]) {
      expect(html).toContain(FREE_NOTICE);
      expect(html).toContain('Everything you select is copied');
      expect(html).toContain('quizzes, forms, Ask Moji and media files may not work without Pro');
    }
    // Without the runtime the notice names no quizzes either.
    for (const html of [step(false, false), review(false, false)]) {
      expect(html).toContain(FREE_NOTICE);
      expect(html).toContain('forms, Ask Moji and media files may not work without Pro');
      expect(html).not.toMatch(/quiz/i);
    }
  });

  it('says nothing of the plan to a creator on Pro', () => {
    expect(step(true, true)).not.toContain(FREE_NOTICE);
    expect(review(true, true)).not.toContain(FREE_NOTICE);
  });
});

describe('the quiz count on both steps: what the server copies, a repository picked or not', () => {
  // repo-1: 3 quizzes, 1 in no module. With no repository: 2 in no module,
  // 4 placed in a module.
  const SOURCE = {
    id: 'source-1',
    name: 'CS 52',
    is_owner: true,
    repositories: [{ ...REPOSITORIES[0], quizzes_in_no_module: 1 }],
    quizzes_in_no_module: 2,
    placed_quizzes_without_repository: 4,
  };
  const SELECTIONS = {
    grading: false,
    gradeScales: false,
    tokens: false,
    features: false,
    aiConfig: false,
    apiKeys: false,
    calendar: false,
    pages: false,
    slides: false,
    modules: false,
    forms: false,
    lexicon: false,
    duplicateTemplates: false,
  };
  type Picked = Array<[string, boolean]>;
  const render = (
    picked: Picked,
    modules: boolean,
    quizzesOffered = true,
    { features = false, sourceQuizzes = true } = {}
  ) => {
    const selectedModules = new Map(picked.map(([id, includeQuizzes]) => [id, { includeQuizzes }]));
    const importSelections = { ...SELECTIONS, modules, features };
    const SOURCE_NOW = { ...SOURCE, quizzes_enabled: sourceQuizzes };
    return {
      step: renderToStaticMarkup(
        createElement(StepImportModules, {
          importableClassrooms: [SOURCE_NOW],
          importEnabled: true,
          setImportEnabled: () => {},
          sourceClassroomId: 'source-1',
          setSourceClassroomId: () => {},
          selectedModules,
          setSelectedModules: () => {},
          importSelections,
          setImportSelections: () => {},
          quizzesOffered,
          onPro: true,
        })
      ),
      review: renderToStaticMarkup(
        createElement(StepReview, {
          formValues: { git_org_id: 'org-1', name: 'Web Dev', slug: 'web-dev', content_repo: '' },
          gitOrgs: [{ id: 'org-1', login: 'cs52-org', avatar_url: null, classrooms: [] }],
          slugPreview: 'web-dev',
          importEnabled: true,
          sourceClassroom: SOURCE_NOW,
          selectedModules,
          importSelections,
          quizzesOffered,
          backgroundAvailable: false,
          onPro: true,
        })
      ),
    };
  };
  /** The number in the step's quiz tag ("N quizzes"), or null when none shows. */
  const stepCount = (html: string) => {
    const match = html.match(/(\d+)<!-- --> quiz(zes)?</) ?? html.match(/>(\d+) quiz(zes)?</);
    return match ? Number(match[1]) : null;
  };
  /** The number in the review's Quizzes row, or null when none shows. */
  const reviewCount = (html: string) => {
    const match = html.match(/>Quizzes<\/span>.*?<span[^>]*>(?:<span[^>]*>.*?<\/span>)*(\d+)</s);
    return match ? Number(match[1]) : null;
  };

  it('counts the quizzes the modules alone bring, with no repository picked', () => {
    const { step, review } = render([], true);
    // repo-1 not picked: its 1 in no module and 2 placed; no repository: 2 + 4.
    expect(stepCount(step)).toBe(1 + 2 + 2 + 4);
    expect(reviewCount(review)).toBe(1 + 2 + 2 + 4);
  });

  it('counts a repository picked with its quizzes, with and without the modules', () => {
    expect(stepCount(render([['repo-1', true]], false).step)).toBe(3 + 2);
    expect(reviewCount(render([['repo-1', true]], false).review)).toBe(3 + 2);
    expect(stepCount(render([['repo-1', true]], true).step)).toBe(3 + 2 + 4);
    expect(reviewCount(render([['repo-1', true]], true).review)).toBe(3 + 2 + 4);
  });

  it("leaves a repository picked without its quizzes out, the modules' other quizzes in", () => {
    expect(stepCount(render([['repo-1', false]], true).step)).toBe(2 + 4);
    expect(reviewCount(render([['repo-1', false]], true).review)).toBe(2 + 4);
  });

  it('shows no quizzes when nothing copies them', () => {
    for (const picked of [[], [['repo-1', false]]] as Picked[]) {
      const { step, review } = render(picked, false);
      expect(stepCount(step)).toBeNull();
      expect(reviewCount(review) ?? 0).toBe(0);
    }
  });

  it('shows no quizzes when the copied settings switch them off in the new class', () => {
    const off = render([['repo-1', true]], true, true, { features: true, sourceQuizzes: false });
    expect(stepCount(off.step)).toBeNull();
    expect(reviewCount(off.review) ?? 0).toBe(0);
    // Not copied: the new class keeps quizzes on.
    const kept = render([['repo-1', true]], true, true, { features: false, sourceQuizzes: false });
    expect(stepCount(kept.step)).toBe(3 + 2 + 4);
  });

  it('shows no quizzes when quiz import is not offered, in any combination', () => {
    for (const [picked, modules] of [
      [[['repo-1', true]], true],
      [[['repo-1', true]], false],
      [[], true],
    ] as Array<[Picked, boolean]>) {
      const { step, review } = render(picked, modules, false);
      expect(step).not.toMatch(/quiz/i);
      expect(review).not.toMatch(/quiz/i);
    }
  });
});

describe('the Forms option (#1127: form definitions are copied, never responses)', () => {
  const SELECTIONS = {
    grading: true,
    gradeScales: true,
    tokens: true,
    features: true,
    aiConfig: true,
    apiKeys: false,
    calendar: false,
    pages: true,
    slides: true,
    modules: true,
    forms: true,
    lexicon: true,
    duplicateTemplates: true,
  };
  const counts = (forms: number) => ({
    pages: 0,
    slides: 0,
    modules: 0,
    forms,
    calendar_events: 0,
    emoji_mappings: 0,
    letter_grade_mappings: 0,
  });
  const source = (forms: number) => ({
    id: 'source-1',
    name: 'CS 52',
    is_owner: true,
    repositories: REPOSITORIES,
    _count: counts(forms),
  });
  const step = (forms: number) =>
    renderToStaticMarkup(
      createElement(StepImportModules, {
        importableClassrooms: [source(forms)],
        importEnabled: true,
        setImportEnabled: () => {},
        sourceClassroomId: 'source-1',
        setSourceClassroomId: () => {},
        selectedModules: new Map(),
        setSelectedModules: () => {},
        importSelections: SELECTIONS,
        setImportSelections: () => {},
        quizzesOffered: true,
        onPro: true,
      })
    );
  const disabledBoxes = (html: string) => html.split('ant-checkbox-wrapper-disabled').length - 1;

  it('offers the source’s forms, with their count, saying responses stay behind', () => {
    const html = step(4);
    expect(html).toContain('Forms<span class="text-gray-400"> (4)</span>');
    expect(html).toContain('questions and assignments, without responses');
    expect(html).toContain('Pages, slide decks, forms');
  });

  it('turns the option off for a source with no forms', () => {
    expect(disabledBoxes(step(0))).toBe(disabledBoxes(step(4)) + 1);
  });

  it('names the forms on the review step', () => {
    const html = renderToStaticMarkup(
      createElement(StepReview, {
        formValues: { git_org_id: 'org-1', name: 'Web Dev', slug: 'web-dev', content_repo: '' },
        gitOrgs: [{ id: 'org-1', login: 'cs52-org', avatar_url: null, classrooms: [] }],
        slugPreview: 'web-dev',
        importEnabled: true,
        sourceClassroom: source(4),
        selectedModules: new Map(),
        importSelections: SELECTIONS,
        quizzesOffered: true,
        backgroundAvailable: false,
        onPro: true,
      })
    );
    expect(html).toContain('forms (4)');
    expect(html).toContain('Forms come without their responses.');
    const none = renderToStaticMarkup(
      createElement(StepReview, {
        formValues: { git_org_id: 'org-1', name: 'Web Dev', slug: 'web-dev', content_repo: '' },
        gitOrgs: [{ id: 'org-1', login: 'cs52-org', avatar_url: null, classrooms: [] }],
        slugPreview: 'web-dev',
        importEnabled: true,
        sourceClassroom: source(4),
        selectedModules: new Map(),
        importSelections: { ...SELECTIONS, forms: false },
        quizzesOffered: true,
        backgroundAvailable: false,
        onPro: true,
      })
    );
    expect(none).not.toContain('forms (4)');
  });
});
