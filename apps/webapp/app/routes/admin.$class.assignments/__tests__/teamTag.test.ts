/**
 * The team tag of a repository made by the assignment form's create:
 *
 *   - it must be one of this classroom's tags: any other value (another
 *     classroom's tag, a value that is not a string) is refused with the
 *     repository form's sentence BEFORE anything is made (no blank template,
 *     no repository, no assignment) and records nothing;
 *   - instructor-assigned teams need one, also before anything is made;
 *   - the classroom's own tag is written to the new repository; a
 *     student-formed team repository with no tag and an individual one are
 *     unaffected (an individual repository never takes a tag).
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  requireClassroomAdmin: vi.fn(),
  assertClassroomMutationAllowed: vi.fn(),
  loadQuizzesVisible: vi.fn(),
  quizzesVisibleOrThrow: vi.fn(),
  createInClassroom: vi.fn(),
  addClassroomAuditLog: vi.fn(),
  findByClassroomAndTitle: vi.fn(),
  repositoryCreate: vi.fn(),
  createBlankTemplate: vi.fn(),
  isClassroomTag: vi.fn(),
  recordRefusal: vi.fn(),
  recordMutationRefusal: vi.fn(),
}));

vi.mock('@classmoji/tasks/assignment-release', () => ({
  openAssignmentInExistingRepos: vi.fn(),
}));
vi.mock('~/utils/routeAuth.server', () => ({
  requireClassroomAdmin: (...a: unknown[]) => mocks.requireClassroomAdmin(...a),
  assertClassroomMutationAllowed: (...a: unknown[]) => mocks.assertClassroomMutationAllowed(...a),
}));
vi.mock('@classmoji/auth/refusal-audit', () => ({
  recordMutationRefusal: (...a: unknown[]) => mocks.recordMutationRefusal(...a),
  recordRefusal: (...a: unknown[]) => mocks.recordRefusal(...a),
}));
vi.mock('~/utils/classroomProFlag.server', () => ({
  loadQuizzesVisible: (...a: unknown[]) => mocks.loadQuizzesVisible(...a),
  quizzesVisibleOrThrow: (...a: unknown[]) => mocks.quizzesVisibleOrThrow(...a),
}));
vi.mock('@classmoji/services', () => ({
  ClassmojiService: {
    assignment: {
      createInClassroom: (...a: unknown[]) => mocks.createInClassroom(...a),
    },
    repository: {
      findByClassroomAndTitle: (...a: unknown[]) => mocks.findByClassroomAndTitle(...a),
      create: (...a: unknown[]) => mocks.repositoryCreate(...a),
    },
    organizationTag: {
      isClassroomTag: (...a: unknown[]) => mocks.isClassroomTag(...a),
    },
    templateImport: {
      createBlankTemplateRepository: (...a: unknown[]) => mocks.createBlankTemplate(...a),
    },
  },
}));
vi.mock('~/utils/helpers', () => ({
  addClassroomAuditLog: (...a: unknown[]) => mocks.addClassroomAuditLog(...a),
}));
vi.mock('~/components', () => ({ SearchInput: () => null }));
vi.mock('~/components/features/assignments/AssignmentsTable', () => ({
  default: () => null,
}));
vi.mock('~/components/features/assignments/AssignmentFormModal', () => ({
  default: () => null,
}));

const route = await import('../route.tsx');

const CLASS_SLUG = 'cs52-26f';
const CLASSROOM = {
  id: 'class-x',
  slug: CLASS_SLUG,
  status: 'ACTIVE',
  name: 'CS 52',
  git_organization: { login: 'acme', provider: 'GITHUB' },
};
const OWN_TAG = 'tag-of-x';
const OTHER_CLASSROOM_TAG = 'tag-of-y';
const NOT_OURS = 'Please choose a team tag from this classroom.';

const post = (body: Record<string, unknown>) =>
  route.action({
    params: { class: CLASS_SLUG },
    request: new Request(`http://localhost/admin/${CLASS_SLUG}/assignments?/create`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }),
  } as unknown as Parameters<typeof route.action>[0]);

// What the form posts to create a REPO assignment with a new team repository
// (AssignmentFormModal submit), no template picked.
const TEAM_CREATE = {
  title: 'Team Lab',
  weight: 10,
  is_extra_credit: false,
  release_at: null,
  student_deadline: null,
  grader_deadline: null,
  tokens_per_hour: null,
  description: '',
  page_ids: [],
  slide_ids: [],
  module_id: 'mod-1',
  type: 'REPO',
  submission_mode: 'REPO',
  repository_id: null,
  quiz_id: null,
  form_id: null,
  repository_type: 'GROUP',
  team_formation_mode: 'INSTRUCTOR',
  max_team_size: null,
};

const nothingMade = () => {
  expect(mocks.createBlankTemplate).not.toHaveBeenCalled();
  expect(mocks.repositoryCreate).not.toHaveBeenCalled();
  expect(mocks.createInClassroom).not.toHaveBeenCalled();
  expect(mocks.addClassroomAuditLog).not.toHaveBeenCalled();
  expect(mocks.recordRefusal).not.toHaveBeenCalled();
};

/** The data the repository was created with. */
const createdWith = () => mocks.repositoryCreate.mock.calls[0][0] as Record<string, unknown>;

let consoleError: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  for (const m of Object.values(mocks)) m.mockReset();
  mocks.requireClassroomAdmin.mockResolvedValue({
    userId: 'owner-1',
    classroom: CLASSROOM,
    membership: { role: 'OWNER' },
  });
  mocks.loadQuizzesVisible.mockResolvedValue(true);
  mocks.findByClassroomAndTitle.mockResolvedValue(null);
  mocks.createBlankTemplate.mockResolvedValue({ fullName: 'acme/team-lab' });
  mocks.repositoryCreate.mockResolvedValue({ repository: { id: 'repo-new' } });
  // As the service answers it: a string id of one of the classroom's tags.
  mocks.isClassroomTag.mockImplementation(
    async (tagId: unknown, classroomId: string) =>
      typeof tagId === 'string' && tagId === OWN_TAG && classroomId === CLASSROOM.id
  );
  mocks.createInClassroom.mockImplementation(
    async (_id: string, input: Record<string, unknown>) => ({
      id: 'a-new',
      title: input.title,
      type: input.type,
      is_published: false,
      repository_id: input.repository_id ?? null,
      feedback_place: 'IN_APP',
    })
  );
  consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  consoleError.mockRestore();
});

describe('create: the team tag of a new repository', () => {
  it("refuses another classroom's tag before anything is made", async () => {
    const result = await post({ ...TEAM_CREATE, tag_id: OTHER_CLASSROOM_TAG });

    expect(result).toEqual({ error: NOT_OURS });
    expect(mocks.isClassroomTag).toHaveBeenCalledExactlyOnceWith(OTHER_CLASSROOM_TAG, 'class-x');
    nothingMade();
  });

  it('refuses a tag that is not a string the same way', async () => {
    for (const tag_id of [42, { id: OWN_TAG }, [OWN_TAG], true]) {
      expect(await post({ ...TEAM_CREATE, tag_id })).toEqual({
        error: NOT_OURS,
      });
    }
    nothingMade();
  });

  it("refuses another classroom's tag on a student-formed team repository too", async () => {
    const result = await post({
      ...TEAM_CREATE,
      team_formation_mode: 'SELF_FORMED',
      tag_id: OTHER_CLASSROOM_TAG,
    });

    expect(result).toEqual({ error: NOT_OURS });
    nothingMade();
  });

  it('asks for a tag for instructor-assigned teams before anything is made', async () => {
    const result = await post({ ...TEAM_CREATE, tag_id: null });

    expect(result).toEqual({
      error: 'Pick the team tag whose teams each get a repository.',
    });
    expect(mocks.isClassroomTag).not.toHaveBeenCalled();
    nothingMade();
  });

  it('treats a team repository with no mode named as instructor-assigned: a tag is required', async () => {
    for (const team_formation_mode of [undefined, null]) {
      const result = await post({ ...TEAM_CREATE, team_formation_mode, tag_id: null });
      expect(result).toEqual({
        error: 'Pick the team tag whose teams each get a repository.',
      });
    }
    expect(mocks.isClassroomTag).not.toHaveBeenCalled();
    nothingMade();
  });

  it('writes the instructor-assigned mode with the tag when no mode is named', async () => {
    const result = await post({ ...TEAM_CREATE, team_formation_mode: undefined, tag_id: OWN_TAG });

    expect(result).toEqual({ success: 'Assignment "Team Lab" created' });
    expect(createdWith()).toEqual(
      expect.objectContaining({ team_formation_mode: 'INSTRUCTOR', tag_id: OWN_TAG })
    );
  });

  it("writes the classroom's own tag to the new repository", async () => {
    const result = await post({ ...TEAM_CREATE, tag_id: OWN_TAG });

    expect(result).toEqual({ success: 'Assignment "Team Lab" created' });
    expect(createdWith()).toEqual(
      expect.objectContaining({
        classroom_id: 'class-x',
        type: 'GROUP',
        team_formation_mode: 'INSTRUCTOR',
        tag_id: OWN_TAG,
      })
    );
    expect(mocks.createInClassroom).toHaveBeenCalledWith(
      'class-x',
      expect.objectContaining({ repository_id: 'repo-new' })
    );
  });

  it('makes a student-formed team repository with no tag, as before', async () => {
    const result = await post({
      ...TEAM_CREATE,
      team_formation_mode: 'SELF_FORMED',
      tag_id: null,
    });

    expect(result).toEqual({ success: 'Assignment "Team Lab" created' });
    expect(mocks.isClassroomTag).not.toHaveBeenCalled();
    expect(createdWith()).toEqual(
      expect.objectContaining({
        type: 'GROUP',
        team_formation_mode: 'SELF_FORMED',
        tag_id: null,
      })
    );
  });

  it('gives an individual repository no tag, whatever the body names', async () => {
    const result = await post({
      ...TEAM_CREATE,
      repository_type: undefined,
      team_formation_mode: undefined,
      tag_id: OTHER_CLASSROOM_TAG,
    });

    expect(result).toEqual({ success: 'Assignment "Team Lab" created' });
    expect(mocks.isClassroomTag).not.toHaveBeenCalled();
    expect(createdWith()).toEqual(expect.objectContaining({ type: 'INDIVIDUAL' }));
    expect(createdWith()).not.toHaveProperty('tag_id');
  });
});

// What the form posts to create a file upload assignment its teams submit together.
const TEAM_UPLOAD = {
  title: 'Team report',
  weight: 10,
  is_extra_credit: false,
  release_at: null,
  student_deadline: null,
  grader_deadline: null,
  tokens_per_hour: null,
  description: '',
  page_ids: [],
  slide_ids: [],
  module_id: 'mod-1',
  type: 'SUBMISSION',
  submission_mode: 'ISSUE',
  repository_id: null,
  quiz_id: null,
  form_id: null,
};

describe('create: the team tag of a file upload assignment', () => {
  it("refuses another classroom's tag, and a value that is not a tag id, before anything is made", async () => {
    for (const team_tag_id of [OTHER_CLASSROOM_TAG, 42, { id: OWN_TAG }]) {
      expect(await post({ ...TEAM_UPLOAD, team_tag_id })).toEqual({ error: NOT_OURS });
    }
    nothingMade();
  });

  it('refuses a team tag on an assignment that is not a file upload', async () => {
    expect(
      await post({ ...TEAM_UPLOAD, type: 'FORM', form_id: 'form-1', team_tag_id: OWN_TAG })
    ).toEqual({
      error: NOT_OURS,
    });
    nothingMade();
  });

  it("hands the classroom's own tag to the service and records it", async () => {
    mocks.createInClassroom.mockImplementation(
      async (_id: string, input: Record<string, unknown>) => ({
        id: 'a-new',
        title: input.title,
        type: input.type,
        is_published: false,
        repository_id: null,
        team_tag_id: input.team_tag_id ?? null,
        feedback_place: 'IN_APP',
      })
    );
    const result = await post({ ...TEAM_UPLOAD, team_tag_id: OWN_TAG });

    expect(result).toEqual({ success: 'Assignment "Team report" created' });
    expect(mocks.createInClassroom.mock.calls[0]![1]).toMatchObject({
      type: 'SUBMISSION',
      team_tag_id: OWN_TAG,
    });
    expect(mocks.addClassroomAuditLog.mock.calls[0]![0].metadata).toMatchObject({
      team_tag_id: OWN_TAG,
    });
    expect(mocks.repositoryCreate).not.toHaveBeenCalled();
  });

  it('makes an individual file upload when no tag is named', async () => {
    expect(await post({ ...TEAM_UPLOAD, team_tag_id: null })).toEqual({
      success: 'Assignment "Team report" created',
    });
    expect(mocks.isClassroomTag).not.toHaveBeenCalled();
    expect(mocks.addClassroomAuditLog.mock.calls[0]![0].metadata).not.toHaveProperty('team_tag_id');
  });

  it('never takes a team tag on update', async () => {
    const source = await import('node:fs').then(fs =>
      fs.readFileSync(new URL('../route.tsx', import.meta.url), 'utf8')
    );
    const formFields = source.slice(
      source.indexOf('const FORM_FIELDS'),
      source.indexOf('const CREATE_FIELDS')
    );
    expect(formFields).not.toContain('team_tag_id');
  });
});
