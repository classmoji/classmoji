/**
 * Unit tests for `publishAssignment`, the ?/publish named action behind the
 * Publish button on the repos list.
 *
 * Publishing before students enrol is a real workflow: an instructor stages a
 * course pre-term (no roster yet) and expects the repo to be marked published.
 * This used to return `{ error: 'No students found.' }` and leave the repo a
 * draft, so the class could not be staged at all until somebody enrolled —
 * even though the SELF_FORMED branch has always published with nobody enrolled.
 *
 * Publish means "make available to students". Provisioning is deliberately
 * decoupled: joiners get their repos from activate_membership, and Sync
 * backfills. So the assertions are (a) the flag flips, (b) no provisioning is
 * triggered when there is nobody to provision for, and (c) the response is NOT
 * a progress session — the UI renders a progress bar off those counts and must
 * not be handed a zero-work session.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  publishReleased: vi.fn(),
  classroomFindById: vi.fn(),
  repositoryFindById: vi.fn(),
  setPublished: vi.fn(),
  checkTemplate: vi.fn(),
  findUsersByRole: vi.fn(),
  findStudentsWithGitLogin: vi.fn(),
  countStudentsWithoutGitLogin: vi.fn(),
  teamFindByTagId: vi.fn(),
  teamIdsWithoutGitMember: vi.fn(),
  findGitReposByRepository: vi.fn(),
  createRepositoriesTrigger: vi.fn(),
  createPublicToken: vi.fn(),
  findByIdInClassroom: vi.fn(),
  assignmentPublish: vi.fn(),
  quizSourceMaterialAllDraft: vi.fn(),
  quizzesVisibleOrThrow: vi.fn(),
  openInRepos: vi.fn(),
}));

vi.mock('@classmoji/services', () => ({
  ClassmojiService: {
    assignment: {
      publishReleased: (...a: unknown[]) => mocks.publishReleased(...a),
      findByIdInClassroom: (...a: unknown[]) => mocks.findByIdInClassroom(...a),
      publish: (...a: unknown[]) => mocks.assignmentPublish(...a),
    },
    quizAssignment: {
      quizSourceMaterialAllDraft: (...a: unknown[]) => mocks.quizSourceMaterialAllDraft(...a),
    },
    classroom: { findById: (...a: unknown[]) => mocks.classroomFindById(...a) },
    repository: {
      findById: (...a: unknown[]) => mocks.repositoryFindById(...a),
      setPublished: (...a: unknown[]) => mocks.setPublished(...a),
      checkTemplate: (...a: unknown[]) => mocks.checkTemplate(...a),
    },
    classroomMembership: {
      // The whole roster, learners included: Publish must not read it.
      findUsersByRole: (...a: unknown[]) => mocks.findUsersByRole(...a),
      findStudentsWithGitLogin: (...a: unknown[]) => mocks.findStudentsWithGitLogin(...a),
      countStudentsWithoutGitLogin: (...a: unknown[]) => mocks.countStudentsWithoutGitLogin(...a),
    },
    team: {
      findByTagId: (...a: unknown[]) => mocks.teamFindByTagId(...a),
      findTeamIdsWithoutGitMember: (...a: unknown[]) => mocks.teamIdsWithoutGitMember(...a),
    },
    gitRepo: { findByRepository: (...a: unknown[]) => mocks.findGitReposByRepository(...a) },
  },
}));

vi.mock('@classmoji/tasks', () => ({
  default: {
    createRepositoriesTask: { trigger: (...a: unknown[]) => mocks.createRepositoriesTrigger(...a) },
  },
}));

vi.mock('@classmoji/tasks/assignment-release', () => ({
  openAssignmentInExistingRepos: (...a: unknown[]) => mocks.openInRepos(...a),
}));

// Sync's shared helper: not exercised here (syncAssignment.test.ts pins it).
vi.mock('@classmoji/tasks/repo-sync', () => ({ syncRepository: vi.fn() }));

vi.mock('@trigger.dev/sdk', () => ({
  auth: { createPublicToken: (...a: unknown[]) => mocks.createPublicToken(...a) },
}));

vi.mock('~/utils/classroomProFlag.server', () => ({
  quizzesVisibleOrThrow: (...a: unknown[]) => mocks.quizzesVisibleOrThrow(...a),
}));

const { publishAssignment, publishAssignmentAndRepository } = await import('../helpers.ts');

const CLASSROOM_SLUG = 'cs52-26f';
const CLASSROOM_ID = 'class-1';
const REPOSITORY_ID = 'repo-1';

const repositoryRow = (overrides: Record<string, unknown> = {}) => ({
  id: REPOSITORY_ID,
  classroom_id: CLASSROOM_ID,
  title: 'Lab 1',
  slug: 'lab-1',
  type: 'INDIVIDUAL',
  is_published: false,
  assignments: [],
  ...overrides,
});

const publish = () =>
  publishAssignment(CLASSROOM_SLUG, CLASSROOM_ID, REPOSITORY_ID, 'user-1') as Promise<{
    error?: string;
    info?: string;
    success?: string;
    triggerSession?: unknown;
  }>;

beforeEach(() => {
  for (const m of Object.values(mocks)) m.mockReset();

  mocks.classroomFindById.mockResolvedValue({ id: CLASSROOM_ID, slug: CLASSROOM_SLUG });
  mocks.repositoryFindById.mockResolvedValue(repositoryRow());
  mocks.setPublished.mockResolvedValue({ changed: true });
  mocks.checkTemplate.mockResolvedValue({ ok: true });
  mocks.findStudentsWithGitLogin.mockResolvedValue([]);
  mocks.countStudentsWithoutGitLogin.mockResolvedValue(0);
  mocks.teamFindByTagId.mockResolvedValue([]);
  mocks.teamIdsWithoutGitMember.mockResolvedValue(new Set());
  mocks.findGitReposByRepository.mockResolvedValue([]);
  mocks.createRepositoriesTrigger.mockResolvedValue({ id: 'run-1' });
  mocks.createPublicToken.mockResolvedValue('token-1');
});

describe('publishAssignment — empty roster (pre-term staging)', () => {
  it('publishes an INDIVIDUAL repo with no students instead of erroring', async () => {
    const result = await publish();

    expect(result.error).toBeUndefined();
    expect(result.success).toBeDefined();
    expect(mocks.setPublished).toHaveBeenCalledWith(REPOSITORY_ID, true, CLASSROOM_ID);
  });

  it('triggers no repo provisioning when there is nobody to provision for', async () => {
    await publish();

    expect(mocks.createRepositoriesTrigger).not.toHaveBeenCalled();
  });

  it('does not hand the UI a progress session with no work in it', async () => {
    const result = await publish();

    expect(result.triggerSession).toBeUndefined();
  });

  it('publishes a class of learners with no git login, reading no roster', async () => {
    // Enrolled students, none with a git account on the classroom's provider
    // (learners an LMS launch enrolled): no login to create a repo under.
    const result = await publish();

    expect(mocks.findStudentsWithGitLogin).toHaveBeenCalledWith(CLASSROOM_ID);
    expect(mocks.findUsersByRole).not.toHaveBeenCalled();
    expect(mocks.setPublished).toHaveBeenCalledWith(REPOSITORY_ID, true, CLASSROOM_ID);
    expect(mocks.createRepositoriesTrigger).not.toHaveBeenCalled();
    expect(result.success).toBeDefined();
  });

  it('on Gitlab, says how many students have yet to connect Gitlab', async () => {
    mocks.classroomFindById.mockResolvedValue({
      id: CLASSROOM_ID,
      slug: CLASSROOM_SLUG,
      git_organization: { provider: 'GITLAB' },
    });
    mocks.countStudentsWithoutGitLogin.mockResolvedValue(2);

    const result = await publish();

    expect(mocks.countStudentsWithoutGitLogin).toHaveBeenCalledWith(CLASSROOM_ID);
    expect(result.info).toContain('2 students skipped: no Gitlab account connected yet.');
  });

  it('says students only find a repository no assignment uses under Repositories', async () => {
    mocks.repositoryFindById.mockResolvedValue(
      repositoryRow({ type: 'GROUP', team_formation_mode: 'INSTRUCTOR', tag_id: 'tag-1' })
    );

    const result = await publish();

    expect(result.success).toBeDefined();
    expect(result.info).toMatch(/only see it under Repositories/);
  });

  it('neither sends nor counts a team of learners only', async () => {
    mocks.repositoryFindById.mockResolvedValue(
      repositoryRow({
        type: 'GROUP',
        team_formation_mode: 'INSTRUCTOR',
        tag_id: 'tag-1',
        assignments: [{ id: 'a-1', release_at: null, is_published: true }],
      })
    );
    mocks.teamFindByTagId.mockResolvedValue([
      { id: 't-1', slug: 'learners' },
      { id: 't-2', slug: 'team-b' },
    ]);
    mocks.teamIdsWithoutGitMember.mockResolvedValue(new Set(['t-1']));

    const result = await publish();

    expect(mocks.teamIdsWithoutGitMember).toHaveBeenCalledWith(CLASSROOM_ID);
    expect(mocks.createRepositoriesTrigger.mock.calls[0][0]).toMatchObject({
      logins: ['team-b'],
    });
    expect(result.triggerSession).toMatchObject({ numReposToCreate: 2 });
  });

  it('publishes an instructor-assigned GROUP repo with no teams yet', async () => {
    mocks.repositoryFindById.mockResolvedValue(
      repositoryRow({
        type: 'GROUP',
        team_formation_mode: 'INSTRUCTOR',
        tag_id: 'tag-1',
        // An assignment uses it, so the publish has no note to add.
        assignments: [{ id: 'a-1', release_at: null }],
      })
    );

    const result = await publish();

    expect(result.info).toBeUndefined();
    // The tag's teams are read inside the repository's own classroom.
    expect(mocks.teamFindByTagId).toHaveBeenCalledExactlyOnceWith(CLASSROOM_ID, 'tag-1');
    expect(mocks.setPublished).toHaveBeenCalledWith(REPOSITORY_ID, true, CLASSROOM_ID);
    expect(mocks.createRepositoriesTrigger).not.toHaveBeenCalled();
  });

  it('refuses an instructor-assigned GROUP repo with no tag and publishes nothing', async () => {
    mocks.repositoryFindById.mockResolvedValue(
      repositoryRow({
        type: 'GROUP',
        team_formation_mode: 'INSTRUCTOR',
        tag_id: null,
        assignments: [{ id: 'a-1', release_at: null }],
      })
    );

    const result = await publish();

    expect(result).toEqual({ error: 'Pick the team tag whose teams each get a repository.' });
    expect(mocks.teamFindByTagId).not.toHaveBeenCalled();
    expect(mocks.setPublished).not.toHaveBeenCalled();
    expect(mocks.publishReleased).not.toHaveBeenCalled();
    expect(mocks.createRepositoriesTrigger).not.toHaveBeenCalled();
  });

  it('publishes a SELF_FORMED repo with no students and releases its due assignments', async () => {
    mocks.repositoryFindById.mockResolvedValue(
      repositoryRow({ type: 'GROUP', team_formation_mode: 'SELF_FORMED' })
    );

    const result = await publish();

    expect(result.success).toBeDefined();
    expect(mocks.setPublished).toHaveBeenCalledWith(REPOSITORY_ID, true, CLASSROOM_ID);
    // No per-team provisioning happens here (teams form later), so the
    // assignments whose release date has passed are published directly.
    expect(mocks.publishReleased).toHaveBeenCalledWith(REPOSITORY_ID);
    expect(mocks.createRepositoriesTrigger).not.toHaveBeenCalled();
  });
});

describe('publishAssignment — populated roster (no regression)', () => {
  it('provisions every enrolled student and publishes', async () => {
    mocks.findStudentsWithGitLogin.mockResolvedValue([
      { id: 'u-1', login: 'student-a' },
      { id: 'u-2', login: 'student-b' },
    ]);

    const result = await publish();

    expect(mocks.createRepositoriesTrigger).toHaveBeenCalledTimes(1);
    expect(mocks.createRepositoriesTrigger.mock.calls[0][0]).toMatchObject({
      logins: ['student-a', 'student-b'],
      assignmentTitle: 'Lab 1',
      org: CLASSROOM_SLUG,
    });
    expect(mocks.setPublished).toHaveBeenCalledWith(REPOSITORY_ID, true, CLASSROOM_ID);
    expect(result.triggerSession).toBeDefined();
  });

  it('re-publishes without provisioning when repos already exist', async () => {
    mocks.findGitReposByRepository.mockResolvedValue([{ id: 'gitrepo-1' }]);

    const result = await publish();

    expect(result.success).toContain('re-published');
    expect(mocks.createRepositoriesTrigger).not.toHaveBeenCalled();
  });

  it('says whether a publish changed the flag: a repeat on a published repository did not', async () => {
    mocks.findGitReposByRepository.mockResolvedValue([{ id: 'gitrepo-1' }]);
    const first = { changed: false };
    await publishAssignment(CLASSROOM_SLUG, CLASSROOM_ID, REPOSITORY_ID, 'user-1', first);
    expect(first.changed).toBe(true);

    mocks.setPublished.mockResolvedValue({ changed: false });
    const repeat = { changed: false };
    const result = await publishAssignment(
      CLASSROOM_SLUG,
      CLASSROOM_ID,
      REPOSITORY_ID,
      'user-1',
      repeat
    );
    expect(repeat.changed).toBe(false);
    // The answer is the same either way.
    expect(result).toMatchObject({ success: expect.stringContaining('re-published') });
  });

  it('refuses a repository belonging to another classroom', async () => {
    mocks.repositoryFindById.mockResolvedValue(repositoryRow({ classroom_id: 'other-class' }));

    await expect(publish()).rejects.toThrow();
    expect(mocks.setPublished).not.toHaveBeenCalled();
  });
});

/**
 * A template provisioning cannot clone used to surface only later, once per
 * student, in create_git_repos runs the instructor never saw. Publish now asks
 * repository.checkTemplate first and hands its refusal to the UI's error toast.
 */
describe('publishAssignment: template check', () => {
  beforeEach(() => {
    mocks.repositoryFindById.mockResolvedValue(repositoryRow({ template: 'boids-starter' }));
    mocks.findStudentsWithGitLogin.mockResolvedValue([{ id: 'u-1', login: 'student-a' }]);
  });

  it('refuses an empty template and publishes nothing', async () => {
    mocks.repositoryFindById.mockResolvedValue(repositoryRow({ template: '' }));
    mocks.checkTemplate.mockResolvedValue({
      ok: false,
      reason: 'TEMPLATE_EMPTY',
      error: 'This repository has no template repository. Choose one before publishing.',
    });

    const result = await publish();

    expect(mocks.checkTemplate).toHaveBeenCalledWith('', CLASSROOM_ID);
    expect(result.error).toContain('no template repository');
    expect(mocks.setPublished).not.toHaveBeenCalled();
    expect(mocks.createRepositoriesTrigger).not.toHaveBeenCalled();
  });

  it('refuses an unreachable template and publishes nothing', async () => {
    mocks.checkTemplate.mockResolvedValue({
      ok: false,
      reason: 'TEMPLATE_UNREACHABLE',
      error: "The template repository uniglos/boids-starter can't be found on Github.",
    });

    const result = await publish();

    expect(result.error).toContain('uniglos/boids-starter');
    expect(mocks.setPublished).not.toHaveBeenCalled();
    expect(mocks.createRepositoriesTrigger).not.toHaveBeenCalled();
  });

  it('publishes and provisions when the template is reachable', async () => {
    const result = await publish();

    expect(mocks.checkTemplate).toHaveBeenCalledExactlyOnceWith('boids-starter', CLASSROOM_ID);
    expect(result.error).toBeUndefined();
    expect(mocks.setPublished).toHaveBeenCalledWith(REPOSITORY_ID, true, CLASSROOM_ID);
    expect(mocks.createRepositoriesTrigger).toHaveBeenCalledTimes(1);
  });

  it('does not re-check the template on a re-publish of existing repos', async () => {
    mocks.findGitReposByRepository.mockResolvedValue([{ id: 'gitrepo-1' }]);

    await publish();

    expect(mocks.checkTemplate).not.toHaveBeenCalled();
    expect(mocks.setPublished).toHaveBeenCalledWith(REPOSITORY_ID, true, CLASSROOM_ID);
  });
});

describe('publishAssignmentAndRepository — a quiz assignment', () => {
  const QUIZ_ASSIGNMENT = {
    id: 'asg-quiz',
    type: 'QUIZ',
    title: 'Recursion check',
    quiz_id: 'quiz-1',
    repository_id: null,
  };

  beforeEach(() => {
    mocks.findByIdInClassroom.mockResolvedValue(QUIZ_ASSIGNMENT);
    mocks.assignmentPublish.mockResolvedValue(undefined);
    mocks.quizSourceMaterialAllDraft.mockResolvedValue(false);
  });

  it('publishes nothing where the classroom shows no quizzes: there is no quiz to publish', async () => {
    mocks.quizzesVisibleOrThrow.mockResolvedValue(false);

    const thrown = await publishAssignmentAndRepository(
      CLASSROOM_SLUG,
      CLASSROOM_ID,
      'asg-quiz',
      'user-1'
    ).catch((e: unknown) => e);

    expect(thrown).toBeInstanceOf(Response);
    expect((thrown as Response).status).toBe(404);
    expect(mocks.quizzesVisibleOrThrow).toHaveBeenCalledWith(CLASSROOM_ID);
    expect(mocks.assignmentPublish).not.toHaveBeenCalled();
  });

  it('publishes it where quizzes show', async () => {
    mocks.quizzesVisibleOrThrow.mockResolvedValue(true);

    await publishAssignmentAndRepository(CLASSROOM_SLUG, CLASSROOM_ID, 'asg-quiz', 'user-1');

    expect(mocks.assignmentPublish).toHaveBeenCalledWith('asg-quiz');
  });
});

describe('publishAssignmentAndRepository: a team repository with no tag', () => {
  it('refuses before publishing anything: the assignment stays a draft', async () => {
    mocks.findByIdInClassroom.mockResolvedValue({
      id: 'asg-team',
      type: 'REPO',
      title: 'Team lab',
      repository_id: REPOSITORY_ID,
    });
    mocks.repositoryFindById.mockResolvedValue(
      repositoryRow({ type: 'GROUP', team_formation_mode: 'INSTRUCTOR', tag_id: null })
    );

    const result = await publishAssignmentAndRepository(
      CLASSROOM_SLUG,
      CLASSROOM_ID,
      'asg-team',
      'user-1'
    );

    expect(result).toEqual({ error: 'Pick the team tag whose teams each get a repository.' });
    expect(mocks.findGitReposByRepository).toHaveBeenCalledWith(CLASSROOM_SLUG, REPOSITORY_ID);
    expect(mocks.assignmentPublish).not.toHaveBeenCalled();
    expect(mocks.setPublished).not.toHaveBeenCalled();
    expect(mocks.createRepositoriesTrigger).not.toHaveBeenCalled();
  });

  it('publishes it with the repository when its team repositories exist, as Publish does', async () => {
    mocks.findByIdInClassroom.mockResolvedValue({
      id: 'asg-team',
      type: 'REPO',
      title: 'Team lab',
      repository_id: REPOSITORY_ID,
    });
    mocks.repositoryFindById.mockResolvedValue(
      repositoryRow({ type: 'GROUP', team_formation_mode: 'INSTRUCTOR', tag_id: null })
    );
    mocks.findGitReposByRepository.mockResolvedValue([{ id: 'gitrepo-1' }]);
    mocks.openInRepos.mockResolvedValue({ queued: 1, sessionId: 'sess-1' });

    const result = (await publishAssignmentAndRepository(
      CLASSROOM_SLUG,
      CLASSROOM_ID,
      'asg-team',
      'user-1'
    )) as { error?: string };

    expect(result.error).toBeUndefined();
    expect(mocks.assignmentPublish).toHaveBeenCalledWith('asg-team');
    expect(mocks.setPublished).toHaveBeenCalledWith(REPOSITORY_ID, true, CLASSROOM_ID);
    expect(mocks.createRepositoriesTrigger).not.toHaveBeenCalled();
  });
});

describe('publishAssignmentAndRepository: a repo assignment in a published repository', () => {
  const REPO_ASSIGNMENT = {
    id: 'asg-repo',
    type: 'REPO',
    title: 'ECSA: Wordle Mobile',
    repository_id: REPOSITORY_ID,
  };

  beforeEach(() => {
    mocks.findByIdInClassroom.mockResolvedValue(REPO_ASSIGNMENT);
    mocks.repositoryFindById.mockResolvedValue(repositoryRow({ is_published: true }));
    mocks.assignmentPublish.mockResolvedValue(undefined);
  });

  const run = () =>
    publishAssignmentAndRepository(CLASSROOM_SLUG, CLASSROOM_ID, 'asg-repo', 'user-1') as Promise<{
      error?: string;
      success?: string;
      triggerSession?: { id: string; numReposToCreate: number; numIssuesToCreate: number };
    }>;

  it('publishes, then opens it in the existing repos through the shared operation', async () => {
    mocks.openInRepos.mockResolvedValue({ queued: 38, sessionId: 'sess-1' });

    const result = await run();

    expect(mocks.assignmentPublish).toHaveBeenCalledWith('asg-repo');
    expect(mocks.openInRepos).toHaveBeenCalledWith({
      classroomId: CLASSROOM_ID,
      assignmentId: 'asg-repo',
    });
    expect(mocks.assignmentPublish.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.openInRepos.mock.invocationCallOrder[0]
    );
    // The repository is already out: no repo provisioning.
    expect(mocks.createRepositoriesTrigger).not.toHaveBeenCalled();
    expect(result.triggerSession).toEqual({
      accessToken: 'token-1',
      id: 'sess-1',
      numReposToCreate: 0,
      numIssuesToCreate: 76,
    });
    expect(mocks.createPublicToken).toHaveBeenCalledWith({
      scopes: { read: { tags: ['session_sess-1'] } },
    });
  });

  it('says published when there was nothing to open', async () => {
    mocks.openInRepos.mockResolvedValue({ queued: 0, sessionId: 'sess-1', reason: 'none_missing' });

    const result = await run();

    expect(result).toEqual({ success: 'Assignment "ECSA: Wordle Mobile" published' });
  });

  it('reports a trigger failure instead of throwing', async () => {
    mocks.openInRepos.mockRejectedValue(new Error('trigger down'));
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});

    const result = await run();

    expect(result.error).toMatch(/Use Sync/);
    expect(result.triggerSession).toBeUndefined();
    error.mockRestore();
  });
});
