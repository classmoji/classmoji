/**
 * The runs for deliveries the web app stored (`inbound_events`).
 *
 * `webhook-gitlab-instance` gets only a row's id: what it handles, for which
 * Gitlab and timed when, all come from the row, never from the payload of the
 * run. `inbound-events-dispatch` starts the run of every row the web app could
 * not start one for, under the key the web app uses (so a run it did start is
 * not started twice), marks the row once the run is started, and fails when a
 * row could not be started, leaving it for the next run. It also drops rows
 * older than a week, and says so loudly when one of them never had a run.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  findById: vi.fn(),
  findUndispatched: vi.fn(),
  markDispatched: vi.fn(),
  prune: vi.fn(),
  handleGitlabInstanceEvent: vi.fn(),
  createKey: vi.fn(),
  gitlabTrigger: vi.fn(),
  autogradeTrigger: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
}));

vi.mock('@trigger.dev/sdk', () => ({
  // A task is its config, with a `trigger` this test can watch.
  task: (config: { id: string }) => ({
    ...config,
    trigger: (...a: unknown[]) => mocks.gitlabTrigger(...a),
  }),
  schedules: { task: (config: unknown) => config },
  idempotencyKeys: { create: (...a: unknown[]) => mocks.createKey(...a) },
  logger: {
    info: (...a: unknown[]) => mocks.info(...a),
    warn: (...a: unknown[]) => mocks.warn(...a),
    error: (...a: unknown[]) => mocks.error(...a),
  },
}));

vi.mock('@classmoji/services', () => ({
  ClassmojiService: {
    inboundEvent: {
      findById: (...a: unknown[]) => mocks.findById(...a),
      findUndispatched: (...a: unknown[]) => mocks.findUndispatched(...a),
      markDispatched: (...a: unknown[]) => mocks.markDispatched(...a),
      prune: (...a: unknown[]) => mocks.prune(...a),
    },
  },
}));

vi.mock('../../webhooks/gitlab.ts', () => ({
  handleGitlabInstanceEvent: (...a: unknown[]) => mocks.handleGitlabInstanceEvent(...a),
}));

vi.mock('../autograde.ts', () => ({
  ingestAutogradeReportTask: {
    id: 'ingest_autograde_report',
    trigger: (...a: unknown[]) => mocks.autogradeTrigger(...a),
  },
}));

const { gitlabInstanceWebhookTask, dispatchInboundEventsTask, inboundEventRunKey } =
  await import('../inboundEvents.ts');

const handle = (payload: unknown) =>
  (gitlabInstanceWebhookTask as unknown as { run: (p: unknown) => Promise<unknown> }).run(payload);
const dispatch = () =>
  (dispatchInboundEventsTask as unknown as { run: () => Promise<unknown> }).run();

const RECEIVED_AT = new Date('2026-12-24T10:00:00.000Z');
const NOW = new Date('2026-12-24T12:00:00.000Z');
const PUSH = { object_kind: 'push', project: { web_url: 'https://gitlab.school.edu/a/b' } };
const storedGitlab = (extra: Record<string, unknown> = {}) => ({
  id: 'event-1',
  source: 'gitlab',
  scope_id: 'inst-school',
  dedup_key: 'delivery-1',
  event: 'Push Hook',
  payload: PUSH,
  received_at: RECEIVED_AT,
  dispatched_at: RECEIVED_AT,
  ...extra,
});

beforeEach(() => {
  for (const mock of Object.values(mocks)) mock.mockReset();
  mocks.findById.mockResolvedValue(storedGitlab());
  mocks.handleGitlabInstanceEvent.mockResolvedValue(true);
  mocks.findUndispatched.mockResolvedValue([]);
  mocks.markDispatched.mockResolvedValue(undefined);
  mocks.prune.mockResolvedValue({ count: 0, undispatched: 0 });
  mocks.createKey.mockImplementation(async (key: string, options: { scope: string }) => ({
    key,
    scope: options?.scope,
  }));
  mocks.gitlabTrigger.mockResolvedValue({ id: 'run_gitlab' });
  mocks.autogradeTrigger.mockResolvedValue({ id: 'run_autograde' });
});

describe('inboundEventRunKey', () => {
  it('is one key per stored delivery', () => {
    expect(inboundEventRunKey('event-1')).toBe('inbound-event:event-1');
    expect(inboundEventRunKey('event-2')).not.toBe(inboundEventRunKey('event-1'));
  });
});

describe('webhook-gitlab-instance', () => {
  it('is declared under the id the web app and the dispatcher start', () => {
    expect((gitlabInstanceWebhookTask as unknown as { id: string }).id).toBe(
      'webhook-gitlab-instance'
    );
  });

  it('hands the stored delivery to the handler: its Gitlab, event, body and the time it was stored', async () => {
    await expect(handle({ eventId: 'event-1' })).resolves.toEqual({ handled: true });

    expect(mocks.findById).toHaveBeenCalledExactlyOnceWith('event-1');
    expect(mocks.handleGitlabInstanceEvent).toHaveBeenCalledExactlyOnceWith(
      'inst-school',
      'Push Hook',
      PUSH,
      RECEIVED_AT
    );
  });

  it('reads everything from the row: nothing else in the run’s payload is used', async () => {
    await handle({
      eventId: 'event-1',
      // A caller that could start the task still cannot choose any of these.
      scope_id: 'inst-other',
      instanceId: 'inst-other',
      event: 'Issue Hook',
      payload: { forged: true },
      body: { forged: true },
    });

    expect(mocks.handleGitlabInstanceEvent).toHaveBeenCalledExactlyOnceWith(
      'inst-school',
      'Push Hook',
      PUSH,
      RECEIVED_AT
    );
  });

  it('handles nothing for an id with no row', async () => {
    mocks.findById.mockResolvedValue(null);

    await expect(handle({ eventId: 'gone' })).resolves.toEqual({ handled: false });

    expect(mocks.handleGitlabInstanceEvent).not.toHaveBeenCalled();
    expect(mocks.warn).toHaveBeenCalledWith(expect.any(String), { eventId: 'gone' });
  });

  it.each([['autograde'], ['github'], ['GITLAB'], ['']])(
    'handles nothing for a row whose source is %j: a report is no Gitlab delivery',
    async source => {
      // Its scope is a git repo id, which must never be read as an instance id.
      mocks.findById.mockResolvedValue(storedGitlab({ source, scope_id: 'gitrepo-1' }));

      await expect(handle({ eventId: 'event-1' })).resolves.toEqual({ handled: false });

      expect(mocks.handleGitlabInstanceEvent).not.toHaveBeenCalled();
    }
  );

  it('reports an event the handler ignored (about another Gitlab’s project) as not handled', async () => {
    mocks.handleGitlabInstanceEvent.mockResolvedValue(false);

    await expect(handle({ eventId: 'event-1' })).resolves.toEqual({ handled: false });
    expect(mocks.info).toHaveBeenCalledWith(expect.any(String), { eventId: 'event-1' });
  });

  it('fails the run when the handler fails, so it is tried again', async () => {
    mocks.handleGitlabInstanceEvent.mockRejectedValue(new Error('database down'));

    await expect(handle({ eventId: 'event-1' })).rejects.toThrow('database down');
    expect(
      (gitlabInstanceWebhookTask as unknown as { retry: { maxAttempts: number } }).retry.maxAttempts
    ).toBeGreaterThan(1);
  });
});

describe('inbound-events-dispatch', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    return () => {
      vi.useRealTimers();
    };
  });

  it('runs every half hour, within a minute of the cron time', () => {
    const config = dispatchInboundEventsTask as unknown as { id: string; cron: unknown };
    expect(config.id).toBe('inbound-events-dispatch');
    // Without `window` a scheduled run can start up to an hour after its time.
    // Not more often: every run is billed, and the web app starts most runs itself.
    expect(config.cron).toEqual({ pattern: '*/30 * * * *', window: '1m' });
  });

  it('asks for rows stored more than a minute ago, and prunes rows older than a week', async () => {
    await expect(dispatch()).resolves.toEqual({ started: 0, pruned: 0 });

    // The web app starts most runs within a second: a younger row is still its own.
    expect(mocks.findUndispatched).toHaveBeenCalledExactlyOnceWith(
      new Date('2026-12-24T11:59:00.000Z'),
      200
    );
    expect(mocks.prune).toHaveBeenCalledExactlyOnceWith(new Date('2026-12-17T12:00:00.000Z'));
    expect(mocks.gitlabTrigger).not.toHaveBeenCalled();
    expect(mocks.autogradeTrigger).not.toHaveBeenCalled();
    expect(mocks.error).not.toHaveBeenCalled();
  });

  it('reports how many rows it dropped, and logs no error when each had its run started', async () => {
    mocks.prune.mockResolvedValue({ count: 12, undispatched: 0 });

    await expect(dispatch()).resolves.toEqual({ started: 0, pruned: 12 });
    expect(mocks.error).not.toHaveBeenCalled();
  });

  it('logs an error, with the count, when rows were dropped without a run ever starting', async () => {
    mocks.prune.mockResolvedValue({ count: 12, undispatched: 3 });

    // Lost for good, but the run itself did what it could: it does not fail.
    await expect(dispatch()).resolves.toEqual({ started: 0, pruned: 12 });
    expect(mocks.error).toHaveBeenCalledExactlyOnceWith(
      'Stored deliveries dropped without a run ever starting',
      { undispatched: 3 }
    );
  });

  it('logs the dropped rows on a run that fails, too', async () => {
    mocks.findUndispatched.mockResolvedValue([{ id: 'event-1', source: 'gitlab' }]);
    mocks.gitlabTrigger.mockRejectedValue(new Error('down'));
    mocks.prune.mockResolvedValue({ count: 2, undispatched: 2 });

    await expect(dispatch()).rejects.toThrow('1 stored deliveries could not be started');
    expect(mocks.error).toHaveBeenCalledWith(
      'Stored deliveries dropped without a run ever starting',
      { undispatched: 2 }
    );
  });

  it('starts each undispatched row’s own task with the row’s id, and marks it', async () => {
    mocks.findUndispatched.mockResolvedValue([
      { id: 'event-g', source: 'gitlab' },
      { id: 'event-a', source: 'autograde' },
    ]);
    mocks.prune.mockResolvedValue({ count: 4, undispatched: 0 });

    await expect(dispatch()).resolves.toEqual({ started: 2, pruned: 4 });

    expect(mocks.gitlabTrigger).toHaveBeenCalledExactlyOnceWith(
      { eventId: 'event-g' },
      {
        idempotencyKey: { key: 'inbound-event:event-g', scope: 'global' },
        idempotencyKeyTTL: '24h',
      }
    );
    expect(mocks.autogradeTrigger).toHaveBeenCalledExactlyOnceWith(
      { eventId: 'event-a' },
      {
        idempotencyKey: { key: 'inbound-event:event-a', scope: 'global' },
        idempotencyKeyTTL: '24h',
      }
    );
    expect(mocks.markDispatched.mock.calls).toEqual([['event-g'], ['event-a']]);
  });

  it('keys each run globally by the row, never by this run: the web app may have started it already', async () => {
    mocks.findUndispatched.mockResolvedValue([{ id: 'event-g', source: 'gitlab' }]);

    await dispatch();

    expect(mocks.createKey).toHaveBeenCalledExactlyOnceWith(inboundEventRunKey('event-g'), {
      scope: 'global',
    });
  });

  it('marks a row only after its run is started', async () => {
    mocks.findUndispatched.mockResolvedValue([{ id: 'event-g', source: 'gitlab' }]);

    await dispatch();

    expect(mocks.gitlabTrigger.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.markDispatched.mock.invocationCallOrder[0]
    );
  });

  it('leaves a row whose run could not be started, starts the others, and fails the run', async () => {
    mocks.findUndispatched.mockResolvedValue([
      { id: 'event-1', source: 'gitlab' },
      { id: 'event-2', source: 'gitlab' },
      { id: 'event-3', source: 'autograde' },
    ]);
    mocks.gitlabTrigger.mockImplementation(async ({ eventId }: { eventId: string }) => {
      if (eventId === 'event-1') throw new Error('Trigger.dev is down');
      return { id: 'run' };
    });

    await expect(dispatch()).rejects.toThrow('1 stored deliveries could not be started');

    // The failed row is not marked: the next run finds it again.
    expect(mocks.markDispatched.mock.calls).toEqual([['event-2'], ['event-3']]);
    expect(mocks.autogradeTrigger).toHaveBeenCalledTimes(1);
    expect(mocks.error).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ eventId: 'event-1' })
    );
    // Old rows are still dropped on a run that fails.
    expect(mocks.prune).toHaveBeenCalledTimes(1);
  });

  it('counts every row that could not be started', async () => {
    mocks.findUndispatched.mockResolvedValue([
      { id: 'event-1', source: 'gitlab' },
      { id: 'event-2', source: 'autograde' },
    ]);
    mocks.gitlabTrigger.mockRejectedValue(new Error('down'));
    mocks.autogradeTrigger.mockRejectedValue(new Error('down'));

    await expect(dispatch()).rejects.toThrow('2 stored deliveries could not be started');
    expect(mocks.markDispatched).not.toHaveBeenCalled();
  });

  it('fails, with the row left unmarked for the next run, when a started run cannot be recorded', async () => {
    mocks.findUndispatched.mockResolvedValue([{ id: 'event-1', source: 'gitlab' }]);
    mocks.markDispatched.mockRejectedValue(new Error('database down'));

    await expect(dispatch()).rejects.toThrow('1 stored deliveries could not be started');
    // The next start carries the same key, so the run is not started twice.
    expect(mocks.gitlabTrigger).toHaveBeenCalledTimes(1);
  });

  it('starts nothing for a row of a source it does not know, clears it, and does not fail', async () => {
    mocks.findUndispatched.mockResolvedValue([
      { id: 'event-x', source: 'stripe' },
      { id: 'event-g', source: 'gitlab' },
    ]);

    await expect(dispatch()).resolves.toEqual({ started: 1, pruned: 0 });

    expect(mocks.gitlabTrigger).toHaveBeenCalledExactlyOnceWith(
      { eventId: 'event-g' },
      expect.anything()
    );
    expect(mocks.autogradeTrigger).not.toHaveBeenCalled();
    // Marked, so it is not read again on every run and cannot fill the batch.
    expect(mocks.markDispatched.mock.calls).toEqual([['event-x'], ['event-g']]);
    expect(mocks.error).toHaveBeenCalledExactlyOnceWith(expect.any(String), {
      eventId: 'event-x',
      source: 'stripe',
    });
  });
});
