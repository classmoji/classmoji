/**
 * The release job's per-classroom system row: bounded lists with full
 * counts, written per classroom as its work is done (`flush`), and the rest
 * at the end (`record`), each row once.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const recordSystem = vi.hoisted(() => vi.fn());
vi.mock('@classmoji/services/audit', () => ({ recordSystem }));

const { ReleaseAudit, SYSTEM_AUDIT_IDS_MAX, boundedIds } = await import('../systemAudit.ts');

beforeEach(() => {
  recordSystem.mockReset();
  recordSystem.mockResolvedValue({ written: true });
});

describe('ReleaseAudit', () => {
  it('lists at most SYSTEM_AUDIT_IDS_MAX ids per list and counts them all', () => {
    const release = new ReleaseAudit();
    for (let i = 0; i < 70; i++) {
      release.released('class-x', `a${i}`);
      release.issueRuns('class-x', 2);
    }
    const [row] = release.rows('daily_git_repo_assignments_release');
    expect(row.data.released_assignment_ids).toHaveLength(SYSTEM_AUDIT_IDS_MAX);
    expect(row.data.released_count).toBe(70);
    expect(row.data.issue_runs_queued).toBe(140);
  });

  it('names each kind of work for what it is', () => {
    const release = new ReleaseAudit();
    release.repository('class-x', 'repo-1', ['a1', 'a2']);
    release.queuedToOpen('class-x', 'p1', 3);
    expect(release.rows('s')[0].data).toEqual({
      event: 'release',
      released_assignment_ids: ['a1', 'a2'],
      released_count: 2,
      repository_ids: ['repo-1'],
      repositories_count: 1,
      issue_runs_queued: 0,
      queued_to_open_assignment_ids: ['p1'],
      queued_to_open_count: 1,
      open_runs_queued: 3,
      failures: 0,
    });
  });

  it('owes no row for a classroom that only failed', () => {
    const release = new ReleaseAudit();
    release.failed('class-x');
    release.released('class-y', 'a1');
    expect(release.rows('s').map(row => row.classroomId)).toEqual(['class-y']);
  });

  it('flush writes one classroom now and record writes only what is left', async () => {
    const release = new ReleaseAudit();
    release.released('class-x', 'a1');
    release.released('class-y', 'a2');
    await release.flush('s', 'class-x');
    expect(recordSystem).toHaveBeenCalledTimes(1);
    expect(recordSystem.mock.calls[0][0]).toMatchObject({ classroomId: 'class-x' });
    // A flush of a classroom with nothing new writes nothing.
    await release.flush('s', 'class-x');
    await release.record('s');
    expect(recordSystem.mock.calls.map(([row]) => row.classroomId)).toEqual(['class-x', 'class-y']);
    await release.record('s');
    expect(recordSystem).toHaveBeenCalledTimes(2);
  });
});

describe('boundedIds', () => {
  it('deduplicates in order', () => {
    expect(boundedIds(['b', 'a', 'b'])).toEqual(['b', 'a']);
  });
});
