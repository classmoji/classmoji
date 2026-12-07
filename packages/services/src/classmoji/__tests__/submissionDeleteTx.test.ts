/**
 * A person's submission or repository delete reads its snapshot and deletes in
 * one transaction (`gitRepoAssignment.deleteWithSnapshot`,
 * `gitRepo.deleteInClassroomWithSnapshot`). The cascade of a repository with
 * many submissions takes far longer than Prisma's 5 s default or the webhook
 * transactions' 15 s, so both pass a generous limit of their own. Prisma is
 * mocked; the locks and the snapshot are pinned on a real database in
 * gradingAudit.integration.test.ts.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const transaction = vi.fn();

vi.mock('@classmoji/database', () => {
  const client: Record<string, unknown> = {
    $queryRaw: async () => [{ id: 'locked' }],
    gitRepoAssignment: {
      findUnique: async () => null,
      findMany: async () => [],
      delete: async ({ where }: { where: { id: string } }) => ({ id: where.id }),
    },
    gitRepo: { deleteMany: async () => ({ count: 1 }) },
  };
  client.$transaction = (fn: (tx: unknown) => unknown, options: unknown) => {
    transaction(options);
    return fn(client);
  };
  return {
    default: () => client,
    GIT_IDENTITY: {},
    USER_PUBLIC_SELECT: {},
    USER_STAFF_VIEW_SELECT: {},
  };
});
vi.mock('../../git/index.ts', () => ({ getGitProvider: vi.fn() }));

const { deleteWithSnapshot, SUBMISSION_DELETE_TX } =
  await import('../gitRepoAssignment.service.ts');
const { deleteInClassroomWithSnapshot } = await import('../gitRepo.service.ts');

const GIT_REPO = '11111111-2222-4333-8444-555555555555';
const CLASSROOM = '66666666-7777-4888-8999-aaaaaaaaaaaa';
const LONG = { isolationLevel: 'ReadCommitted', maxWait: 5_000, timeout: 300_000 };

beforeEach(() => transaction.mockReset());

describe('submission delete transactions', () => {
  it('the limit is minutes, not the 5 s default or the webhooks’ 15 s', () => {
    expect(SUBMISSION_DELETE_TX).toEqual(LONG);
  });

  it('deleteWithSnapshot passes it', async () => {
    await deleteWithSnapshot('submission-1');
    expect(transaction).toHaveBeenCalledExactlyOnceWith(LONG);
  });

  it('deleteInClassroomWithSnapshot passes it', async () => {
    await deleteInClassroomWithSnapshot(GIT_REPO, CLASSROOM);
    expect(transaction).toHaveBeenCalledExactlyOnceWith(LONG);
  });
});
