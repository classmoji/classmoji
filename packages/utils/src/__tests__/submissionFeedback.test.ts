import { describe, expect, it } from 'vitest';
import {
  FEEDBACK_PLACES,
  FEEDBACK_PLACES_OFFERED,
  SUBMISSION_FEEDBACK_MAX_CHARS,
  feedbackPlaceRefusal,
  isOwnSubmission,
  normalizeSubmissionFeedback,
  resolveFeedbackPlaceUpdate,
  studentFeedbackView,
  withholdsOwnFeedback,
} from '../submissionFeedback.ts';
import * as barrel from '../index.ts';

describe('the places', () => {
  it('stores three, offers two, caps the text at 10,000', () => {
    expect(FEEDBACK_PLACES).toEqual(['IN_APP', 'PULL_REQUEST', 'ISSUE']);
    expect(FEEDBACK_PLACES_OFFERED).toEqual(['IN_APP', 'ISSUE']);
    expect(SUBMISSION_FEEDBACK_MAX_CHARS).toBe(10_000);
  });

  it('is exported from the package root (the browser entry the form imports)', () => {
    expect(barrel.FEEDBACK_PLACES_OFFERED).toBe(FEEDBACK_PLACES_OFFERED);
    expect(barrel.studentFeedbackView).toBe(studentFeedbackView);
  });
});

describe('normalizeSubmissionFeedback', () => {
  it('normalizes line endings, drops NUL, trims; anything else is empty', () => {
    expect(normalizeSubmissionFeedback('  a\r\nb\rc\u0000d  ')).toBe('a\nb\ncd');
    expect(normalizeSubmissionFeedback('\u0000 \r\n ')).toBe('');
    expect(normalizeSubmissionFeedback(null)).toBe('');
    expect(normalizeSubmissionFeedback(42)).toBe('');
  });
});

describe('feedbackPlaceRefusal (setting a place)', () => {
  it('allows In Classmoji under both modes', () => {
    expect(feedbackPlaceRefusal({ type: 'REPO', submissionMode: 'REPO', place: 'IN_APP' })).toBe(
      null
    );
    expect(feedbackPlaceRefusal({ type: 'REPO', submissionMode: 'ISSUE', place: 'IN_APP' })).toBe(
      null
    );
  });

  it('allows Issue only with issue submission', () => {
    expect(feedbackPlaceRefusal({ type: 'REPO', submissionMode: 'ISSUE', place: 'ISSUE' })).toBe(
      null
    );
    expect(feedbackPlaceRefusal({ type: 'REPO', submissionMode: 'REPO', place: 'ISSUE' })).toBe(
      'issue_needs_issue_mode'
    );
    expect(feedbackPlaceRefusal({ type: 'REPO', submissionMode: null, place: 'ISSUE' })).toBe(
      'issue_needs_issue_mode'
    );
  });

  it('refuses the pull request (not offered yet) and anything unknown', () => {
    expect(
      feedbackPlaceRefusal({ type: 'REPO', submissionMode: 'ISSUE', place: 'PULL_REQUEST' })
    ).toBe('not_offered');
    for (const place of ['in_app', 'EMAIL', '', null, 3]) {
      expect(feedbackPlaceRefusal({ type: 'REPO', submissionMode: 'ISSUE', place })).toBe(
        'unknown_place'
      );
    }
  });

  it('refuses any explicit place on a quiz or form assignment', () => {
    for (const type of ['QUIZ', 'FORM']) {
      expect(feedbackPlaceRefusal({ type, submissionMode: 'ISSUE', place: 'IN_APP' })).toBe(
        'not_repo'
      );
      expect(feedbackPlaceRefusal({ type, submissionMode: 'ISSUE', place: 'ISSUE' })).toBe(
        'not_repo'
      );
    }
  });
});

describe('resolveFeedbackPlaceUpdate', () => {
  const issueRow = { submissionMode: 'ISSUE', feedbackPlace: 'ISSUE' };

  it('resets an Issue place to In Classmoji when the mode moves to push', () => {
    expect(
      resolveFeedbackPlaceUpdate({ type: 'REPO', current: issueRow, submissionMode: 'REPO' })
    ).toEqual({ ok: true, feedbackPlace: 'IN_APP', reset: true });
  });

  it('keeps a valid place sent with the mode change, and refuses an invalid one', () => {
    expect(
      resolveFeedbackPlaceUpdate({
        type: 'REPO',
        current: issueRow,
        submissionMode: 'REPO',
        feedbackPlace: 'IN_APP',
      })
    ).toEqual({ ok: true, feedbackPlace: 'IN_APP', reset: false });
    expect(
      resolveFeedbackPlaceUpdate({
        type: 'REPO',
        current: issueRow,
        submissionMode: 'REPO',
        feedbackPlace: 'ISSUE',
      })
    ).toEqual({ ok: false, reason: 'issue_needs_issue_mode' });
  });

  it('checks a place sent alone against the mode the row has', () => {
    expect(
      resolveFeedbackPlaceUpdate({
        type: 'REPO',
        current: { submissionMode: 'REPO', feedbackPlace: 'IN_APP' },
        feedbackPlace: 'ISSUE',
      })
    ).toEqual({ ok: false, reason: 'issue_needs_issue_mode' });
    expect(
      resolveFeedbackPlaceUpdate({
        type: 'REPO',
        current: { submissionMode: 'ISSUE', feedbackPlace: 'IN_APP' },
        feedbackPlace: 'ISSUE',
      })
    ).toEqual({ ok: true, feedbackPlace: 'ISSUE', reset: false });
  });

  it('writes nothing when nothing calls for it', () => {
    const none = { ok: true, feedbackPlace: undefined, reset: false };
    // Same mode again; a mode change that leaves an In Classmoji place valid;
    // a move to issue submission (In Classmoji stays).
    expect(resolveFeedbackPlaceUpdate({ type: 'REPO', current: issueRow })).toEqual(none);
    expect(
      resolveFeedbackPlaceUpdate({
        type: 'REPO',
        current: { submissionMode: 'ISSUE', feedbackPlace: 'IN_APP' },
        submissionMode: 'REPO',
      })
    ).toEqual(none);
    expect(
      resolveFeedbackPlaceUpdate({
        type: 'REPO',
        current: { submissionMode: 'REPO', feedbackPlace: 'IN_APP' },
        submissionMode: 'ISSUE',
      })
    ).toEqual(none);
  });

  it('refuses a place on a quiz or form row', () => {
    expect(
      resolveFeedbackPlaceUpdate({
        type: 'QUIZ',
        current: { submissionMode: 'ISSUE', feedbackPlace: 'IN_APP' },
        feedbackPlace: 'IN_APP',
      })
    ).toEqual({ ok: false, reason: 'not_repo' });
  });
});

describe('studentFeedbackView', () => {
  const text = {
    body: 'Nice tests.',
    authorName: 'Ada',
    updatedAt: new Date('2026-12-01T10:00:00Z'),
  };
  const released = { grades_released: true, feedback_place: 'IN_APP' };

  it('shows nothing before the grades are released, whatever is stored', () => {
    for (const assignment of [
      { grades_released: false, feedback_place: 'IN_APP' },
      { grades_released: null, feedback_place: 'IN_APP' },
      { feedback_place: 'ISSUE' },
      null,
      undefined,
    ]) {
      expect(
        studentFeedbackView({ assignment, feedback: text, issueUrl: 'https://x/issues/1' })
      ).toBe(null);
    }
  });

  it('In Classmoji: the text, author and time once released, with no grade needed', () => {
    expect(studentFeedbackView({ assignment: released, feedback: text, issueUrl: null })).toEqual({
      place: 'IN_APP',
      text: 'Nice tests.',
      authorName: 'Ada',
      updatedAt: '2026-12-01T10:00:00.000Z',
    });
  });

  it('In Classmoji: nothing without a text', () => {
    expect(studentFeedbackView({ assignment: released, feedback: null, issueUrl: 'u' })).toBe(null);
    expect(
      studentFeedbackView({
        assignment: released,
        feedback: { ...text, body: '   ' },
        issueUrl: null,
      })
    ).toBe(null);
  });

  it('Issue: the link once released, only when there is an issue', () => {
    const issue = { grades_released: true, feedback_place: 'ISSUE' };
    expect(
      studentFeedbackView({
        assignment: issue,
        feedback: text,
        issueUrl: 'https://gh/o/r/issues/4',
      })
    ).toEqual({ place: 'ISSUE', url: 'https://gh/o/r/issues/4' });
    expect(studentFeedbackView({ assignment: issue, feedback: text, issueUrl: null })).toBe(null);
  });

  it('Pull request: nothing yet', () => {
    expect(
      studentFeedbackView({
        assignment: { grades_released: true, feedback_place: 'PULL_REQUEST' },
        feedback: text,
        issueUrl: 'u',
      })
    ).toBe(null);
  });
});

describe('own submission', () => {
  it('is the repo student or a current team member', () => {
    expect(isOwnSubmission('u1', { studentId: 'u1' })).toBe(true);
    expect(isOwnSubmission('u1', { studentId: null, teamMemberIds: ['u2', 'u1'] })).toBe(true);
    expect(isOwnSubmission('u1', { studentId: 'u2', teamMemberIds: ['u3'] })).toBe(false);
    expect(isOwnSubmission(null, { studentId: null })).toBe(false);
    expect(isOwnSubmission('', { studentId: '' })).toBe(false);
  });

  it('is withheld from a staff read until the grades are released', () => {
    expect(withholdsOwnFeedback({ isOwnSubmission: true, gradesReleased: false })).toBe(true);
    expect(withholdsOwnFeedback({ isOwnSubmission: true, gradesReleased: null })).toBe(true);
    expect(withholdsOwnFeedback({ isOwnSubmission: true, gradesReleased: true })).toBe(false);
    expect(withholdsOwnFeedback({ isOwnSubmission: false, gradesReleased: false })).toBe(false);
  });
});
