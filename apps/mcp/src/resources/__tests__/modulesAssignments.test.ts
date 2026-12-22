/**
 * Pins the assignments on the modules read (the `modules` resource and its
 * `list_modules` mirror, which share one handler).
 *
 * An assignment belongs to exactly one module (`Assignment.module_id`), and
 * this read is the only place that says which. So every module carries its
 * `assignments` beside its content `items`:
 *
 *   - in the order the service hands them over (the display order);
 *   - for staff, reduced to an allowlist with one generic target pair in place
 *     of three nullable id columns;
 *   - for a student, reduced to what their module row renders — title, type
 *     and due date — and never the quiz or form behind the assignment, which
 *     the service's filter does not check and which may still be a draft;
 *   - filtered for students by the service (`includeUnpublished` follows the
 *     role);
 *   - without quiz assignments where the classroom shows no quizzes, for every
 *     role, exactly as quiz items are;
 *   - with the pages and decks linked to each (`materials`): published ones for
 *     a student, every one flagged `is_draft` for staff, and never one from
 *     another classroom.
 *
 * Legacy REPOSITORY item rows are passed through as before: the public course
 * site still draws them.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ToolContext } from '../../mcp/registry.ts';

const mocks = vi.hoisted(() => ({
  listForClassroom: vi.fn(),
  quizzesVisible: vi.fn(),
  findForUser: vi.fn(),
  isLaunchOnlyUser: vi.fn(),
}));

vi.mock('@classmoji/auth/server', () => ({ assertProTier: vi.fn() }));
vi.mock('@classmoji/services/launch-only', () => ({
  isLaunchOnlyUser: (...a: unknown[]) => mocks.isLaunchOnlyUser(...a),
}));

vi.mock('@classmoji/services', () => ({
  ClassmojiService: {
    module: { listForClassroom: (...a: unknown[]) => mocks.listForClassroom(...a) },
    entitlement: { quizzesVisible: (...a: unknown[]) => mocks.quizzesVisible(...a) },
    // The caller's own submission rows (a student read only).
    gitRepoAssignment: { findForUser: (...a: unknown[]) => mocks.findForUser(...a) },
  },
}));

const { modulesResource } = await import('../content.ts');

type Role = 'OWNER' | 'TEACHER' | 'ASSISTANT' | 'STUDENT';

const ctxAs = (role: Role): ToolContext =>
  ({
    viewer: { userId: 'user-1', clientId: 'c', scopes: new Set(['read']) },
    classroom: {
      classroomId: 'class-1',
      role,
      status: 'ACTIVE',
      membership: { id: 'm-1', role },
      classroom: { slug: 'w26', settings: {} },
    },
  }) as unknown as ToolContext;

const DEADLINE = new Date('2026-10-12T03:59:00.000Z');

/** Assignment rows as module.listForClassroom loads them (ASSIGNMENT_INCLUDE). */
const LAB = {
  id: 'a-lab',
  module_id: 'mod-1',
  title: 'Starterpack: Getting started with Vite',
  type: 'REPO',
  submission_mode: 'REPO',
  position: 0,
  weight: 100,
  is_extra_credit: false,
  is_published: true,
  student_deadline: DEADLINE,
  grader_deadline: DEADLINE,
  release_at: null,
  grades_released: false,
  description: 'private staff notes',
  repository_id: 'repo-1',
  quiz_id: null,
  form_id: null,
  repository: { id: 'repo-1', title: 'starterpack', slug: 'starterpack', is_published: true },
  quiz: null,
  form: null,
  pages: [],
  slides: [],
  _count: { git_repo_assignments: 27 },
};
const QUIZ = {
  ...LAB,
  id: 'a-quiz',
  title: 'React quiz',
  type: 'QUIZ',
  submission_mode: 'ISSUE',
  is_published: false,
  student_deadline: null,
  repository_id: null,
  quiz_id: 'q1',
  repository: null,
  quiz: { id: 'q1', name: 'React basics', status: 'DRAFT' },
};
const FORM = {
  ...LAB,
  id: 'a-form',
  title: 'Team preferences',
  type: 'FORM',
  submission_mode: 'ISSUE',
  is_extra_credit: true,
  repository_id: null,
  form_id: 'f1',
  repository: null,
  form: { id: 'f1', title: 'Team prefs form', slug: 'team-prefs', status: 'PUBLISHED' },
};

const MODULES = [
  {
    id: 'mod-1',
    classroom_id: 'class-1',
    title: 'Frameworks and Tooling',
    slug: 'frameworks-and-tooling',
    description: null,
    position: 0,
    is_published: true,
    items: [
      { id: 'i-page', item_type: 'PAGE', position: 0, page: { id: 'p1', title: 'Intro' } },
      {
        id: 'i-legacy',
        item_type: 'REPOSITORY',
        position: 1,
        repository: { id: 'repo-1', title: 'starterpack' },
      },
    ],
    assignments: [LAB, QUIZ, FORM],
  },
  {
    id: 'mod-2',
    classroom_id: 'class-1',
    title: 'starterpack',
    slug: 'starterpack',
    description: null,
    position: 1,
    is_published: false,
    items: [],
    assignments: [],
  },
];

interface AssignmentOut {
  id: string;
  type: string;
  [key: string]: unknown;
}
type Payload = {
  enabled: boolean;
  modules: Array<{
    id: string;
    items: Array<{ id: string; type?: string; url?: string | null }>;
    assignments: AssignmentOut[];
  }>;
};

const URI = new URL('classmoji://org/w26/modules');

// Links (links.ts) on the test defaults: WEBAPP_URL and SLIDES_URL unset.
const WEBAPP = 'http://localhost:3000';
const SLIDES = 'http://localhost:6500';
const PREFIX = { OWNER: 'admin', TEACHER: 'teacher', ASSISTANT: 'assistant', STUDENT: 'student' };
const OWNER_BASE = `${WEBAPP}/admin/w26`;
const STUDENT_BASE = `${WEBAPP}/student/w26`;

const read = async (role: Role) =>
  (await modulesResource.handler({ org: 'org', slug: 'w26' }, ctxAs(role), URI)) as Payload;

const assignmentIds = (payload: Payload) => payload.modules.map(m => m.assignments.map(a => a.id));

beforeEach(() => {
  mocks.listForClassroom.mockReset().mockResolvedValue(MODULES);
  mocks.quizzesVisible.mockReset().mockResolvedValue(true);
  // The student already has the lab in their repository.
  mocks.findForUser.mockReset().mockResolvedValue([{ assignment: { id: 'a-lab' } }]);
});

describe('modules read — assignments', () => {
  it('lists each module’s assignments in the order the service returns them', async () => {
    expect(assignmentIds(await read('OWNER'))).toEqual([['a-lab', 'a-quiz', 'a-form'], []]);
  });

  it('gives staff the placement fields and nothing else from the row', async () => {
    const [lab, quiz, form] = (await read('OWNER')).modules[0].assignments;

    expect(lab).toEqual({
      id: 'a-lab',
      title: 'Starterpack: Getting started with Vite',
      type: 'REPO',
      url: `${OWNER_BASE}/assignments/a-lab`,
      target_id: 'repo-1',
      target_title: 'starterpack',
      submission_mode: 'REPO',
      weight: 100,
      is_extra_credit: false,
      student_deadline: DEADLINE,
      materials: [],
      is_published: true,
    });
    // A quiz or form assignment names its own target, and carries no
    // submission mode: that column is meaningful for REPO alone.
    expect(quiz).toEqual({
      id: 'a-quiz',
      title: 'React quiz',
      type: 'QUIZ',
      url: `${OWNER_BASE}/quizzes/q1`,
      target_id: 'q1',
      target_title: 'React basics',
      weight: 100,
      is_extra_credit: false,
      student_deadline: null,
      materials: [],
      is_published: false,
    });
    expect(form).toEqual({
      id: 'a-form',
      title: 'Team preferences',
      type: 'FORM',
      url: `${OWNER_BASE}/assignments/a-form`,
      target_id: 'f1',
      target_title: 'Team prefs form',
      weight: 100,
      is_extra_credit: true,
      student_deadline: DEADLINE,
      materials: [],
      is_published: true,
    });
  });

  it('asks the service for drafts by role: staff yes, a student no', async () => {
    for (const role of ['OWNER', 'TEACHER', 'ASSISTANT'] as const) {
      const payload = await read(role);
      expect(mocks.listForClassroom).toHaveBeenLastCalledWith('w26', {
        includeUnpublished: true,
        quizzesVisible: true,
        includeScheduled: true,
      });
      expect(payload.modules[0].assignments[0], role).toHaveProperty('is_published', true);
    }

    // The service is what drops a student's unpublished rows (and a REPO
    // assignment whose repository is unpublished, a quiz not yet open, or a
    // form still a draft); this layer's part is to ask, with the classroom's
    // own answer on quizzes.
    await read('STUDENT');
    expect(mocks.listForClassroom).toHaveBeenLastCalledWith('w26', {
      includeUnpublished: false,
      quizzesVisible: true,
      includeScheduled: true,
    });

    mocks.quizzesVisible.mockResolvedValue(false);
    await read('STUDENT');
    expect(mocks.listForClassroom).toHaveBeenLastCalledWith('w26', {
      includeUnpublished: false,
      quizzesVisible: false,
      includeScheduled: true,
    });
  });

  it('gives a student exactly what their module row renders, never the target', async () => {
    // Rows whose targets are drafts: the service's student filter leaves such
    // rows out, but should one reach this layer, the student shape still
    // names no target.
    const publishedOnDraftQuiz = {
      ...QUIZ,
      is_published: true,
      student_deadline: DEADLINE,
      quiz: { id: 'q-draft', name: 'UNRELEASED midterm questions', status: 'DRAFT' },
    };
    const publishedOnDraftForm = {
      ...FORM,
      form: { id: 'f-draft', title: 'UNRELEASED team survey', slug: 'x', status: 'DRAFT' },
    };
    mocks.listForClassroom.mockResolvedValue([
      { ...MODULES[0], assignments: [LAB, publishedOnDraftQuiz, publishedOnDraftForm] },
    ]);

    const payload = await read('STUDENT');

    expect(payload.modules[0].assignments).toEqual([
      {
        id: 'a-lab',
        title: 'Starterpack: Getting started with Vite',
        type: 'REPO',
        student_deadline: DEADLINE,
        url: `${STUDENT_BASE}/assignments/a-lab`,
        availability: 'OPEN',
        opens_at: null,
        materials: [],
      },
      {
        id: 'a-quiz',
        title: 'React quiz',
        type: 'QUIZ',
        student_deadline: DEADLINE,
        url: `${STUDENT_BASE}/assignments?assignment=a-quiz`,
        availability: 'OPEN',
        opens_at: null,
        materials: [],
      },
      {
        id: 'a-form',
        title: 'Team preferences',
        type: 'FORM',
        student_deadline: DEADLINE,
        url: `${STUDENT_BASE}/assignments?assignment=a-form`,
        availability: 'OPEN',
        opens_at: null,
        materials: [],
      },
    ]);
    const text = JSON.stringify(payload.modules[0].assignments);
    for (const leak of ['UNRELEASED', 'q-draft', 'f-draft', 'repo-1', 'private staff notes']) {
      expect(text, leak).not.toContain(leak);
    }
  });

  it('drops quiz assignments, and only those, for every role where quizzes are hidden', async () => {
    mocks.quizzesVisible.mockResolvedValue(false);

    for (const role of ['OWNER', 'STUDENT'] as const) {
      const payload = await read(role);
      expect(assignmentIds(payload), role).toEqual([['a-lab', 'a-form'], []]);
      // No key or value names one: this is why the target is a generic pair.
      expect(JSON.stringify(payload).toLowerCase(), role).not.toContain('quiz');
    }
  });

  it('asks about quizzes once per read, for the authorized classroom', async () => {
    await read('OWNER');
    expect(mocks.quizzesVisible).toHaveBeenCalledTimes(1);
    expect(mocks.quizzesVisible).toHaveBeenCalledWith('class-1');
  });

  it('leaves the content items as they were, legacy REPOSITORY rows included', async () => {
    const payload = await read('OWNER');
    expect(payload.modules[0].items).toEqual([
      {
        id: 'i-page',
        type: 'PAGE',
        position: 0,
        target_id: 'p1',
        title: 'Intro',
        url: `${OWNER_BASE}/pages/p1`,
      },
      {
        id: 'i-legacy',
        type: 'REPOSITORY',
        position: 1,
        target_id: 'repo-1',
        title: 'starterpack',
        url: `${OWNER_BASE}/repos/starterpack`,
      },
    ]);
  });

  it('reports a module that owns no assignments as an empty list', async () => {
    const { assignments: _omitted, ...bare } = MODULES[1];
    mocks.listForClassroom.mockResolvedValue([bare]);

    expect((await read('OWNER')).modules[0].assignments).toEqual([]);
  });
});

describe('modules read — linked pages and decks', () => {
  const doc = (id: string, title: string, over: Record<string, unknown> = {}) => ({
    id,
    title,
    is_draft: false,
    classroom_id: 'class-1',
    content_path: 'private/path',
    ...over,
  });
  const LINKED = {
    ...LAB,
    pages: [
      { page: doc('p-spec', 'Lab spec') },
      { page: doc('p-draft', 'UNRELEASED solutions', { is_draft: true }) },
      { page: doc('p-other', 'Other classroom page', { classroom_id: 'class-2' }) },
    ],
    slides: [
      { slide: doc('s-lec', 'Lecture 3') },
      { slide: doc('s-draft', 'UNRELEASED deck', { is_draft: true }) },
      { slide: doc('s-other', 'Other classroom deck', { classroom_id: 'class-2' }) },
    ],
  };

  beforeEach(() => {
    mocks.listForClassroom.mockResolvedValue([{ ...MODULES[0], assignments: [LINKED] }]);
  });

  it('gives a student the published ones only, pages first, with no draft flag', async () => {
    const [lab] = (await read('STUDENT')).modules[0].assignments;

    expect(lab.materials).toEqual([
      {
        type: 'PAGE',
        id: 'p-spec',
        title: 'Lab spec',
        primary: true,
        url: `${STUDENT_BASE}/pages/p-spec`,
      },
      { type: 'SLIDE', id: 's-lec', title: 'Lecture 3', url: `${SLIDES}/s-lec` },
    ]);
    const text = JSON.stringify(lab);
    for (const leak of ['UNRELEASED', 'is_draft', 'private/path']) {
      expect(text, leak).not.toContain(leak);
    }
  });

  it('gives staff every one, each flagged whether it is a draft', async () => {
    for (const role of ['OWNER', 'TEACHER', 'ASSISTANT'] as const) {
      const [lab] = (await read(role)).modules[0].assignments;
      const pages = `${WEBAPP}/${PREFIX[role]}/w26/pages`;
      expect(lab.materials, role).toEqual([
        {
          type: 'PAGE',
          id: 'p-spec',
          title: 'Lab spec',
          is_draft: false,
          primary: true,
          url: `${pages}/p-spec`,
        },
        {
          type: 'PAGE',
          id: 'p-draft',
          title: 'UNRELEASED solutions',
          is_draft: true,
          url: `${pages}/p-draft`,
        },
        { type: 'SLIDE', id: 's-lec', title: 'Lecture 3', is_draft: false, url: `${SLIDES}/s-lec` },
        {
          type: 'SLIDE',
          id: 's-draft',
          title: 'UNRELEASED deck',
          is_draft: true,
          url: `${SLIDES}/s-draft`,
        },
      ]);
    }
  });

  it('never lists a page or deck from another classroom, for any role', async () => {
    for (const role of ['OWNER', 'STUDENT'] as const) {
      const text = JSON.stringify((await read(role)).modules[0].assignments);
      for (const leak of ['p-other', 's-other', 'Other classroom']) {
        expect(text, `${role} ${leak}`).not.toContain(leak);
      }
    }
  });

  it('never substitutes a different page for a draft pin: staff see the true pin, a student sees no primary at all', async () => {
    mocks.listForClassroom.mockResolvedValue([
      {
        ...MODULES[0],
        assignments: [
          {
            ...LAB,
            pages: [
              { page: doc('p-draft-first', 'Draft, linked first', { is_draft: true }) },
              { page: doc('p-pub-second', 'Published, linked second') },
            ],
          },
        ],
      },
    ]);
    // Staff get the true first page marked primary, draft and all — the pin
    // is a promise about one specific page, matching what the admin/teacher
    // assignment page itself resolves to (draft-inclusive, no fallthrough).
    const [ownerLab] = (await read('OWNER')).modules[0].assignments;
    expect(ownerLab.materials).toEqual([
      {
        type: 'PAGE',
        id: 'p-draft-first',
        title: 'Draft, linked first',
        is_draft: true,
        primary: true,
        url: `${OWNER_BASE}/pages/p-draft-first`,
      },
      {
        type: 'PAGE',
        id: 'p-pub-second',
        title: 'Published, linked second',
        is_draft: false,
        url: `${OWNER_BASE}/pages/p-pub-second`,
      },
    ]);
    // A student's own materials list never includes a draft page at all, so
    // nothing in it can carry `primary` — never the draft itself, and never
    // a substitute, matching the "no instructions yet" the web page shows.
    const [studentLab] = (await read('STUDENT')).modules[0].assignments;
    const primaries = (studentLab.materials as Array<{ id: string; primary?: boolean }>).filter(
      m => m.primary
    );
    expect(primaries).toEqual([]);
  });

  it('never flags primary on a QUIZ or FORM assignment, whatever pages are linked', async () => {
    mocks.listForClassroom.mockResolvedValue([
      {
        ...MODULES[0],
        assignments: [
          { ...QUIZ, pages: [{ page: doc('p-quiz', 'Quiz page') }] },
          { ...FORM, pages: [{ page: doc('p-form', 'Form page') }] },
        ],
      },
    ]);
    const text = JSON.stringify((await read('OWNER')).modules[0].assignments);
    expect(text).not.toContain('primary');
  });
});

describe('modules read — what has not reached the student yet', () => {
  const LATER = new Date('2999-01-01T19:00:00.000Z');
  const withDocs = {
    ...LAB,
    pages: [
      {
        page: { id: 'p-spec', title: 'Lab spec', is_draft: false, classroom_id: 'class-1' },
      },
    ],
    slides: [],
  };
  const only = (assignments: unknown[]) =>
    mocks.listForClassroom.mockResolvedValue([{ ...MODULES[0], assignments }]);

  it('a scheduled assignment is its title, dates and when it opens: no materials', async () => {
    only([
      { ...withDocs, release_at: LATER },
      { ...QUIZ, is_published: true, release_at: LATER },
      { ...FORM, release_at: LATER },
    ]);
    mocks.findForUser.mockResolvedValue([]);

    const { assignments } = (await read('STUDENT')).modules[0];

    for (const a of assignments) {
      // Never a link: `url` is there, and null.
      expect(a, a.id).toMatchObject({
        availability: 'SCHEDULED',
        opens_at: LATER,
        materials: [],
        url: null,
      });
      expect(Object.keys(a).sort(), a.id).toEqual(
        [
          'availability',
          'id',
          'materials',
          'opens_at',
          'student_deadline',
          'title',
          'type',
          'url',
        ].sort()
      );
    }
    expect(JSON.stringify(assignments)).not.toContain('p-spec');
  });

  it('a repo assignment already in the caller’s repository is open, whatever its release date', async () => {
    only([{ ...withDocs, release_at: LATER }]);
    mocks.findForUser.mockResolvedValue([{ assignment: { id: 'a-lab' } }]);

    const [lab] = (await read('STUDENT')).modules[0].assignments;

    expect(lab).toMatchObject({ availability: 'OPEN', opens_at: null });
    expect(lab.materials).toEqual([
      {
        type: 'PAGE',
        id: 'p-spec',
        title: 'Lab spec',
        primary: true,
        url: `${STUDENT_BASE}/pages/p-spec`,
      },
    ]);
  });

  it('a released repo assignment not in the caller’s repository yet is PREPARING', async () => {
    only([LAB, { ...QUIZ, is_published: true }, FORM]);
    mocks.findForUser.mockResolvedValue([]);

    const { assignments } = (await read('STUDENT')).modules[0];

    expect(assignments.map(a => [a.type, a.availability])).toEqual([
      ['REPO', 'PREPARING'],
      ['QUIZ', 'OPEN'],
      ['FORM', 'OPEN'],
    ]);
  });

  it('a released repo assignment for a learner with no git account needs one: no link, no materials', async () => {
    only([
      withDocs,
      { ...QUIZ, is_published: true },
      { ...withDocs, id: 'a-later', release_at: LATER },
    ]);
    mocks.findForUser.mockResolvedValue([]);
    mocks.isLaunchOnlyUser.mockResolvedValueOnce(true);

    const { assignments } = (await read('STUDENT')).modules[0];

    expect(mocks.isLaunchOnlyUser).toHaveBeenCalledWith('user-1');
    expect(assignments.map(a => [a.type, a.availability])).toEqual([
      ['REPO', 'NEEDS_GIT_ACCOUNT'],
      ['QUIZ', 'OPEN'],
      ['REPO', 'SCHEDULED'],
    ]);
    expect(assignments[0]).toMatchObject({ url: null, opens_at: null, materials: [] });
    expect(JSON.stringify(assignments)).not.toContain('p-spec');
  });

  it('links no repository item for a learner with no git account', async () => {
    const repoItem = async () =>
      (await read('STUDENT')).modules[0].items.find(i => i.type === 'REPOSITORY');
    expect((await repoItem())?.url).toContain('/student/');

    mocks.isLaunchOnlyUser.mockResolvedValueOnce(true);
    expect((await repoItem())?.url).toBeNull();
  });

  it('reads only the caller’s own submission rows, in the authorized classroom', async () => {
    await read('STUDENT');

    expect(mocks.findForUser).toHaveBeenCalledTimes(1);
    expect(mocks.findForUser).toHaveBeenCalledWith({
      git_repo: {
        classroom_id: 'class-1',
        OR: [{ student_id: 'user-1' }, { team: { memberships: { some: { user_id: 'user-1' } } } }],
      },
    });
  });

  it('staff get neither field, and no submission rows are read for them', async () => {
    only([{ ...LAB, release_at: LATER }]);

    const [lab] = (await read('OWNER')).modules[0].assignments;

    expect(lab).not.toHaveProperty('availability');
    expect(lab).not.toHaveProperty('opens_at');
    expect(mocks.findForUser).not.toHaveBeenCalled();
    expect(mocks.isLaunchOnlyUser).not.toHaveBeenCalled();
  });
});
