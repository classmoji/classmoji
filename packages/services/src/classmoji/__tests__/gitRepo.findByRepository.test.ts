/**
 * gitRepo.findByRepository: every repo of a repository in a classroom, or with
 * `onRosterOnly` only the team repos and the repos of students still on the
 * roster (#927). Sync, creation and release call it without the flag and must
 * keep seeing a removed student's repo; the grading page passes it.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const db = vi.hoisted(() => ({ gitRepoFindMany: vi.fn() }));

vi.mock('@classmoji/database', () => ({
  GIT_IDENTITY: {},
  USER_PUBLIC_SELECT: {},
  USER_STAFF_VIEW_SELECT: {},
  default: () => ({
    gitRepo: { findMany: (...a: unknown[]) => db.gitRepoFindMany(...a) },
  }),
}));

const gitRepo = await import('../gitRepo.service.ts');

describe('gitRepo.findByRepository', () => {
  beforeEach(() => {
    db.gitRepoFindMany.mockReset();
    db.gitRepoFindMany.mockResolvedValue([]);
  });

  it('asks for every repo of the repository in the classroom by default', async () => {
    await gitRepo.findByRepository('cs1', 'repository-1');

    expect(db.gitRepoFindMany.mock.calls[0][0].where).toEqual({
      classroom: { slug: 'cs1' },
      repository_id: 'repository-1',
    });
  });

  it('with onRosterOnly, keeps team repos and repos of STUDENT members of that classroom', async () => {
    await gitRepo.findByRepository('cs1', 'repository-1', { onRosterOnly: true });

    expect(db.gitRepoFindMany.mock.calls[0][0].where).toEqual({
      classroom: { slug: 'cs1' },
      repository_id: 'repository-1',
      OR: [
        { student_id: null },
        {
          student: {
            classroom_memberships: { some: { classroom: { slug: 'cs1' }, role: 'STUDENT' } },
          },
        },
      ],
    });
  });
});

describe('gitRepo.onRosterRepoWhere', () => {
  it("names the classroom twice: the repo's own and the membership's", () => {
    expect(gitRepo.onRosterRepoWhere('cls-1')).toEqual({
      classroom_id: 'cls-1',
      OR: [
        { student_id: null },
        {
          student: { classroom_memberships: { some: { classroom_id: 'cls-1', role: 'STUDENT' } } },
        },
      ],
    });
  });
});
