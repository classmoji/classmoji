import { describe, expect, it } from 'vitest';
import { needsAttention, type NeedsAttentionSubmission } from '../gradingNeedsAttention';

const submission = (
  overrides: Partial<NeedsAttentionSubmission> = {}
): NeedsAttentionSubmission => ({
  status: 'OPEN',
  grades: [],
  assignment: { grader_deadline: null },
  ...overrides,
});

describe('needsAttention', () => {
  it('is false for anything already graded', () => {
    expect(needsAttention(submission({ status: 'CLOSED', grades: [{ id: 'g1' }] }))).toBe(false);
    expect(
      needsAttention(
        submission({
          grades: [{ id: 'g1' }],
          assignment: { grader_deadline: '2000-01-01' },
        })
      )
    ).toBe(false);
  });

  it('is true for a submitted (CLOSED) submission with no grade yet', () => {
    expect(needsAttention(submission({ status: 'CLOSED', grades: [] }))).toBe(true);
  });

  it('is false for an ungraded submission that is still OPEN (not submitted) with no deadline passed', () => {
    expect(needsAttention(submission({ status: 'OPEN', grades: [] }))).toBe(false);
  });

  it('is true for an ungraded submission whose grader_deadline has passed, whatever its status', () => {
    expect(
      needsAttention(
        submission({ status: 'OPEN', grades: [], assignment: { grader_deadline: '2000-01-01' } })
      )
    ).toBe(true);
  });

  it('is false for an ungraded submission whose grader_deadline is still ahead', () => {
    expect(
      needsAttention(
        submission({
          status: 'OPEN',
          grades: [],
          assignment: { grader_deadline: '2999-01-01' },
        })
      )
    ).toBe(false);
  });

  it('treats a null grades array the same as an empty one', () => {
    expect(needsAttention(submission({ status: 'CLOSED', grades: null }))).toBe(true);
  });

  it('is true for an open regrade request, whatever its grade or deadline', () => {
    expect(
      needsAttention(
        submission({
          status: 'CLOSED',
          grades: [{ id: 'g1' }],
          assignment: { grader_deadline: '2999-01-01' },
          regrade: { status: 'IN_REVIEW' },
        })
      )
    ).toBe(true);
  });

  it('is unaffected by a resolved regrade request on its own: a graded, undue submission still reads false', () => {
    expect(
      needsAttention(
        submission({
          status: 'CLOSED',
          grades: [{ id: 'g1' }],
          assignment: { grader_deadline: '2999-01-01' },
          regrade: { status: 'APPROVED' },
        })
      )
    ).toBe(false);
  });

  it('is unaffected by an absent regrade field (the dashboards, which read none)', () => {
    expect(needsAttention(submission({ status: 'OPEN', grades: [] }))).toBe(false);
  });
});
