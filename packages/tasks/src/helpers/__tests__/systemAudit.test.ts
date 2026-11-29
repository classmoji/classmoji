/**
 * The builders of the tasks' own system rows: the release job's per-classroom
 * row and a deleted submission's snapshot, both bounded.
 */
import { describe, expect, it, vi } from 'vitest';

vi.mock('@classmoji/services/audit', () => ({ recordSystem: vi.fn() }));

const { ReleaseAudit, SYSTEM_AUDIT_IDS_MAX, boundedIds, submissionDeletedAuditData } =
  await import('../systemAudit.ts');

describe('ReleaseAudit', () => {
  it('lists at most SYSTEM_AUDIT_IDS_MAX ids per list and counts them all', () => {
    const release = new ReleaseAudit();
    for (let i = 0; i < 70; i++) release.released('class-x', `a${i}`, 2);
    const [row] = release.rows('daily_git_repo_assignments_release');
    expect(row.data.released_assignment_ids).toHaveLength(SYSTEM_AUDIT_IDS_MAX);
    expect(row.data.released_count).toBe(70);
    expect(row.data.queued_runs).toBe(140);
  });

  it('owes no row for a classroom that only failed', () => {
    const release = new ReleaseAudit();
    release.failed('class-x');
    release.released('class-y', 'a1', 0);
    expect(release.rows('s').map(row => row.classroomId)).toEqual(['class-y']);
  });
});

describe('submissionDeletedAuditData', () => {
  it('keeps grade codes and grader ids, bounded, and nothing else of the row', () => {
    const data = submissionDeletedAuditData(
      {
        id: 'sub-1',
        assignment_id: 'asg-1',
        git_repo_id: 'repo-1',
        status: 'OPEN',
        closed_at: null,
        grades: [{ emoji: `score-${'9'.repeat(60)}`, grader_id: 'g1', comment: 'text' } as never],
      },
      '  octo  '
    );
    expect(data).toEqual({
      event: 'issue_deleted',
      git_repo_id: 'repo-1',
      assignment_id: 'asg-1',
      status: 'OPEN',
      closed_at: null,
      grades: [{ emoji: `score-${'9'.repeat(34)}`, grader_id: 'g1' }],
      grades_count: 1,
      sender: 'octo',
    });
  });

  it('carries no sender when the payload has none', () => {
    expect(
      submissionDeletedAuditData({ id: 's', assignment_id: 'a', git_repo_id: 'r' })
    ).not.toHaveProperty('sender');
  });
});

describe('boundedIds', () => {
  it('deduplicates in order', () => {
    expect(boundedIds(['b', 'a', 'b'])).toEqual(['b', 'a']);
  });
});
