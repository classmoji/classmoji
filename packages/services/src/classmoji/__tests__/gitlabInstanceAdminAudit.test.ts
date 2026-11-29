import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * A platform admin's change to a Gitlab instance (approve, decline, turn on
 * or off, replace credentials) is saved in ONE transaction with the platform
 * audit row its caller hands over, so a change whose row cannot be written
 * does not happen, and a change that fails writes no row. The requester's
 * email goes after the transaction, as before. Without a row, each change is
 * the single query it always was.
 */

type Query = { query: string; args: unknown };

const mocks = vi.hoisted(() => ({
  findUnique: vi.fn(),
  transaction: vi.fn(),
  trigger: vi.fn(),
  order: [] as string[],
}));

vi.mock('@trigger.dev/sdk', () => ({
  tasks: {
    trigger: (...a: unknown[]) => {
      mocks.order.push('email');
      return mocks.trigger(...a);
    },
  },
}));

// The query builders return tagged descriptors, so a test can see which
// queries went into the transaction; `$transaction` stands in for the database.
const UPDATED = { id: 'inst-1', host: 'https://gitlab.school.edu', requester_email: null };
vi.mock('@classmoji/database', () => ({
  default: () => ({
    gitLabInstance: {
      findUnique: (...a: unknown[]) => mocks.findUnique(...a),
      update: (args: unknown) => {
        const query: Query = { query: 'update', args };
        // Awaited alone (no audit row): the row the update returns.
        return Object.assign(Promise.resolve(UPDATED), query);
      },
      delete: (args: unknown) => Object.assign(Promise.resolve(UPDATED), { query: 'delete', args }),
    },
    platformAuditLog: { create: (args: unknown): Query => ({ query: 'audit', args }) },
    $transaction: (...a: unknown[]) => mocks.transaction(...a),
  }),
}));

const svc = await import('../gitlabInstance.service.ts');

const ROW = {
  actor_id: 'admin-1',
  action: 'gitlab_instance.approve',
  target_type: 'gitlab_instance',
  target_id: 'inst-1',
  classroom_id: null,
  data: { host: 'https://gitlab.school.edu' },
};

/** The queries of the one transaction, by tag. */
const batch = () => (mocks.transaction.mock.calls[0][0] as Query[]).map(q => q.query);

beforeEach(() => {
  mocks.findUnique.mockReset();
  mocks.transaction.mockReset();
  mocks.trigger.mockReset();
  mocks.order.length = 0;
  mocks.transaction.mockImplementation(async (queries: Query[]) => {
    mocks.order.push('transaction');
    return queries.map(q => (q.query === 'audit' ? { id: 'row-1' } : UPDATED));
  });
});

describe('Gitlab instance changes with their platform row', () => {
  it('approve: the update and the row in one transaction, then the email', async () => {
    mocks.transaction.mockImplementation(async (queries: Query[]) => {
      mocks.order.push('transaction');
      return queries.map(q =>
        q.query === 'audit' ? { id: 'row-1' } : { ...UPDATED, requester_email: 'a@school.edu' }
      );
    });
    await svc.approve('inst-1', { audit: ROW });
    expect(batch()).toEqual(['update', 'audit']);
    expect((mocks.transaction.mock.calls[0][0] as Query[])[1].args).toEqual({ data: ROW });
    expect(mocks.order).toEqual(['transaction', 'email']);
  });

  it('approve of an instance already approved: saved and sent as before, no second row', async () => {
    mocks.findUnique.mockResolvedValue({ approved_at: new Date('2026-11-01T00:00:00Z') });
    const row = await svc.approve('inst-1', { audit: ROW });
    // The update alone, its approval time stamped again.
    expect(row).toEqual(UPDATED);
    expect(mocks.findUnique).toHaveBeenCalledWith({
      where: { id: 'inst-1' },
      select: { approved_at: true },
    });
    expect(mocks.transaction).not.toHaveBeenCalled();
  });

  it('approve of an instance that cannot be read keeps the row in the batch', async () => {
    mocks.findUnique.mockResolvedValue(null);
    await svc.approve('inst-1', { audit: ROW });
    expect(batch()).toEqual(['update', 'audit']);
  });

  it('decline: the delete and the row in one transaction; an approved one writes none', async () => {
    mocks.findUnique.mockResolvedValue({ ...UPDATED, approved_at: null });
    await svc.reject('inst-1', { audit: { ...ROW, action: 'gitlab_instance.reject' } });
    expect(batch()).toEqual(['delete', 'audit']);

    mocks.transaction.mockClear();
    mocks.findUnique.mockResolvedValue({ ...UPDATED, approved_at: new Date() });
    await expect(svc.reject('inst-1', { audit: ROW })).rejects.toMatchObject({ code: 'exists' });
    mocks.findUnique.mockResolvedValue(null);
    await expect(svc.reject('inst-1', { audit: ROW })).resolves.toBeNull();
    expect(mocks.transaction).not.toHaveBeenCalled();
  });

  it('turn on or off, and replace credentials: one transaction each', async () => {
    await expect(svc.setDisabled('inst-1', true, { audit: ROW })).resolves.toEqual(UPDATED);
    expect(batch()).toEqual(['update', 'audit']);
    mocks.transaction.mockClear();
    await svc.updateCredentials('inst-1', 'app-1', 'secret-1', { audit: ROW });
    expect(batch()).toEqual(['update', 'audit']);
    // The row is the caller's; the secret is only ever stored encrypted.
    const [update, audit] = mocks.transaction.mock.calls[0][0] as Query[];
    expect(JSON.stringify(audit)).not.toContain('secret-1');
    expect(JSON.stringify(update)).not.toContain('secret-1');
  });

  it('a change that fails takes its row with it', async () => {
    mocks.transaction.mockRejectedValue(Object.assign(new Error('gone'), { code: 'P2025' }));
    await expect(svc.approve('inst-1', { audit: ROW })).rejects.toThrow('gone');
    expect(mocks.order).not.toContain('email');
  });

  it('without a row, each change is its single query, as before', async () => {
    await expect(svc.setDisabled('inst-1', false)).resolves.toEqual(UPDATED);
    await svc.approve('inst-1');
    await svc.updateCredentials('inst-1', 'app-1', 'secret-1');
    expect(mocks.transaction).not.toHaveBeenCalled();
  });
});
