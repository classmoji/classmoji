/**
 * The audit rows of live editing are written without making a join or an
 * edit wait for them, and a shutdown waits (a short while at most) for the
 * ones still being written. A row the server cannot build because the
 * connection lacks what it needs leaves one `audit_miss` line; an agent's
 * direct connection has no row here at all (its tool writes its own).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { roomName } from '@classmoji/collab';

import {
  flushPendingAudit,
  pendingAuditCount,
  recordAudit,
  type AuditEntry,
  type AuditSink,
} from '../src/audit.ts';
import {
  CLASSROOM_ID,
  connect,
  makePage,
  startServer,
  type TestClient,
  type TestServer,
} from './helpers.ts';

const PAGE = 'page-flush';
const ROOM = roomName('page', PAGE, 1);

const entry: AuditEntry = {
  userId: 'teacher-1',
  classroomId: CLASSROOM_ID,
  role: 'TEACHER',
  action: 'COLLAB_JOIN',
  resourceType: 'PAGES',
  resourceId: PAGE,
  data: { tool: 'collab' },
};

/** A sink whose writes wait until `release()` is called. */
function heldSink() {
  const written: AuditEntry[] = [];
  let release!: () => void;
  const gate = new Promise<void>(resolve => (release = resolve));
  const sink: AuditSink = {
    async record(row) {
      await gate;
      written.push(row);
    },
    async recordNonMemberRefusal() {
      await gate;
    },
  };
  return { sink, written, release };
}

describe('recordAudit and flushPendingAudit', () => {
  it('returns at once; the write is kept until it settles', async () => {
    const { sink, written, release } = heldSink();
    recordAudit(sink, entry);
    expect(pendingAuditCount()).toBe(1);
    expect(written).toEqual([]);

    const flushed = flushPendingAudit(5_000);
    release();
    await flushed;
    expect(written).toEqual([entry]);
    expect(pendingAuditCount()).toBe(0);
  });

  it('waits no longer than its bound for a write that never settles', async () => {
    const { sink, release } = heldSink();
    recordAudit(sink, entry);
    const started = Date.now();
    await flushPendingAudit(50);
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(pendingAuditCount()).toBe(1);
    release();
    await flushPendingAudit(5_000);
    expect(pendingAuditCount()).toBe(0);
  });

  it('a failed write is logged and dropped, not thrown', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      recordAudit({ record: async () => Promise.reject(new Error('down')) } as never, entry);
      await flushPendingAudit(5_000);
      expect(pendingAuditCount()).toBe(0);
      expect(logged).toHaveBeenCalledTimes(1);
    } finally {
      logged.mockRestore();
    }
  });
});

describe('the server', () => {
  let server: TestServer;
  const clients: TestClient[] = [];

  beforeEach(async () => {
    server = await startServer();
    server.world.pages.set(PAGE, makePage(PAGE));
    server.world.content.set(PAGE, { blocks: [] });
    server.world.roles.set(`teacher-1:${CLASSROOM_ID}`, 'TEACHER');
  });

  afterEach(async () => {
    for (const client of clients.splice(0)) client.destroy();
    await server?.close().catch(() => {});
  });

  it('a join does not wait for its row, and shutdown waits for the rows still being written', async () => {
    let release!: () => void;
    const gate = new Promise<void>(resolve => (release = resolve));
    const record = server.audit.record.bind(server.audit);
    server.audit.record = async row => {
      await gate;
      await record(row);
    };

    const client = connect(server, ROOM);
    clients.push(client);
    // Synced while the JOIN row is still held.
    await client.synced;
    expect(server.audit.entries).toEqual([]);
    expect(pendingAuditCount()).toBeGreaterThan(0);

    // Released only after the shutdown has started: it must still land.
    const closing = server.close();
    setTimeout(release, 100);
    await closing;
    expect(server.audit.entries.map(row => row.action)).toEqual(
      expect.arrayContaining(['COLLAB_JOIN', 'COLLAB_LEAVE'])
    );
    expect(pendingAuditCount()).toBe(0);
  });

  it('a socket with no role leaves one audit_miss line instead of a row', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const audit = (
        server.runtime as unknown as {
          auditConnection(action: string, context: unknown): void;
        }
      ).auditConnection.bind(server.runtime);
      audit('COLLAB_JOIN', {
        userId: 'teacher-1',
        classroomId: CLASSROOM_ID,
        kind: 'page',
        docId: PAGE,
      });
      await flushPendingAudit(1_000);

      expect(server.audit.entries).toEqual([]);
      const misses = logged.mock.calls.filter(call => call[0] === 'audit_miss');
      expect(misses).toHaveLength(1);
      expect(JSON.parse(String(misses[0][1]))).toEqual({
        reason: 'collab: row not written, missing role',
        row: {
          user_id: 'teacher-1',
          classroom_id: CLASSROOM_ID,
          role: null,
          action: 'COLLAB_JOIN',
          resource_type: 'PAGES',
          resource_id: PAGE,
          data: { tool: 'collab' },
        },
      });
    } finally {
      logged.mockRestore();
    }
  });

  it("an agent's direct connection has no row and no audit_miss line", async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const audit = (
        server.runtime as unknown as {
          auditConnection(action: string, context: unknown): void;
        }
      ).auditConnection.bind(server.runtime);
      audit('COLLAB_LEAVE', {
        userId: 'teacher-1',
        name: 'Agent',
        kind: 'page',
        docId: PAGE,
        classroomId: CLASSROOM_ID,
        agent: true,
      });
      await flushPendingAudit(1_000);

      expect(server.audit.entries).toEqual([]);
      expect(logged.mock.calls.filter(call => call[0] === 'audit_miss')).toEqual([]);
    } finally {
      logged.mockRestore();
    }
  });
});
