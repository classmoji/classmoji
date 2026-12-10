/**
 * `equalsIgnoringCase` escapes `\`, `%` and `_` because Prisma sends a
 * case-insensitive `equals` to Postgres as `ILIKE $n` with no `ESCAPE` clause,
 * where a backslash is the escape character. This pins that SQL. No database:
 * the client runs on a stand-in driver adapter (Prisma's
 * `SqlDriverAdapterFactory` from `@prisma/driver-adapter-utils`) that records
 * each query and answers with no rows.
 */
import { describe, expect, it } from 'vitest';
import { PrismaClient } from '@classmoji/database/client';
import { equalsIgnoringCase } from '../textMatch.ts';
import { whereGitUsername } from '../gitIdentity.ts';

type Query = { sql: string; args: unknown[] };

const PIN =
  'Prisma no longer sends a case-insensitive equals as a bare `ILIKE $n` (no ESCAPE clause): ' +
  're-check equalsIgnoringCase (packages/database/textMatch.ts) against the new SQL before bumping Prisma.';
const ESCAPED = 'equalsIgnoringCase sends the value with \\, % and _ each escaped by a backslash.';

/** A driver adapter factory whose connection records every query and returns no rows. */
const recordingAdapter = (queries: Query[]) => {
  const info = { provider: 'postgres' as const, adapterName: 'recording-stand-in' };
  const noRows = { columnNames: [], columnTypes: [], rows: [] };
  const record = (query: Query) => queries.push({ sql: query.sql, args: query.args });
  return {
    ...info,
    connect: async () => ({
      ...info,
      queryRaw: async (query: Query) => (record(query), noRows),
      executeRaw: async (query: Query) => (record(query), 0),
      executeScript: async () => {},
      startTransaction: async () => {
        throw new Error('the stand-in adapter runs no transactions');
      },
      dispose: async () => {},
    }),
  };
};

/** The queries `run` sends. A stand-in, not a connection: getPrisma() would open a real one. */
const queriesOf = async (run: (prisma: PrismaClient) => Promise<unknown>): Promise<Query[]> => {
  const queries: Query[] = [];
  const prisma = new PrismaClient({ adapter: recordingAdapter(queries) as never });
  try {
    await run(prisma);
  } finally {
    await prisma.$disconnect();
  }
  return queries;
};

/** The one query that compares `column`, its SQL and its parameters. */
const comparing = (queries: Query[], column: string) => {
  const matches = queries.filter(query => query.sql.includes(`"${column}"`));
  expect(matches, `one query on "${column}"`).toHaveLength(1);
  return matches[0];
};

describe('the SQL equalsIgnoringCase relies on', () => {
  it('compares a column with a bare ILIKE and the escaped value', async () => {
    const value = 'A_b%c\\d@school.edu';
    const query = comparing(
      await queriesOf(prisma =>
        prisma.user.findMany({ where: { email: equalsIgnoringCase(value) } })
      ),
      'email'
    );

    expect(query.sql, PIN).toMatch(/"email" ILIKE \$\d+/);
    expect(query.sql, PIN).not.toMatch(/\bESCAPE\b/i);
    expect(query.args, ESCAPED).toContain('A\\_b\\%c\\\\d@school.edu');
  });

  it('does the same inside the whereGitUsername relation filter', async () => {
    const query = comparing(
      await queriesOf(prisma =>
        prisma.user.findFirst({
          where: whereGitUsername('Ada_L', { provider: 'GITLAB', gitlab_instance_id: '' }),
        })
      ),
      'username'
    );

    expect(query.sql, PIN).toMatch(/"username" ILIKE \$\d+/);
    expect(query.sql, PIN).not.toMatch(/\bESCAPE\b/i);
    expect(query.args, ESCAPED).toContain('Ada\\_L');
  });
});
