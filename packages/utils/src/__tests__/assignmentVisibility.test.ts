import { describe, it, expect, vi } from 'vitest';
import {
  isClosed,
  needsTeamTag,
  openToStudents,
  releasedToRepos,
  type AssignmentVisibilityInput,
  scheduledForStudents,
  studentReposDue,
} from '../assignmentVisibility.ts';

const NOW = new Date('2026-10-01T12:00:00Z');
const PAST = new Date('2026-09-30T12:00:00Z');
const FUTURE = new Date('2026-10-08T12:00:00Z');

const quiz = (isPublished: boolean, releaseAt: Date | null): AssignmentVisibilityInput => ({
  type: 'QUIZ',
  is_published: isPublished,
  release_at: releaseAt,
  repository: null,
  form: null,
});

describe('openToStudents — QUIZ', () => {
  const releases: Array<[string, Date | null, boolean]> = [
    ['no release date', null, true],
    ['a release date in the past', PAST, true],
    ['a release date in the future', FUTURE, false],
  ];

  // The assignment owns the quiz's publish state: nothing on the quiz row is
  // read, so a quiz past its close date stays visible (with its scores).
  for (const assignmentPublished of [true, false]) {
    for (const [label, releaseAt, released] of releases) {
      for (const quizzesVisible of [true, false]) {
        const expected = assignmentPublished && released && quizzesVisible;
        it(`${expected ? 'shows' : 'hides'} a quiz, assignment ${
          assignmentPublished ? 'published' : 'unpublished'
        }, ${label}, quizzes ${quizzesVisible ? 'on' : 'off'}`, () => {
          expect(
            openToStudents(quiz(assignmentPublished, releaseAt), NOW, { quizzesVisible })
          ).toBe(expected);
        });
      }
    }
  }

  it('opens exactly at the release time', () => {
    expect(openToStudents(quiz(true, NOW), NOW, { quizzesVisible: true })).toBe(true);
  });

  it('accepts dates as ISO strings', () => {
    expect(
      openToStudents(
        { ...quiz(true, null), release_at: FUTURE.toISOString() },
        NOW.toISOString() as unknown as Date,
        { quizzesVisible: true }
      )
    ).toBe(false);
  });
});

describe('isClosed', () => {
  it('never closes without a date', () => {
    expect(isClosed(null, NOW)).toBe(false);
    expect(isClosed(undefined, NOW)).toBe(false);
  });

  it('is closed from the close time on, not before', () => {
    expect(isClosed(FUTURE, NOW)).toBe(false);
    expect(isClosed(NOW, NOW)).toBe(true);
    expect(isClosed(PAST.toISOString(), NOW)).toBe(true);
  });
});

describe('openToStudents — FORM', () => {
  const form = (status: string, releaseAt: Date | null = null, isPublished = true) => ({
    type: 'FORM',
    is_published: isPublished,
    release_at: releaseAt,
    form: { status },
  });

  it('hides a DRAFT form', () => {
    expect(openToStudents(form('DRAFT'), NOW, { quizzesVisible: true })).toBe(false);
  });

  it('shows an OPEN form and keeps a CLOSED one visible', () => {
    expect(openToStudents(form('OPEN'), NOW, { quizzesVisible: true })).toBe(true);
    expect(openToStudents(form('CLOSED'), NOW, { quizzesVisible: true })).toBe(true);
  });

  it('is not gated on quizzes', () => {
    expect(openToStudents(form('OPEN'), NOW, { quizzesVisible: false })).toBe(true);
  });

  it('waits for its release date', () => {
    expect(openToStudents(form('OPEN', FUTURE), NOW, { quizzesVisible: true })).toBe(false);
    expect(openToStudents(form('OPEN', PAST), NOW, { quizzesVisible: true })).toBe(true);
  });

  it('hides an unpublished form assignment', () => {
    expect(openToStudents(form('OPEN', null, false), NOW, { quizzesVisible: true })).toBe(false);
  });
});

describe('openToStudents — REPO', () => {
  const repo = (repositoryPublished: boolean, releaseAt: Date | null = null) => ({
    type: 'REPO',
    is_published: true,
    release_at: releaseAt,
    repository: { is_published: repositoryPublished },
  });

  it('shows a published assignment in a published repository', () => {
    expect(openToStudents(repo(true), NOW, { quizzesVisible: false })).toBe(true);
  });

  it('hides it once the repository is unpublished after provisioning', () => {
    expect(openToStudents(repo(false), NOW, { quizzesVisible: true })).toBe(false);
  });

  it('does not read release_at: the release job publishes repo assignments', () => {
    expect(openToStudents(repo(true, FUTURE), NOW, { quizzesVisible: true })).toBe(true);
  });

  it('hides an unpublished repo assignment', () => {
    expect(
      openToStudents({ ...repo(true), is_published: false }, NOW, { quizzesVisible: true })
    ).toBe(false);
  });
});

describe('releasedToRepos', () => {
  it('releases a published assignment with no release date (issue: no submission rows)', () => {
    expect(releasedToRepos({ release_at: null, is_published: true }, NOW)).toBe(true);
  });

  it('keeps an undated draft off student repos', () => {
    expect(releasedToRepos({ release_at: null, is_published: false }, NOW)).toBe(false);
  });

  it('releases a scheduled assignment once its date has passed', () => {
    expect(releasedToRepos({ release_at: PAST, is_published: false }, NOW)).toBe(true);
    expect(releasedToRepos({ release_at: NOW.toISOString() }, NOW)).toBe(true);
  });

  it('holds a scheduled assignment until its date', () => {
    expect(releasedToRepos({ release_at: FUTURE, is_published: true }, NOW)).toBe(false);
  });
});

describe('scheduledForStudents: published, ready, release date still ahead', () => {
  const NOW = new Date('2026-11-09T12:00:00Z');
  const LATER = new Date('2026-11-10T19:00:00Z');
  const EARLIER = new Date('2026-11-08T19:00:00Z');
  const ctx = { quizzesVisible: true };
  const repo = (over: Record<string, unknown> = {}) => ({
    type: 'REPO',
    is_published: true,
    release_at: LATER as Date | null,
    repository: { is_published: true },
    ...over,
  });

  it('a published repo assignment on a published repository, releasing later', () => {
    expect(scheduledForStudents(repo(), NOW, ctx)).toBe(true);
  });

  it('not once the date has passed, nor without a date', () => {
    expect(scheduledForStudents(repo({ release_at: EARLIER }), NOW, ctx)).toBe(false);
    expect(scheduledForStudents(repo({ release_at: NOW }), NOW, ctx)).toBe(false);
    expect(scheduledForStudents(repo({ release_at: null }), NOW, ctx)).toBe(false);
  });

  it('not a draft, and not on a draft repository', () => {
    expect(scheduledForStudents(repo({ is_published: false }), NOW, ctx)).toBe(false);
    expect(scheduledForStudents(repo({ repository: { is_published: false } }), NOW, ctx)).toBe(
      false
    );
  });

  it('a quiz only where quizzes are visible; a form only when it is not a draft', () => {
    const quiz = { type: 'QUIZ', is_published: true, release_at: LATER };
    expect(scheduledForStudents(quiz, NOW, ctx)).toBe(true);
    expect(scheduledForStudents(quiz, NOW, { quizzesVisible: false })).toBe(false);
    const form = (status: string) => ({
      type: 'FORM',
      is_published: true,
      release_at: LATER,
      form: { status },
    });
    expect(scheduledForStudents(form('OPEN'), NOW, ctx)).toBe(true);
    expect(scheduledForStudents(form('DRAFT'), NOW, ctx)).toBe(false);
  });
});

describe('studentReposDue: repos are made at the first release', () => {
  const NOW = new Date('2026-11-09T12:00:00Z');
  const LATER = new Date('2026-11-10T19:00:00Z');
  const EARLIER = new Date('2026-11-08T19:00:00Z');

  it('a repository with no assignments is due as soon as it is published', () => {
    expect(studentReposDue([], NOW)).toBe(true);
  });

  it('not while every assignment is scheduled or an undated draft', () => {
    expect(
      studentReposDue(
        [
          { is_published: true, release_at: LATER },
          { is_published: false, release_at: LATER },
          { is_published: false, release_at: null },
        ],
        NOW
      )
    ).toBe(false);
  });

  it('once one is released: published without a date, or its date passed', () => {
    expect(studentReposDue([{ is_published: true, release_at: null }], NOW)).toBe(true);
    expect(studentReposDue([{ is_published: false, release_at: EARLIER }], NOW)).toBe(true);
    expect(
      studentReposDue(
        [
          { is_published: true, release_at: LATER },
          { is_published: true, release_at: EARLIER },
        ],
        NOW
      )
    ).toBe(true);
  });
});

describe('needsTeamTag', () => {
  const repo = (
    over: Partial<{ type: string; team_formation_mode: string | null; tag_id: string | null }>
  ) => ({
    type: 'GROUP',
    team_formation_mode: 'INSTRUCTOR',
    tag_id: null,
    ...over,
  });

  it('refuses an instructor-assigned team repository with no tag and no team repositories', async () => {
    expect(await needsTeamTag(repo({}), () => 0)).toBe(true);
    // A team repository with no mode stored is instructor-assigned too.
    expect(await needsTeamTag(repo({ team_formation_mode: null }), async () => 0)).toBe(true);
  });

  it('lets one with team repositories through: they still get its assignments', async () => {
    expect(await needsTeamTag(repo({}), () => 3)).toBe(false);
  });

  it('never asks for the count when the tag is not needed', async () => {
    const count = vi.fn(() => 0);
    expect(await needsTeamTag(repo({ tag_id: 'tag-1' }), count)).toBe(false);
    expect(await needsTeamTag(repo({ team_formation_mode: 'SELF_FORMED' }), count)).toBe(false);
    expect(await needsTeamTag(repo({ type: 'INDIVIDUAL', team_formation_mode: null }), count)).toBe(
      false
    );
    expect(count).not.toHaveBeenCalled();
  });
});
