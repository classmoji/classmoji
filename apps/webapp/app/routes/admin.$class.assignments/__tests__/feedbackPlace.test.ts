/**
 * Where feedback goes (`feedback_place`) through the assignment form's
 * create and update:
 *
 *   - saved on create and on update, as sent;
 *   - a place the assignment cannot have is refused with a sentence, and on
 *     create BEFORE anything is made (no blank template, no repository, no
 *     assignment), so nothing is left behind without its assignment;
 *   - the service's own refusal (`FeedbackPlaceError`) reads the same;
 *   - the update row lists `feedback_place` among its fields when a mode
 *     moved to push took an Issue place back to In Classmoji, though the
 *     form sent no place; the create row carries the place.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  requireClassroomAdmin: vi.fn(),
  assertClassroomMutationAllowed: vi.fn(),
  loadQuizzesVisible: vi.fn(),
  quizzesVisibleOrThrow: vi.fn(),
  findByIdInClassroom: vi.fn(),
  createInClassroom: vi.fn(),
  updateInClassroom: vi.fn(),
  addClassroomAuditLog: vi.fn(),
  findByClassroomAndTitle: vi.fn(),
  repositoryCreate: vi.fn(),
  createBlankTemplate: vi.fn(),
  openInRepos: vi.fn(),
}));

vi.mock('@classmoji/tasks/assignment-release', () => ({
  openAssignmentInExistingRepos: (...a: unknown[]) => mocks.openInRepos(...a),
}));
vi.mock('~/utils/routeAuth.server', () => ({
  requireClassroomAdmin: (...a: unknown[]) => mocks.requireClassroomAdmin(...a),
  assertClassroomMutationAllowed: (...a: unknown[]) => mocks.assertClassroomMutationAllowed(...a),
}));
vi.mock('~/utils/classroomProFlag.server', () => ({
  loadQuizzesVisible: (...a: unknown[]) => mocks.loadQuizzesVisible(...a),
  quizzesVisibleOrThrow: (...a: unknown[]) => mocks.quizzesVisibleOrThrow(...a),
}));
vi.mock('@classmoji/services', () => ({
  ClassmojiService: {
    assignment: {
      findByIdInClassroom: (...a: unknown[]) => mocks.findByIdInClassroom(...a),
      createInClassroom: (...a: unknown[]) => mocks.createInClassroom(...a),
      updateInClassroom: (...a: unknown[]) => mocks.updateInClassroom(...a),
    },
    repository: {
      findByClassroomAndTitle: (...a: unknown[]) => mocks.findByClassroomAndTitle(...a),
      create: (...a: unknown[]) => mocks.repositoryCreate(...a),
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
vi.mock('~/components/features/assignments/AssignmentsTable', () => ({ default: () => null }));
vi.mock('~/components/features/assignments/AssignmentFormModal', () => ({ default: () => null }));

const route = await import('../route.tsx');

/** The service's refusal, as `assignment.service.ts` throws it. */
class FeedbackPlaceError extends Error {
  reason: string;
  constructor(reason: string) {
    super(`Feedback place refused: ${reason}`);
    this.name = 'FeedbackPlaceError';
    this.reason = reason;
  }
}

const CLASS_SLUG = 'cs52-26f';
const CLASSROOM = {
  id: 'class-1',
  slug: CLASS_SLUG,
  status: 'ACTIVE',
  name: 'CS 52',
  git_organization: { login: 'acme', provider: 'GITHUB' },
};

const post = (name: string, body: Record<string, unknown>) =>
  route.action({
    params: { class: CLASS_SLUG },
    request: new Request(`http://localhost/admin/${CLASS_SLUG}/assignments?/${name}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }),
  } as unknown as Parameters<typeof route.action>[0]);

// What the form posts to create a REPO assignment (AssignmentFormModal submit).
const CREATE = {
  title: 'Lab 1',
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
  quiz_id: null,
  form_id: null,
};

const ISSUE_PLACE_MESSAGE =
  'Feedback on the issue needs an assignment submitted by closing an issue.';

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
  mocks.createBlankTemplate.mockResolvedValue({ fullName: 'acme/lab-1-template' });
  mocks.repositoryCreate.mockResolvedValue({ repository: { id: 'repo-new' } });
  mocks.createInClassroom.mockImplementation(
    async (_id: string, input: Record<string, unknown>) => ({
      id: 'a-new',
      title: input.title,
      type: input.type,
      is_published: false,
      repository_id: input.repository_id ?? null,
      feedback_place: input.feedback_place ?? 'IN_APP',
    })
  );
  mocks.findByIdInClassroom.mockResolvedValue({
    id: 'a-1',
    title: 'Lab 1',
    type: 'REPO',
    is_published: false,
    release_at: null,
  });
  mocks.updateInClassroom.mockResolvedValue({
    id: 'a-1',
    title: 'Lab 1',
    feedbackPlaceReset: false,
  });
  consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  consoleError.mockRestore();
});

describe('create: where feedback goes', () => {
  it('saves the place sent, and the CREATE row carries it', async () => {
    const result = await post('create', {
      ...CREATE,
      submission_mode: 'ISSUE',
      repository_id: 'repo-1',
      feedback_place: 'ISSUE',
    });

    expect(result).toEqual({ success: 'Assignment "Lab 1" created' });
    expect(mocks.createInClassroom).toHaveBeenCalledWith(
      'class-1',
      expect.objectContaining({ feedback_place: 'ISSUE', submission_mode: 'ISSUE' })
    );
    expect(mocks.addClassroomAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'CREATE',
        metadata: expect.objectContaining({
          tool: 'web:assignments.create',
          feedback_place: 'ISSUE',
        }),
      })
    );
  });

  it('refuses Issue on a push assignment BEFORE making a template or repository', async () => {
    const result = await post('create', {
      ...CREATE,
      submission_mode: 'REPO',
      repository_id: null,
      template: '',
      feedback_place: 'ISSUE',
    });

    expect(result).toEqual({ error: ISSUE_PLACE_MESSAGE });
    expect(mocks.createBlankTemplate).not.toHaveBeenCalled();
    expect(mocks.repositoryCreate).not.toHaveBeenCalled();
    expect(mocks.createInClassroom).not.toHaveBeenCalled();
    expect(mocks.addClassroomAuditLog).not.toHaveBeenCalled();
  });

  it('refuses a place that is not offered, and one on a form assignment', async () => {
    expect(
      await post('create', {
        ...CREATE,
        submission_mode: 'REPO',
        repository_id: 'repo-1',
        feedback_place: 'PULL_REQUEST',
      })
    ).toEqual({ error: 'Pick where feedback goes: In Classmoji or the assignment’s issue.' });
    expect(
      await post('create', {
        ...CREATE,
        type: 'FORM',
        form_id: 'form-1',
        feedback_place: 'IN_APP',
      })
    ).toEqual({ error: 'Only repository assignments have a place for feedback.' });
    expect(mocks.createInClassroom).not.toHaveBeenCalled();
  });

  it("words the service's own refusal the same way", async () => {
    mocks.createInClassroom.mockRejectedValue(new FeedbackPlaceError('issue_needs_issue_mode'));
    const result = await post('create', {
      ...CREATE,
      submission_mode: 'ISSUE',
      repository_id: 'repo-1',
      feedback_place: 'ISSUE',
    });
    expect(result).toEqual({ error: ISSUE_PLACE_MESSAGE });
    expect(mocks.addClassroomAuditLog).not.toHaveBeenCalled();
  });

  it('leaves the place out of a form assignment and its row', async () => {
    await post('create', { ...CREATE, type: 'FORM', form_id: 'form-1' });
    const input = mocks.createInClassroom.mock.calls[0][1];
    expect('feedback_place' in input).toBe(false);
    expect('feedback_place' in mocks.addClassroomAuditLog.mock.calls[0][0].metadata).toBe(false);
  });
});

describe('update: where feedback goes', () => {
  it('saves the place sent, and lists it among the fields', async () => {
    const result = await post('update', { id: 'a-1', title: 'Lab 1', feedback_place: 'IN_APP' });

    expect(result).toEqual({ success: 'Assignment "Lab 1" updated' });
    expect(mocks.updateInClassroom).toHaveBeenCalledWith('a-1', 'class-1', {
      title: 'Lab 1',
      feedback_place: 'IN_APP',
    });
    expect(mocks.addClassroomAuditLog.mock.calls[0][0].metadata.fields).toEqual([
      'title',
      'feedback_place',
    ]);
  });

  it('lists feedback_place when a move to push reset an Issue place, though none was sent', async () => {
    mocks.updateInClassroom.mockResolvedValue({
      id: 'a-1',
      title: 'Lab 1',
      feedbackPlaceReset: true,
    });
    await post('update', { id: 'a-1', title: 'Lab 1', submission_mode: 'REPO' });

    expect(mocks.addClassroomAuditLog.mock.calls[0][0].metadata.fields).toEqual([
      'title',
      'submission_mode',
      'feedback_place',
    ]);
  });

  it('lists it once when the place was sent and also reset', async () => {
    mocks.updateInClassroom.mockResolvedValue({
      id: 'a-1',
      title: 'Lab 1',
      feedbackPlaceReset: true,
    });
    await post('update', { id: 'a-1', submission_mode: 'REPO', feedback_place: 'IN_APP' });
    expect(mocks.addClassroomAuditLog.mock.calls[0][0].metadata.fields).toEqual([
      'submission_mode',
      'feedback_place',
    ]);
  });

  it("words the service's refusal, and records nothing", async () => {
    mocks.updateInClassroom.mockRejectedValue(new FeedbackPlaceError('issue_needs_issue_mode'));
    const result = await post('update', { id: 'a-1', feedback_place: 'ISSUE' });
    expect(result).toEqual({ error: ISSUE_PLACE_MESSAGE });
    expect(mocks.addClassroomAuditLog).not.toHaveBeenCalled();
  });

  it('a quiz edit sends no place, and one that names a place is refused as not a repository', async () => {
    mocks.findByIdInClassroom.mockResolvedValue({
      id: 'a-1',
      title: 'Quiz 1',
      type: 'QUIZ',
      is_published: false,
      release_at: null,
    });
    mocks.quizzesVisibleOrThrow.mockResolvedValue(true);
    await post('update', { id: 'a-1', title: 'Quiz 1' });
    expect('feedback_place' in mocks.updateInClassroom.mock.calls[0][2]).toBe(false);
    expect(mocks.addClassroomAuditLog.mock.calls[0][0].metadata.fields).toEqual(['title']);

    mocks.updateInClassroom.mockRejectedValue(new FeedbackPlaceError('not_repo'));
    expect(await post('update', { id: 'a-1', feedback_place: 'IN_APP' })).toEqual({
      error: 'Only repository assignments have a place for feedback.',
    });
  });
});
