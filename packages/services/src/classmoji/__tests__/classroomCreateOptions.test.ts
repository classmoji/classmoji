import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The import picker's query (`classroomCreateOptions.loadImportableClassrooms`)
 * without a database: import sources are classrooms where you are an accepted
 * owner or teacher, so the `where` it sends names the caller, the OWNER and
 * TEACHER roles and an accepted invite, for the classrooms it lists and for
 * the roles `is_owner` is read from. The same rule against Postgres is
 * `classroomCreateOptions.integration.test.ts`.
 */

const db = vi.hoisted(() => ({
  classroomFindMany: vi.fn(),
  quizGroupBy: vi.fn(),
}));

vi.mock('@classmoji/database', () => ({
  default: () => ({
    classroom: { findMany: (...a: unknown[]) => db.classroomFindMany(...a) },
    quiz: { groupBy: (...a: unknown[]) => db.quizGroupBy(...a) },
  }),
}));

const options = await import('../classroomCreateOptions.service.ts');

const RULE = (userId: string) => ({
  user_id: userId,
  role: { in: ['OWNER', 'TEACHER'] },
  has_accepted_invite: true,
});

/** The one classroom query the call made. */
const query = () => {
  expect(db.classroomFindMany).toHaveBeenCalledTimes(1);
  return db.classroomFindMany.mock.calls[0][0];
};

beforeEach(() => {
  vi.clearAllMocks();
  db.classroomFindMany.mockResolvedValue([]);
  db.quizGroupBy.mockResolvedValue([]);
});

describe('the import picker asks only for accepted OWNER and TEACHER memberships', () => {
  it('lists the classrooms where the caller holds one', async () => {
    await options.loadImportableClassrooms('user-a');
    expect(query().where).toEqual({ memberships: { some: RULE('user-a') } });
  });

  it('reads is_owner from those memberships only', async () => {
    await options.loadImportableClassrooms('user-a');
    expect(query().select.memberships).toEqual({
      where: RULE('user-a'),
      select: { role: true },
    });
  });

  it('narrowed to one classroom, keeps the rule', async () => {
    await options.loadImportableClassrooms('user-b', { classroomId: 'class-y' });
    expect(query().where).toEqual({ id: 'class-y', memberships: { some: RULE('user-b') } });
  });
});

describe('one source is read only for a classroom id', () => {
  it.each([undefined, null, '', 42, 'class/../x', 'a b', 'x'.repeat(129)])(
    'answers null for %s, without listing the sources',
    async classroomId => {
      db.classroomFindMany.mockResolvedValue([{ id: 'newest-source' }]);
      expect(await options.loadImportSource('user-a', classroomId as never)).toBeNull();
      expect(await options.importSourceRepositories('user-a', classroomId as never)).toBeNull();
      expect(db.classroomFindMany).not.toHaveBeenCalled();
    }
  );
});

describe('one source is read for an id the import request accepts', () => {
  it('queries for a uuid, and for the longest id the request accepts', async () => {
    for (const id of ['0b5e7c1e-8f3a-4c2d-9e1f-2a3b4c5d6e7f', 'x'.repeat(128)]) {
      db.classroomFindMany.mockClear();
      await options.loadImportSource('user-a', id);
      expect(db.classroomFindMany).toHaveBeenCalledTimes(1);
    }
  });
});
