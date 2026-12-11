import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Who may import FROM a classroom, through `classroomImport.prepare`'s real
 * check: the source-access rule (`classroomImportSource.ts`) is not mocked,
 * and the membership table is an in-memory one that answers `findMany` by
 * the `where` it is given, as the database would. So a test passes only when
 * the query is scoped to the requesting user and the named source classroom,
 * and the rule then refuses what it finds.
 *
 * And `run` refuses a state `prepare` checked for another user.
 */

type Membership = {
  classroom_id: string;
  user_id: string;
  role: string;
  /** Absent: accepted. */
  has_accepted_invite?: boolean;
};

const db = vi.hoisted(() => ({
  memberships: [] as Membership[],
  /** More rows the mock returns, of another classroom (none unless a test adds them). */
  extraRows: [] as Membership[],
  findMany: vi.fn(),
  importJobCreate: vi.fn(),
}));

vi.mock('@classmoji/database', () => ({
  default: () => ({
    classroomMembership: {
      findMany: (args: {
        where: {
          classroom_id?: string;
          user_id?: string;
          role?: { in: string[] };
          has_accepted_invite?: boolean;
        };
        select?: unknown;
      }) => {
        db.findMany(args);
        const { classroom_id, user_id, role, has_accepted_invite } = args.where;
        return Promise.resolve(
          db.memberships
            .filter(
              m =>
                m.classroom_id === classroom_id &&
                m.user_id === user_id &&
                (!role || role.in.includes(m.role)) &&
                (has_accepted_invite === undefined ||
                  (m.has_accepted_invite ?? true) === has_accepted_invite)
            )
            .concat(db.extraRows)
            .map(m => ({ role: m.role, classroom_id: m.classroom_id }))
        );
      },
    },
    importJob: { create: (...a: unknown[]) => db.importJobCreate(...a) },
  }),
}));

const recordForActor = vi.hoisted(() => vi.fn());
vi.mock('../audit.service.ts', async importOriginal => ({
  ...(await importOriginal<typeof import('../audit.service.ts')>()),
  recordForActor,
}));
vi.mock('../../git/index.ts', () => ({
  describeTokenMintError: vi.fn(() => 'mint failed'),
  getGitProvider: vi.fn(),
}));

const { prepare, run } = await import('../classroomImport.service.ts');

const REFUSED = { error: 'You must own or teach the source classroom to import from it' };

/** An import of the source's settings and a repository: pure DB, no Github pre-flight. */
const importFrom = (sourceClassroomId: string) => ({
  sourceClassroomId,
  repositories: [{ id: 'repo-1' }],
  config: { grading: true },
  content: {},
});

/** The one membership query `prepare` made. */
const queried = () => {
  expect(db.findMany).toHaveBeenCalledTimes(1);
  return db.findMany.mock.calls[0][0];
};

beforeEach(() => {
  vi.clearAllMocks();
  db.memberships = [];
  db.extraRows = [];
});

describe('classroomImport.prepare: who may import from a classroom', () => {
  it("refuses user A a classroom where only user B owns or teaches, asking only about A's rows", async () => {
    db.memberships = [
      { classroom_id: 'class-b', user_id: 'user-b', role: 'OWNER' },
      { classroom_id: 'class-b', user_id: 'user-b', role: 'TEACHER' },
    ];

    await expect(prepare('user-a', importFrom('class-b'))).resolves.toEqual(REFUSED);
    expect(queried()).toEqual({
      where: {
        classroom_id: 'class-b',
        user_id: 'user-a',
        role: { in: ['OWNER', 'TEACHER'] },
        has_accepted_invite: true,
      },
      select: { role: true, classroom_id: true },
    });
  });

  it('lets user B, who owns it, import from it', async () => {
    db.memberships = [{ classroom_id: 'class-b', user_id: 'user-b', role: 'OWNER' }];

    const prepared = await prepare('user-b', importFrom('class-b'));

    expect(prepared).toMatchObject({
      state: { preparedFor: 'user-b', sourceClassroomId: 'class-b', importRequested: true },
    });
    expect(queried().where).toMatchObject({ classroom_id: 'class-b', user_id: 'user-b' });
  });

  it.each(['OWNER', 'TEACHER'])(
    'refuses a %s of classroom X who names classroom Y as the source',
    async role => {
      db.memberships = [
        { classroom_id: 'class-x', user_id: 'user-a', role },
        { classroom_id: 'class-y', user_id: 'user-b', role: 'OWNER' },
      ];

      await expect(prepare('user-a', importFrom('class-y'))).resolves.toEqual(REFUSED);
      expect(queried().where).toMatchObject({ classroom_id: 'class-y', user_id: 'user-a' });
    }
  );

  it.each(['STUDENT', 'ASSISTANT'])('refuses a %s of the source classroom', async role => {
    db.memberships = [{ classroom_id: 'class-src', user_id: 'user-a', role }];

    await expect(prepare('user-a', importFrom('class-src'))).resolves.toEqual(REFUSED);
    expect(queried().where).toEqual({
      classroom_id: 'class-src',
      user_id: 'user-a',
      role: { in: ['OWNER', 'TEACHER'] },
      has_accepted_invite: true,
    });
  });

  it.each(['OWNER', 'TEACHER'])(
    'refuses a %s of the source whose invite is not accepted',
    async role => {
      db.memberships = [
        { classroom_id: 'class-src', user_id: 'user-a', role, has_accepted_invite: false },
      ];

      await expect(prepare('user-a', importFrom('class-src'))).resolves.toEqual(REFUSED);
    }
  );

  it('lets a TEACHER of the source import from it', async () => {
    db.memberships = [{ classroom_id: 'class-src', user_id: 'user-a', role: 'TEACHER' }];

    await expect(prepare('user-a', importFrom('class-src'))).resolves.toMatchObject({
      state: { preparedFor: 'user-a', importRequested: true },
    });
  });

  it('checks the membership rows read against the source id', async () => {
    // The mock returns rows for two classrooms.
    db.memberships = [{ classroom_id: 'class-src', user_id: 'user-a', role: 'OWNER' }];
    db.extraRows = [{ classroom_id: 'class-other', user_id: 'user-a', role: 'OWNER' }];

    await expect(prepare('user-a', importFrom('class-src'))).resolves.toEqual(REFUSED);
  });

  it.each([
    ['an object', { id: 'class-a' }],
    ['a list', ['class-a']],
    ['a number', 42],
    ['empty', ''],
  ])('refuses a source id that is %s, without asking the database', async (_label, source) => {
    db.memberships = [{ classroom_id: 'class-a', user_id: 'user-a', role: 'OWNER' }];

    await expect(
      prepare('user-a', { ...importFrom('class-a'), sourceClassroomId: source })
    ).resolves.toEqual(REFUSED);
    expect(db.findMany).not.toHaveBeenCalled();
  });

  it('asks nothing when no import is requested, and binds the state to the user', async () => {
    await expect(prepare('user-a', null)).resolves.toMatchObject({
      state: { preparedFor: 'user-a', importRequested: false },
    });
    expect(db.findMany).not.toHaveBeenCalled();
  });
});

describe('classroomImport.run: the state belongs to the user it was prepared for', () => {
  it('throws for a state prepared for another user, and writes nothing', async () => {
    db.memberships = [{ classroom_id: 'class-b', user_id: 'user-b', role: 'OWNER' }];
    const prepared = await prepare('user-b', importFrom('class-b'));
    if ('error' in prepared) throw new Error('expected a state');

    await expect(
      run({
        state: prepared.state,
        classroom: { id: 'class-new', slug: 'new' },
        gitOrgLogin: 'org',
        target: { provider: 'GITHUB', organizationId: null },
        actor: { userId: 'user-a', role: 'OWNER', tool: 'web:classroom.import' },
      })
    ).rejects.toThrow('classroomImport.run: the state was prepared for another user');
    expect(db.importJobCreate).not.toHaveBeenCalled();
    expect(recordForActor).not.toHaveBeenCalled();
  });
});
