import { describe, it, expect, vi } from 'vitest';

/**
 * `collab-external`: one POST to collab per outside-pushed doc, retried on
 * anything another attempt can change, final on everything else.
 */

vi.mock('@trigger.dev/sdk', () => {
  class AbortTaskRunError extends Error {
    constructor(message: string) {
      super(message);
      this.name = 'AbortTaskRunError';
    }
  }
  return {
    AbortTaskRunError,
    logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn() },
    task: (definition: unknown) => definition,
  };
});

const recordSystem = vi.hoisted(() => vi.fn(async () => ({ written: true })));
vi.mock('@classmoji/services/audit', () => ({ recordSystem }));

const {
  collabExternal,
  CollabExternalRefused,
  COLLAB_EXTERNAL_TASK,
  isRetryableStatus,
  outsideEditAuditRow,
  postCollabExternal,
} = await import('../collabExternal.ts');

const payload = {
  classroomId: 'c1',
  kind: 'page' as const,
  docId: 'page-1',
  sha: 'c'.repeat(40),
  before: 'a'.repeat(40),
};
const env = { NODE_ENV: 'test', COLLAB_URL: 'http://collab.test/', COLLAB_INTERNAL_SECRET: 's3' };
const respond = (status: number, body: unknown) =>
  vi.fn(async () => new Response(JSON.stringify(body), { status }));

describe('postCollabExternal', () => {
  it('POSTs { sha, before } to /internal/:kind/:id/external with the secret', async () => {
    const fetch = respond(200, { action: 'merged', version: 4 });

    const result = await postCollabExternal(payload, { fetch, env });

    expect(result).toEqual({ status: 200, body: { action: 'merged', version: 4 } });
    const [url, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('http://collab.test/internal/page/page-1/external');
    expect(init.method).toBe('POST');
    expect(JSON.parse(String(init.body))).toEqual({ sha: payload.sha, before: payload.before });
    expect((init.headers as Record<string, string>)['x-collab-secret']).toBe('s3');
  });

  it.each([500, 502, 503, 429, 409])('HTTP %i is retryable (plain Error)', async status => {
    const err = await postCollabExternal(payload, {
      fetch: respond(status, { error: 'busy' }),
      env,
    }).catch(e => e);
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(CollabExternalRefused);
  });

  it.each([400, 401, 403, 404, 422])('HTTP %i is final', async status => {
    await expect(
      postCollabExternal(payload, { fetch: respond(status, { error: 'nope' }), env })
    ).rejects.toBeInstanceOf(CollabExternalRefused);
  });

  it.each(['content-missing', 'no-merge-base'])('a 409 %s is final', async code => {
    const err = await postCollabExternal(payload, {
      fetch: respond(409, { error: code }),
      env,
    }).catch(e => e);
    expect(err).toBeInstanceOf(CollabExternalRefused);
    expect(err).toMatchObject({ status: 409, code });
  });

  it('a 409 content-missing is final (slide-locked is not)', async () => {
    await expect(
      postCollabExternal(payload, { fetch: respond(409, { error: 'content-missing' }), env })
    ).rejects.toBeInstanceOf(CollabExternalRefused);
    expect(isRetryableStatus(409, { error: 'slide-locked' })).toBe(true);
  });

  it('a network error propagates as retryable', async () => {
    const fetch = vi.fn(async () => {
      throw new TypeError('fetch failed');
    });
    await expect(postCollabExternal(payload, { fetch, env })).rejects.toBeInstanceOf(TypeError);
  });

  it('no collab configured (production without env) is final', async () => {
    await expect(
      postCollabExternal(payload, { fetch: respond(200, {}), env: { NODE_ENV: 'production' } })
    ).rejects.toBeInstanceOf(CollabExternalRefused);
  });
});

describe('the task', () => {
  const definition = collabExternal as unknown as {
    id: string;
    queue: { name: string; concurrencyLimit: number };
    retry: { maxAttempts: number };
    run: (p: typeof payload) => Promise<unknown>;
  };

  it('is id collab-external on a concurrency-1 queue with retries', () => {
    expect(definition.id).toBe(COLLAB_EXTERNAL_TASK);
    expect(COLLAB_EXTERNAL_TASK).toBe('collab-external');
    expect(definition.queue).toEqual({ name: 'collab-external', concurrencyLimit: 1 });
    expect(definition.retry.maxAttempts).toBeGreaterThan(1);
  });

  it('a 409 no-merge-base aborts (no retries) and logs an error with the doc ids', async () => {
    const { logger } = await import('@trigger.dev/sdk');
    vi.mocked(logger.error).mockClear();
    vi.stubEnv('COLLAB_URL', 'http://collab.test');
    vi.stubEnv('COLLAB_INTERNAL_SECRET', 's3');
    try {
      vi.stubGlobal('fetch', respond(409, { error: 'no-merge-base' }));
      await expect(definition.run(payload)).rejects.toMatchObject({ name: 'AbortTaskRunError' });
      expect(logger.error).toHaveBeenCalledWith(
        expect.stringContaining('no merge base'),
        expect.objectContaining({
          classroomId: 'c1',
          kind: 'page',
          docId: 'page-1',
          sha: payload.sha,
          status: 409,
          code: 'no-merge-base',
        })
      );
    } finally {
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
    }
  });

  it('turns a final answer into AbortTaskRunError and lets a retryable one throw', async () => {
    vi.stubEnv('COLLAB_URL', 'http://collab.test');
    vi.stubEnv('COLLAB_INTERNAL_SECRET', 's3');
    try {
      vi.stubGlobal('fetch', respond(404, { error: 'not-found' }));
      await expect(definition.run(payload)).rejects.toMatchObject({ name: 'AbortTaskRunError' });

      vi.stubGlobal('fetch', respond(503, { error: 'down' }));
      const err = (await definition.run(payload).catch(e => e)) as Error;
      expect(err.name).not.toBe('AbortTaskRunError');

      vi.stubGlobal('fetch', respond(200, { action: 'reseeded', epoch: 3 }));
      await expect(definition.run(payload)).resolves.toEqual({ action: 'reseeded', epoch: 3 });
    } finally {
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
    }
  });
});

describe('the system row of an outside edit', () => {
  const definition = collabExternal as unknown as {
    run: (p: typeof payload) => Promise<unknown>;
  };

  it('a merged edit is one row on the doc, in the classroom of the push', () => {
    expect(
      outsideEditAuditRow(payload, {
        action: 'merged',
        version: 12,
        conflicts: 1,
        conflictIds: ['block-1', 7],
      })
    ).toEqual({
      classroomId: 'c1',
      action: 'UPDATE',
      resourceType: 'PAGES',
      resourceId: 'page-1',
      source: 'collab-external',
      data: {
        event: 'outside_edit_merged',
        kind: 'page',
        commit: payload.sha,
        before: payload.before,
        version: 12,
        conflicts: 1,
        conflict_ids: ['block-1'],
        conflict_ids_count: 1,
      },
    });
    expect(outsideEditAuditRow({ ...payload, kind: 'deck' }, { action: 'merged' })).toMatchObject({
      resourceType: 'SLIDES',
    });
  });

  it('an open doc reset to the pushed file is recorded with its reason', () => {
    expect(
      outsideEditAuditRow(payload, {
        action: 'reseeded',
        epoch: 2,
        closed: 1,
        reason: 'legacy-html',
      })
    ).toMatchObject({ data: { event: 'outside_edit_reseeded', reason: 'legacy-html' } });
  });

  it('an answer that changed no live doc records nothing', () => {
    expect(outsideEditAuditRow(payload, { action: 'none', reason: 'already-merged' })).toBeNull();
    expect(outsideEditAuditRow(payload, { action: 'none', reason: 'own-push' })).toBeNull();
    expect(outsideEditAuditRow(payload, { action: 'reseeded', epoch: 3 })).toBeNull();
    expect(outsideEditAuditRow(payload, null)).toBeNull();
  });

  it('the run writes the row once collab merged, and returns collab’s answer either way', async () => {
    vi.stubEnv('COLLAB_URL', 'http://collab.test');
    vi.stubEnv('COLLAB_INTERNAL_SECRET', 's3');
    try {
      recordSystem.mockClear();
      vi.stubGlobal('fetch', respond(200, { action: 'merged', version: 4, conflicts: 0 }));
      await expect(definition.run(payload)).resolves.toEqual({
        action: 'merged',
        version: 4,
        conflicts: 0,
      });
      expect(recordSystem).toHaveBeenCalledTimes(1);

      // The same push notified again: collab answers `none`, nothing recorded.
      vi.stubGlobal('fetch', respond(200, { action: 'none', reason: 'already-merged' }));
      await definition.run(payload);
      expect(recordSystem).toHaveBeenCalledTimes(1);

      // A refused merge records nothing either.
      vi.stubGlobal('fetch', respond(409, { error: 'no-merge-base' }));
      await expect(definition.run(payload)).rejects.toMatchObject({ name: 'AbortTaskRunError' });
      expect(recordSystem).toHaveBeenCalledTimes(1);

      // A failed audit write leaves the run's answer as it was.
      recordSystem.mockResolvedValueOnce({ written: false });
      vi.stubGlobal('fetch', respond(200, { action: 'merged', version: 5 }));
      await expect(definition.run(payload)).resolves.toEqual({ action: 'merged', version: 5 });
    } finally {
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
    }
  });
});
