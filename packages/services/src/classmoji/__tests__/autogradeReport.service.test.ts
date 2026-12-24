/**
 * An autograding report from a student repo's CI: which repository its token
 * speaks for (`resolveReporter`), the token its workflow is written with
 * (`reportTokenFor`), keeping that token's hash (`setTokenHash`), revoking it
 * (`rotateToken`), and saving a checked report as one result row
 * (`saveReport`).
 *
 * The database is a small fake of `git_repos` and `autograding_results` that
 * answers the queries the service makes by their `where`, so a lookup by the
 * wrong column finds nothing here.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

interface RepoRow {
  id: string;
  name: string;
  classroomSlug: string;
  autograde_token_hash: string | null;
  autograde_token_salt: string | null;
}
interface ResultRow {
  id: string;
  git_repo_id: string;
  commit_sha: string;
  run_id: string | null;
  run_attempt: string | null;
  [key: string]: unknown;
}

const db = vi.hoisted(() => ({
  repos: [] as RepoRow[],
  results: [] as ResultRow[],
  gitRepoFindUnique: vi.fn(),
  gitRepoFindFirst: vi.fn(),
  gitRepoUpdate: vi.fn(),
  gitRepoUpdateMany: vi.fn(),
  resultFindFirst: vi.fn(),
  resultCreate: vi.fn(),
}));

vi.mock('@classmoji/database', () => ({
  default: () => ({
    gitRepo: {
      findUnique: db.gitRepoFindUnique,
      findFirst: db.gitRepoFindFirst,
      update: db.gitRepoUpdate,
      updateMany: db.gitRepoUpdateMany,
    },
    autogradingResult: { findFirst: db.resultFindFirst, create: db.resultCreate },
  }),
}));

// Set before the tables below are built: some of their rows sign a token.
process.env.AUTOGRADE_CALLBACK_SECRET = 'test-secret';

const { resolveReporter, reportTokenFor, rotateToken, setTokenHash, saveReport } =
  await import('../autogradeReport.service.ts');
const {
  autogradeReportToken,
  hashAutogradeReportToken,
  isAutogradeReportToken,
  mintAutogradeReportToken,
  signAutogradeRepoToken,
} = await import('../../autograding/callbackToken.ts');

const pick = <T extends object>(row: T, select: Record<string, boolean>) =>
  Object.fromEntries(Object.keys(select).map(key => [key, row[key as keyof T]]));

const byNameAndClassroom = (where: { name?: string; classroom?: { slug?: string } }) =>
  db.repos.filter(row => row.name === where.name && row.classroomSlug === where.classroom?.slug);

const repoRow = (id: string, name: string, classroomSlug: string): RepoRow => ({
  id,
  name,
  classroomSlug,
  autograde_token_hash: null,
  autograde_token_salt: null,
});

const pass = Buffer.from('{"status":"pass"}').toString('base64');
const fail = Buffer.from('{"status":"fail"}').toString('base64');

beforeEach(() => {
  process.env.AUTOGRADE_CALLBACK_SECRET = 'test-secret';
  db.repos = [
    repoRow('repo-ada', 'hw1-ada', 'cs10'),
    repoRow('repo-bob', 'hw1-bob', 'cs10'),
    // The same repo name in another classroom.
    repoRow('repo-ada-cs11', 'hw1-ada', 'cs11'),
  ];
  db.results = [];
  db.gitRepoFindUnique
    .mockReset()
    .mockImplementation(
      async ({
        where,
        select,
      }: {
        where: { autograde_token_hash?: string; id?: string };
        select: Record<string, boolean>;
      }) => {
        // Only ever asked by one unique column: the hash, or the id.
        expect(['autograde_token_hash', 'id']).toContain(Object.keys(where).join());
        const row =
          'id' in where
            ? db.repos.find(r => r.id === where.id)
            : db.repos.find(r => r.autograde_token_hash === where.autograde_token_hash);
        return row ? pick(row, select) : null;
      }
    );
  db.gitRepoFindFirst
    .mockReset()
    .mockImplementation(
      async ({
        where,
        select,
      }: {
        where: { name?: string; classroom?: { slug?: string } };
        select: Record<string, boolean>;
      }) => {
        const [row] = byNameAndClassroom(where);
        return row ? pick(row, select) : null;
      }
    );
  db.gitRepoUpdate
    .mockReset()
    .mockImplementation(
      async ({ where, data }: { where: { id?: string }; data: Partial<RepoRow> }) => {
        // Only ever written by id: one row.
        expect(Object.keys(where)).toEqual(['id']);
        const row = db.repos.find(r => r.id === where.id);
        if (!row) throw Object.assign(new Error('Record to update not found'), { code: 'P2025' });
        // The unique index on the hash.
        if (
          data.autograde_token_hash &&
          db.repos.some(r => r !== row && r.autograde_token_hash === data.autograde_token_hash)
        ) {
          throw Object.assign(new Error('Unique constraint'), { code: 'P2002' });
        }
        Object.assign(row, data);
        return { ...row };
      }
    );
  db.gitRepoUpdateMany
    .mockReset()
    .mockImplementation(
      async ({ where, data }: { where: Partial<RepoRow>; data: Partial<RepoRow> }) => {
        const rows = db.repos.filter(r =>
          Object.entries(where).every(([key, value]) => r[key as keyof RepoRow] === value)
        );
        for (const row of rows) Object.assign(row, data);
        return { count: rows.length };
      }
    );
  db.resultFindFirst
    .mockReset()
    .mockImplementation(async ({ where }: { where: Partial<ResultRow> }) => {
      const row = db.results.find(r =>
        Object.entries(where).every(([key, value]) => r[key] === value)
      );
      return row ? { id: row.id } : null;
    });
  db.resultCreate.mockReset().mockImplementation(async ({ data }: { data: ResultRow }) => {
    const row = { ...data, id: `result-${db.results.length + 1}` };
    db.results.push(row);
    return row;
  });
});

/** Build a repo's workflow token and keep its hash, as committing the workflow does. */
async function giveRandomToken(name: string, classroomSlug: string): Promise<string> {
  const made = await reportTokenFor({ classroomSlug, repoName: name });
  if (!made) throw new Error(`no repo row for ${classroomSlug}/${name}`);
  await expect(setTokenHash(made.gitRepoId, made.hash)).resolves.toBe(1);
  // What follows is about the report: forget the lookups made to store the hash.
  db.gitRepoFindFirst.mockClear();
  db.gitRepoFindUnique.mockClear();
  db.gitRepoUpdateMany.mockClear();
  return made.token;
}

describe('resolveReporter: a random token', () => {
  it('names the repo whose stored hash it matches', async () => {
    const token = await giveRandomToken('hw1-ada', 'cs10');

    await expect(resolveReporter({ token })).resolves.toEqual({ gitRepoId: 'repo-ada' });
    expect(db.gitRepoFindUnique).toHaveBeenCalledExactlyOnceWith({
      where: { autograde_token_hash: hashAutogradeReportToken(token) },
      select: { id: true },
    });
  });

  it('names its own repo whatever classroom and repo the report claims', async () => {
    const token = await giveRandomToken('hw1-ada', 'cs10');

    for (const claims of [
      { classroomSlug: 'cs10', repo: 'org/hw1-bob' },
      { classroomSlug: 'cs11', repo: 'org/hw1-ada' },
      { classroomSlug: 'no-such-class', repo: 'x/y' },
      { classroomSlug: { evil: true }, repo: ['hw1-bob'] },
      {},
    ]) {
      await expect(resolveReporter({ token, ...claims })).resolves.toEqual({
        gitRepoId: 'repo-ada',
      });
    }
    // What the report says is never read: no lookup by name at all.
    expect(db.gitRepoFindFirst).not.toHaveBeenCalled();
  });

  it('is refused when no repo holds its hash', async () => {
    await giveRandomToken('hw1-ada', 'cs10');
    const { token: unknown } = mintAutogradeReportToken();

    await expect(
      resolveReporter({ token: unknown, classroomSlug: 'cs10', repo: 'org/hw1-ada' })
    ).resolves.toBeNull();
    // Not even for the repo the report names.
    expect(db.gitRepoFindFirst).not.toHaveBeenCalled();
  });

  it('is looked up by its hash: the token itself is never sent to the database', async () => {
    const token = await giveRandomToken('hw1-ada', 'cs10');
    db.gitRepoFindUnique.mockClear();

    await resolveReporter({ token });

    expect(JSON.stringify(db.gitRepoFindUnique.mock.calls)).not.toContain(token);
    expect(db.repos.find(r => r.id === 'repo-ada')?.autograde_token_hash).not.toContain(token);
  });

  it('stops working when the repo is given a new one', async () => {
    const old = await giveRandomToken('hw1-ada', 'cs10');
    await rotateToken('repo-ada');
    const current = await giveRandomToken('hw1-ada', 'cs10');
    expect(current).not.toBe(old);

    await expect(resolveReporter({ token: old })).resolves.toBeNull();
    await expect(resolveReporter({ token: current })).resolves.toEqual({ gitRepoId: 'repo-ada' });
  });

  it('stops working when the hash is cleared', async () => {
    const token = await giveRandomToken('hw1-ada', 'cs10');
    const row = db.repos.find(r => r.id === 'repo-ada');
    if (row) row.autograde_token_hash = null;

    await expect(resolveReporter({ token })).resolves.toBeNull();
  });

  it('the stored hash is not itself a token', async () => {
    const token = await giveRandomToken('hw1-ada', 'cs10');

    await expect(resolveReporter({ token: hashAutogradeReportToken(token) })).resolves.toBeNull();
  });
});

describe('resolveReporter: the older HMAC token', () => {
  const hmac = (slug: string, path: string) => signAutogradeRepoToken(slug, path);

  it('names the repo of the classroom and repo path it was made from, while that repo has no hash', async () => {
    await expect(
      resolveReporter({
        token: hmac('cs10', 'org/hw1-ada'),
        classroomSlug: 'cs10',
        repo: 'org/hw1-ada',
      })
    ).resolves.toEqual({ gitRepoId: 'repo-ada' });

    expect(db.gitRepoFindFirst).toHaveBeenCalledExactlyOnceWith({
      where: { name: 'hw1-ada', classroom: { slug: 'cs10' } },
      select: { id: true, autograde_token_hash: true },
    });
    // It is not a random token: nothing is looked up by hash.
    expect(db.gitRepoFindUnique).not.toHaveBeenCalled();
  });

  it('finds a Gitlab project by the last segment of its path', async () => {
    await expect(
      resolveReporter({
        token: hmac('cs10', 'school/cs10/projects/hw1-ada'),
        classroomSlug: 'cs10',
        repo: 'school/cs10/projects/hw1-ada',
      })
    ).resolves.toEqual({ gitRepoId: 'repo-ada' });
  });

  it('is refused once the repo has a random token', async () => {
    const report = {
      token: hmac('cs10', 'org/hw1-ada'),
      classroomSlug: 'cs10',
      repo: 'org/hw1-ada',
    };
    await expect(resolveReporter(report)).resolves.toEqual({ gitRepoId: 'repo-ada' });

    const random = await giveRandomToken('hw1-ada', 'cs10');

    await expect(resolveReporter(report)).resolves.toBeNull();
    await expect(resolveReporter({ token: random })).resolves.toEqual({ gitRepoId: 'repo-ada' });
    // A classmate's repo, still without one, keeps its HMAC token.
    await expect(
      resolveReporter({
        token: hmac('cs10', 'org/hw1-bob'),
        classroomSlug: 'cs10',
        repo: 'org/hw1-bob',
      })
    ).resolves.toEqual({ gitRepoId: 'repo-bob' });
  });

  it('is refused for a classmate’s repo, or the same repo name in another classroom', async () => {
    const token = hmac('cs10', 'org/hw1-ada');

    await expect(
      resolveReporter({ token, classroomSlug: 'cs10', repo: 'org/hw1-bob' })
    ).resolves.toBeNull();
    await expect(
      resolveReporter({ token, classroomSlug: 'cs11', repo: 'org/hw1-ada' })
    ).resolves.toBeNull();
    // Refused on the token alone: no repo is read.
    expect(db.gitRepoFindFirst).not.toHaveBeenCalled();
  });

  it('is refused for a repo Classmoji has no row for', async () => {
    await expect(
      resolveReporter({
        token: hmac('cs10', 'org/hw1-zed'),
        classroomSlug: 'cs10',
        repo: 'org/hw1-zed',
      })
    ).resolves.toBeNull();
  });

  it('is refused for a repo path that ends in a slash (no name)', async () => {
    await expect(
      resolveReporter({ token: hmac('cs10', 'org/'), classroomSlug: 'cs10', repo: 'org/' })
    ).resolves.toBeNull();
    expect(db.gitRepoFindFirst).not.toHaveBeenCalled();
  });

  it('is refused without the secret it was signed with', async () => {
    const token = hmac('cs10', 'org/hw1-ada');
    delete process.env.AUTOGRADE_CALLBACK_SECRET;

    await expect(
      resolveReporter({ token, classroomSlug: 'cs10', repo: 'org/hw1-ada' })
    ).resolves.toBeNull();
  });
});

describe('resolveReporter: input that is not a report’s', () => {
  it.each([
    ['no token', undefined],
    ['a null token', null],
    ['an empty token', ''],
    ['a number', 42],
    ['an object', { length: 48 }],
    ['an array holding a token', [signAutogradeRepoToken('cs10', 'org/hw1-ada')]],
    ['the token prefix alone', 'cmag_'],
    ['a random-looking token of the wrong length', `cmag_${'a'.repeat(42)}`],
    ['a random-looking token with a character outside base64url', `cmag_${'a'.repeat(42)}+`],
  ])('refuses %s without throwing or reading a repo', async (_label, token) => {
    await expect(
      resolveReporter({ token, classroomSlug: 'cs10', repo: 'org/hw1-ada' })
    ).resolves.toBeNull();

    expect(db.gitRepoFindUnique).not.toHaveBeenCalled();
    expect(db.gitRepoFindFirst).not.toHaveBeenCalled();
  });

  it.each([
    ['a classroom slug that is an object', { classroomSlug: { slug: 'cs10' } }],
    ['a classroom slug that is an array', { classroomSlug: ['cs10'] }],
    ['no classroom slug', { classroomSlug: undefined }],
    ['a repo that is an object', { repo: { name: 'hw1-ada' } }],
    ['a repo that is a number', { repo: 7 }],
    ['no repo', { repo: undefined }],
  ])('refuses an HMAC token with %s without throwing or reading a repo', async (_label, change) => {
    await expect(
      resolveReporter({
        token: signAutogradeRepoToken('cs10', 'org/hw1-ada'),
        classroomSlug: 'cs10',
        repo: 'org/hw1-ada',
        ...change,
      })
    ).resolves.toBeNull();

    expect(db.gitRepoFindFirst).not.toHaveBeenCalled();
  });
});

describe('setTokenHash', () => {
  const ada = { classroomSlug: 'cs10', repoName: 'hw1-ada' };
  const row = (id: string) => db.repos.find(r => r.id === id) as RepoRow;

  it('stores the hash of the token the row’s salt gives, on that row only, and answers 1', async () => {
    const made = await reportTokenFor(ada);
    db.gitRepoFindUnique.mockClear();
    db.gitRepoUpdateMany.mockClear();

    await expect(setTokenHash('repo-ada', made?.hash as string)).resolves.toBe(1);

    // Read by id, and written only while the salt is still the one read.
    expect(db.gitRepoFindUnique).toHaveBeenCalledExactlyOnceWith({
      where: { id: 'repo-ada' },
      select: { autograde_token_salt: true },
    });
    expect(db.gitRepoUpdateMany).toHaveBeenCalledExactlyOnceWith({
      where: { id: 'repo-ada', autograde_token_salt: row('repo-ada').autograde_token_salt },
      data: { autograde_token_hash: made?.hash },
    });
    expect(db.repos.map(r => [r.id, r.autograde_token_hash])).toEqual([
      ['repo-ada', made?.hash],
      ['repo-bob', null],
      ['repo-ada-cs11', null],
    ]);
    // Never by name: the classroom and repo name are not read again.
    expect(db.gitRepoFindFirst).toHaveBeenCalledTimes(1);
    expect(db.gitRepoUpdate).not.toHaveBeenCalled();
  });

  it('is 0, and writes nothing, for an id with no row (the repo is gone)', async () => {
    const made = await reportTokenFor(ada);
    db.repos = db.repos.filter(r => r.id !== 'repo-ada');
    db.gitRepoUpdateMany.mockClear();

    await expect(setTokenHash('repo-ada', made?.hash as string)).resolves.toBe(0);
    await expect(setTokenHash('repo-nobody', 'h'.repeat(64))).resolves.toBe(0);

    expect(db.gitRepoUpdateMany).not.toHaveBeenCalled();
    expect(db.gitRepoUpdate).not.toHaveBeenCalled();
  });

  it('is 0, and writes nothing, for a row with no salt (no workflow was ever built for it)', async () => {
    await expect(setTokenHash('repo-bob', 'h'.repeat(64))).resolves.toBe(0);
    // Not even the hash of a token made from an empty salt.
    await expect(setTokenHash('repo-bob', autogradeReportToken('repo-bob', '').hash)).resolves.toBe(
      0
    );

    expect(db.gitRepoUpdateMany).not.toHaveBeenCalled();
    expect(row('repo-bob').autograde_token_hash).toBeNull();
  });

  it.each([
    ['a hash of nothing', () => 'h'.repeat(64)],
    ['the hash of a random token', () => mintAutogradeReportToken().hash],
    [
      'the hash of another repo’s token under the same salt',
      () => autogradeReportToken('repo-bob', row('repo-ada').autograde_token_salt as string).hash,
    ],
    [
      'the hash of this repo’s token under another salt',
      () => autogradeReportToken('repo-ada', 'f'.repeat(32)).hash,
    ],
    [
      'the token itself',
      () => autogradeReportToken('repo-ada', row('repo-ada').autograde_token_salt as string).token,
    ],
  ])('is 0, and writes nothing, for %s', async (_label, hash) => {
    await reportTokenFor(ada);
    db.gitRepoUpdateMany.mockClear();

    await expect(setTokenHash('repo-ada', hash())).resolves.toBe(0);

    expect(db.gitRepoUpdateMany).not.toHaveBeenCalled();
    expect(row('repo-ada').autograde_token_hash).toBeNull();
  });

  it('is 0 for the token built before a rotation: that file’s token stays refused, the new hash stays', async () => {
    // The workflow is built, the token is rotated, then the commit lands.
    const built = await reportTokenFor(ada);
    await rotateToken('repo-ada');
    const rotated = row('repo-ada').autograde_token_hash;
    db.gitRepoUpdateMany.mockClear();

    await expect(setTokenHash('repo-ada', built?.hash as string)).resolves.toBe(0);

    expect(db.gitRepoUpdateMany).not.toHaveBeenCalled();
    expect(row('repo-ada').autograde_token_hash).toBe(rotated);
    expect(rotated).not.toBe(built?.hash);
    await expect(resolveReporter({ token: built?.token })).resolves.toBeNull();
    // The workflow written next carries the token rotation already stored.
    const next = await reportTokenFor(ada);
    await expect(setTokenHash('repo-ada', next?.hash as string)).resolves.toBe(1);
    await expect(resolveReporter({ token: next?.token })).resolves.toEqual({
      gitRepoId: 'repo-ada',
    });
  });

  it('is 0 when the token is rotated between its read of the salt and its write', async () => {
    const built = await reportTokenFor(ada);
    let rotated: string | null = null;
    db.gitRepoFindUnique.mockImplementationOnce(async () => {
      const seen = { autograde_token_salt: row('repo-ada').autograde_token_salt };
      await rotateToken('repo-ada');
      rotated = row('repo-ada').autograde_token_hash;
      return seen;
    });

    await expect(setTokenHash('repo-ada', built?.hash as string)).resolves.toBe(0);

    expect(row('repo-ada').autograde_token_hash).toBe(rotated);
    await expect(resolveReporter({ token: built?.token })).resolves.toBeNull();
  });

  it('names its row by id: of two rows of a classroom sharing a name, only that one gets the hash', async () => {
    // A stale row beside the repo made again under the same name.
    db.repos.push({
      id: 'repo-ada-again',
      name: 'hw1-ada',
      classroomSlug: 'cs10',
      autograde_token_hash: null,
      autograde_token_salt: 'a'.repeat(32),
    });
    const { token, hash } = autogradeReportToken('repo-ada-again', 'a'.repeat(32));

    await expect(setTokenHash('repo-ada-again', hash)).resolves.toBe(1);

    expect(db.repos.filter(r => r.autograde_token_hash).map(r => r.id)).toEqual(['repo-ada-again']);
    await expect(resolveReporter({ token })).resolves.toEqual({ gitRepoId: 'repo-ada-again' });
    // The first row of that name does not take it.
    await expect(setTokenHash('repo-ada', hash)).resolves.toBe(0);
  });

  it('replaces the repo’s previous hash, and storing it again changes nothing', async () => {
    const made = await reportTokenFor(ada);
    row('repo-ada').autograde_token_hash = 'a'.repeat(64);

    await expect(setTokenHash('repo-ada', made?.hash as string)).resolves.toBe(1);
    await expect(setTokenHash('repo-ada', made?.hash as string)).resolves.toBe(1);

    expect(row('repo-ada').autograde_token_hash).toBe(made?.hash);
  });
});

describe('reportTokenFor', () => {
  const ada = { classroomSlug: 'cs10', repoName: 'hw1-ada' };
  const saltOf = (id: string) => db.repos.find(r => r.id === id)?.autograde_token_salt;

  it('gives the repo a salt on first use, and the token derived from its id and that salt', async () => {
    const made = await reportTokenFor(ada);

    const salt = saltOf('repo-ada');
    expect(salt).toMatch(/^[0-9a-f]{32}$/);
    expect(made).toEqual({
      gitRepoId: 'repo-ada',
      ...autogradeReportToken('repo-ada', salt as string),
    });
    expect(isAutogradeReportToken(made?.token)).toBe(true);
    expect(made?.hash).toBe(hashAutogradeReportToken(made?.token as string));
    // No other repo was touched.
    expect(saltOf('repo-bob')).toBeNull();
    expect(saltOf('repo-ada-cs11')).toBeNull();
  });

  it('gives the same token on every call, and writes the salt once', async () => {
    const first = await reportTokenFor(ada);
    const salt = saltOf('repo-ada');
    const second = await reportTokenFor(ada);
    const third = await reportTokenFor(ada);

    expect(second).toEqual(first);
    expect(third).toEqual(first);
    expect(saltOf('repo-ada')).toBe(salt);
    expect(db.gitRepoUpdateMany).toHaveBeenCalledTimes(1);
  });

  it('gives two writers at once the same token for a repo that had none', async () => {
    const answers = await Promise.all(Array.from({ length: 8 }, () => reportTokenFor(ada)));

    expect(new Set(answers.map(answer => answer?.token)).size).toBe(1);
    expect(answers[0]).toEqual({
      gitRepoId: 'repo-ada',
      ...autogradeReportToken('repo-ada', saltOf('repo-ada') as string),
    });
  });

  it('sets the salt only where there is none: a writer that lost the race reads the winner’s', async () => {
    // Between this writer's read and its write, another one set the salt.
    db.gitRepoFindFirst.mockImplementationOnce(async () => {
      const row = db.repos.find(r => r.id === 'repo-ada') as RepoRow;
      const seen = { id: row.id, autograde_token_salt: row.autograde_token_salt };
      row.autograde_token_salt = 'the-winners-salt';
      return seen;
    });

    await expect(reportTokenFor(ada)).resolves.toEqual({
      gitRepoId: 'repo-ada',
      ...autogradeReportToken('repo-ada', 'the-winners-salt'),
    });
    expect(db.gitRepoUpdateMany).toHaveBeenCalledExactlyOnceWith({
      where: { id: 'repo-ada', autograde_token_salt: null },
      data: { autograde_token_salt: expect.stringMatching(/^[0-9a-f]{32}$/) },
    });
    expect(saltOf('repo-ada')).toBe('the-winners-salt');
  });

  it('gives each repo its own token, also the same repo name in another classroom', async () => {
    const tokens = [
      await reportTokenFor(ada),
      await reportTokenFor({ classroomSlug: 'cs10', repoName: 'hw1-bob' }),
      await reportTokenFor({ classroomSlug: 'cs11', repoName: 'hw1-ada' }),
    ];

    expect(new Set(tokens.map(answer => answer?.token)).size).toBe(3);
    // Each names the row it was derived from: the id the hash is later kept by.
    expect(tokens.map(answer => answer?.gitRepoId)).toEqual([
      'repo-ada',
      'repo-bob',
      'repo-ada-cs11',
    ]);
  });

  it('is null, and writes nothing, for a repo Classmoji has no row for', async () => {
    await expect(
      reportTokenFor({ classroomSlug: 'cs10', repoName: 'hw1-zed' })
    ).resolves.toBeNull();
    await expect(
      reportTokenFor({ classroomSlug: 'no-such-class', repoName: 'hw1-ada' })
    ).resolves.toBeNull();
    expect(db.gitRepoUpdateMany).not.toHaveBeenCalled();
    expect(db.gitRepoUpdate).not.toHaveBeenCalled();
  });

  it('is null when the row is gone before its salt could be read back', async () => {
    db.gitRepoUpdateMany.mockImplementationOnce(async () => {
      db.repos = db.repos.filter(r => r.id !== 'repo-ada');
      return { count: 0 };
    });

    await expect(reportTokenFor(ada)).resolves.toBeNull();
  });

  it('stores no hash: the repo’s older token keeps working until the workflow is committed', async () => {
    const older = signAutogradeRepoToken('cs10', 'cs10-org/hw1-ada');

    const made = await reportTokenFor(ada);

    expect(db.repos.find(r => r.id === 'repo-ada')?.autograde_token_hash).toBeNull();
    await expect(resolveReporter({ token: made?.token })).resolves.toBeNull();
    await expect(
      resolveReporter({ token: older, classroomSlug: 'cs10', repo: 'cs10-org/hw1-ada' })
    ).resolves.toEqual({ gitRepoId: 'repo-ada' });
  });

  it('names its repo once its hash is stored', async () => {
    const made = await reportTokenFor(ada);
    await setTokenHash('repo-ada', made?.hash as string);

    await expect(resolveReporter({ token: made?.token })).resolves.toEqual({
      gitRepoId: 'repo-ada',
    });
  });
});

describe('rotateToken', () => {
  const ada = { classroomSlug: 'cs10', repoName: 'hw1-ada' };
  const row = (id: string) => db.repos.find(r => r.id === id) as RepoRow;

  it('gives the repo a new salt and stores the hash of the token that salt gives', async () => {
    const before = await reportTokenFor(ada);
    await setTokenHash('repo-ada', before?.hash as string);
    const oldSalt = row('repo-ada').autograde_token_salt;

    await rotateToken('repo-ada');

    const { autograde_token_salt: salt, autograde_token_hash: hash } = row('repo-ada');
    expect(salt).toMatch(/^[0-9a-f]{32}$/);
    expect(salt).not.toBe(oldSalt);
    expect(hash).toBe(autogradeReportToken('repo-ada', salt as string).hash);
    expect(hash).not.toBe(before?.hash);
    // One row, by its id.
    expect(db.gitRepoUpdate).toHaveBeenLastCalledWith({
      where: { id: 'repo-ada' },
      data: { autograde_token_salt: salt, autograde_token_hash: hash },
    });
  });

  it('refuses the token the repo’s workflow holds from then on', async () => {
    const before = await reportTokenFor(ada);
    await setTokenHash('repo-ada', before?.hash as string);
    await expect(resolveReporter({ token: before?.token })).resolves.toEqual({
      gitRepoId: 'repo-ada',
    });

    await rotateToken('repo-ada');

    await expect(resolveReporter({ token: before?.token })).resolves.toBeNull();
  });

  it('keeps the older HMAC token refused: the hash is replaced, never cleared', async () => {
    const older = signAutogradeRepoToken('cs10', 'cs10-org/hw1-ada');
    const claim = { token: older, classroomSlug: 'cs10', repo: 'cs10-org/hw1-ada' };
    const before = await reportTokenFor(ada);
    await setTokenHash('repo-ada', before?.hash as string);
    await expect(resolveReporter(claim)).resolves.toBeNull();

    await rotateToken('repo-ada');

    expect(row('repo-ada').autograde_token_hash).not.toBeNull();
    await expect(resolveReporter(claim)).resolves.toBeNull();
  });

  it('refuses the older HMAC token of a repo that never had another, too', async () => {
    const older = signAutogradeRepoToken('cs10', 'cs10-org/hw1-ada');
    const claim = { token: older, classroomSlug: 'cs10', repo: 'cs10-org/hw1-ada' };
    await expect(resolveReporter(claim)).resolves.toEqual({ gitRepoId: 'repo-ada' });

    await rotateToken('repo-ada');

    await expect(resolveReporter(claim)).resolves.toBeNull();
  });

  it('makes the next workflow written carry the new token, which then reports', async () => {
    const before = await reportTokenFor(ada);
    await setTokenHash('repo-ada', before?.hash as string);
    await rotateToken('repo-ada');

    const after = await reportTokenFor(ada);

    expect(after?.token).not.toBe(before?.token);
    // The hash rotation stored is already this token's.
    expect(after?.hash).toBe(row('repo-ada').autograde_token_hash);
    await expect(resolveReporter({ token: after?.token })).resolves.toEqual({
      gitRepoId: 'repo-ada',
    });
  });

  it('gives a different token each time', async () => {
    await rotateToken('repo-ada');
    const first = row('repo-ada').autograde_token_hash;
    await rotateToken('repo-ada');

    expect(row('repo-ada').autograde_token_hash).not.toBe(first);
  });

  it('leaves every other repo as it was', async () => {
    const bob = await reportTokenFor({ classroomSlug: 'cs10', repoName: 'hw1-bob' });
    await setTokenHash('repo-bob', bob?.hash as string);

    await rotateToken('repo-ada');

    await expect(resolveReporter({ token: bob?.token })).resolves.toEqual({
      gitRepoId: 'repo-bob',
    });
    expect(row('repo-ada-cs11')).toMatchObject({
      autograde_token_hash: null,
      autograde_token_salt: null,
    });
  });

  it('throws for an id with no row', async () => {
    await expect(rotateToken('repo-nobody')).rejects.toMatchObject({ code: 'P2025' });
  });
});

describe('saveReport', () => {
  const REPORT = {
    sha: 'abc1234',
    runId: '900',
    runAttempt: '1',
    results: { t1: { name: 'adds', result: pass }, t2: { name: 'subtracts', result: pass } },
  };

  it('saves one result row with the totals and each grader’s outcome', async () => {
    await expect(saveReport('repo-ada', REPORT)).resolves.toEqual({
      ok: true,
      totalTests: 2,
      passedTests: 2,
    });

    expect(db.resultCreate).toHaveBeenCalledExactlyOnceWith({
      data: {
        git_repo_id: 'repo-ada',
        commit_sha: 'abc1234',
        run_id: '900',
        run_attempt: '1',
        conclusion: 'success',
        total_tests: 2,
        passed_tests: 2,
        details: {
          t1: { name: 'adds', outcome: 'success' },
          t2: { name: 'subtracts', outcome: 'success' },
        },
      },
    });
  });

  it('is a failure when any grader did not pass', async () => {
    const out = await saveReport('repo-ada', {
      ...REPORT,
      results: { t1: { name: 'adds', result: pass }, t2: { name: 'subtracts', result: fail } },
    });

    expect(out).toEqual({ ok: true, totalTests: 2, passedTests: 1 });
    expect(db.results[0]).toMatchObject({
      conclusion: 'failure',
      details: {
        t1: { name: 'adds', outcome: 'success' },
        t2: { name: 'subtracts', outcome: 'failure' },
      },
    });
  });

  it('is a failure, with zero tests, when the report has no graders', async () => {
    await expect(saveReport('repo-ada', { ...REPORT, results: {} })).resolves.toEqual({
      ok: true,
      totalTests: 0,
      passedTests: 0,
    });
    expect(db.results[0]).toMatchObject({ conclusion: 'failure', total_tests: 0 });
  });

  it.each([
    ['the grader’s own status', { status: 'pass' }, 'success'],
    [
      'the first test’s status when there is no overall one',
      { tests: [{ status: 'pass' }] },
      'success',
    ],
    [
      'a failing overall status over a passing first test',
      { status: 'fail', tests: [{ status: 'pass' }] },
      'failure',
    ],
    ['an error status', { status: 'error' }, 'failure'],
    ['a status in another case', { status: 'PASS' }, 'failure'],
    ['no status at all', { version: 1 }, 'failure'],
  ])('decodes a grader’s base64 result by %s', async (_label, decoded, outcome) => {
    const result = Buffer.from(JSON.stringify(decoded)).toString('base64');

    await saveReport('repo-ada', { ...REPORT, results: { t: { name: 't', result } } });

    expect((db.results[0].details as Record<string, { outcome: string }>).t.outcome).toBe(outcome);
  });

  it.each([
    ['no result', undefined],
    ['an empty result', ''],
    ['a result that is not base64 of JSON', 'not base64 json'],
    ['base64 of JSON null', Buffer.from('null').toString('base64')],
    ['the word pass, undecoded', 'pass'],
    // What a check before this one should have refused; never allocated from.
    ['a result that is an object with a length', { length: 1e9 } as unknown as string],
  ])('counts a grader with %s as failed, without throwing', async (_label, result) => {
    await expect(
      saveReport('repo-ada', { ...REPORT, results: { t: { name: 't', result } } })
    ).resolves.toEqual({ ok: true, totalTests: 1, passedTests: 0 });
  });

  it('cuts a grader name to 200 characters, and keeps a missing or non-string one out', async () => {
    await saveReport('repo-ada', {
      ...REPORT,
      results: {
        long: { name: 'n'.repeat(5000), result: pass },
        none: { result: pass },
        odd: { name: 7 as unknown as string, result: pass },
      },
    });

    const details = db.results[0].details as Record<string, { name?: string }>;
    expect(details.long.name).toHaveLength(200);
    expect(details.none.name).toBeUndefined();
    expect(details.odd.name).toBeUndefined();
  });

  it('answers a second report of the same attempt of a run as a repeat, writing nothing', async () => {
    await saveReport('repo-ada', REPORT);

    await expect(saveReport('repo-ada', REPORT)).resolves.toEqual({ ok: true, repeat: true });

    expect(db.resultFindFirst).toHaveBeenLastCalledWith({
      where: { git_repo_id: 'repo-ada', commit_sha: 'abc1234', run_id: '900', run_attempt: '1' },
      select: { id: true },
    });
    expect(db.results).toHaveLength(1);
  });

  it.each([
    ['another attempt of the run', { runAttempt: '2' }],
    ['another run', { runId: '901' }],
    ['another commit', { sha: 'def5678' }],
  ])('saves %s as a new result', async (_label, change) => {
    await saveReport('repo-ada', REPORT);

    await expect(saveReport('repo-ada', { ...REPORT, ...change })).resolves.toMatchObject({
      ok: true,
      totalTests: 2,
    });
    expect(db.results).toHaveLength(2);
  });

  it('saves the same attempt of the same run for another repo', async () => {
    await saveReport('repo-ada', REPORT);

    await expect(saveReport('repo-bob', REPORT)).resolves.toMatchObject({ totalTests: 2 });
    expect(db.results.map(r => r.git_repo_id)).toEqual(['repo-ada', 'repo-bob']);
  });

  it.each([
    ['no run id', { runId: null }],
    ['no attempt (a workflow from before attempts were sent)', { runAttempt: null }],
    ['neither', { runId: null, runAttempt: null }],
  ])('never looks for a repeat with %s: each report is saved', async (_label, change) => {
    const report = { ...REPORT, ...change };

    await saveReport('repo-ada', report);
    await expect(saveReport('repo-ada', report)).resolves.toMatchObject({ totalTests: 2 });

    expect(db.resultFindFirst).not.toHaveBeenCalled();
    expect(db.results).toHaveLength(2);
    expect(db.results[1]).toMatchObject({
      run_id: report.runId,
      run_attempt: report.runAttempt,
    });
  });

  it('answers a repeat when the write hits the unique index (two deliveries raced past the check)', async () => {
    db.resultCreate.mockRejectedValue(
      Object.assign(new Error('Unique constraint'), { code: 'P2002' })
    );

    await expect(saveReport('repo-ada', REPORT)).resolves.toEqual({ ok: true, repeat: true });
  });

  it.each([
    ['a database that cannot be reached', Object.assign(new Error('down'), { code: 'P1001' })],
    ['a repo deleted meanwhile (foreign key)', Object.assign(new Error('fk'), { code: 'P2003' })],
    ['an error with no code', new Error('boom')],
  ])('throws on %s: only the unique index means a repeat', async (_label, error) => {
    db.resultCreate.mockRejectedValue(error);

    await expect(saveReport('repo-ada', REPORT)).rejects.toBe(error);
  });
});
