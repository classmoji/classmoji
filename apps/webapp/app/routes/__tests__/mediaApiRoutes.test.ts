/**
 * The media routes.
 *
 * They are thin, so what is worth pinning is the seam rather than the logic:
 *
 *   - the ERROR SHAPE. The upload client switches on `body.error` and reads
 *     `usedBytes`/`quotaBytes` off a quota refusal. A route that answered 500
 *     where the service said 409 would make the client give up on an upload it
 *     could have reported honestly;
 *   - the GATE. All but the create are addressed by media id alone, so the
 *     classroom is read off the row — and a session is required before that
 *     read, so an anonymous caller cannot use the 404 to ask which ids exist;
 *   - that the service, not the route, decides anything about media. The route
 *     passes `classroom` and the body through and maps whatever comes back;
 *   - who a change is recorded for. A completed upload, an abort and a delete
 *     hand the service the caller as the actor of its MEDIA row (the service
 *     writes it, once per change, an abort's only for a staged agent upload,
 *     and its own tests pin the row), under the surface of
 *     the app that mounts the route: the same handler is `web:`, `pages:` or
 *     `slides:` by the copy each app's route file re-exports.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  assertClassroomAccess: vi.fn(),
  assertClassroomMutationAllowed: vi.fn(),
  assertClassroomEntryAllowed: vi.fn(),
  requireAuth: vi.fn(),
  findUnique: vi.fn(),
  createUpload: vi.fn(),
  signParts: vi.fn(),
  completeUpload: vi.fn(),
  deleteMedia: vi.fn(),
  abortUpload: vi.fn(),
  listReadyMedia: vi.fn(),
  requestImpersonator: vi.fn(),
  auditRecord: vi.fn(),
}));

class FakeMediaError extends Error {
  constructor(
    public code: string,
    public usedBytes?: number,
    public quotaBytes?: number
  ) {
    super(code);
    this.name = 'MediaError';
  }
}

vi.mock('@classmoji/auth/server', () => ({
  assertClassroomAccess: (...a: unknown[]) => mocks.assertClassroomAccess(...a),
  assertClassroomMutationAllowed: (...a: unknown[]) => mocks.assertClassroomMutationAllowed(...a),
  assertClassroomEntryAllowed: (...a: unknown[]) => mocks.assertClassroomEntryAllowed(...a),
  requireAuth: (...a: unknown[]) => mocks.requireAuth(...a),
}));

// The refusal recorder's writer (packages/auth/src/refusalAudit.ts).
vi.mock('@classmoji/services/audit', async importOriginal => ({
  ...(await importOriginal<typeof import('@classmoji/services/audit')>()),
  record: (...a: unknown[]) => mocks.auditRecord(...a),
}));

vi.mock('@classmoji/auth/request-impersonator', () => ({
  requestImpersonator: (...a: unknown[]) => mocks.requestImpersonator(...a),
}));

vi.mock('@classmoji/database', () => ({
  default: () => ({ mediaObject: { findUnique: (...a: unknown[]) => mocks.findUnique(...a) } }),
}));

vi.mock('@classmoji/services', () => ({
  ClassmojiService: {
    media: {
      isMediaError: (error: unknown) => (error as Error | null)?.name === 'MediaError',
      createUpload: (...a: unknown[]) => mocks.createUpload(...a),
      signParts: (...a: unknown[]) => mocks.signParts(...a),
      completeUpload: (...a: unknown[]) => mocks.completeUpload(...a),
      deleteMedia: (...a: unknown[]) => mocks.deleteMedia(...a),
      abortUpload: (...a: unknown[]) => mocks.abortUpload(...a),
      listReadyMedia: (...a: unknown[]) => mocks.listReadyMedia(...a),
    },
  },
}));

const { action: createAction } = await import('../api.media.uploads/route');
const { action: partsAction } = await import('../api.media.uploads_.$mediaId.parts/route');
const { action: completeAction } = await import('../api.media.uploads_.$mediaId.complete/route');
const { action: deleteAction } = await import('../api.media.$mediaId/route');
const { action: abortAction } = await import('../api.media.uploads_.$mediaId.abort/route');
const { loader: listLoader } = await import('../api.media.list/route');
const {
  pagesMediaAbortAction,
  pagesMediaCompleteAction,
  pagesMediaDeleteAction,
  pagesMediaPartsAction,
  pagesMediaUploadsAction,
  slidesMediaAbortAction,
  slidesMediaCompleteAction,
  slidesMediaDeleteAction,
  slidesMediaPartsAction,
  slidesMediaUploadsAction,
} = await import('@classmoji/auth/media-http');

const CLASSROOM_ID = '11111111-2222-4333-8444-555555555555';
const MEDIA_ID = '77777777-8888-4999-8aaa-bbbbbbbbbbbb';

function post(url: string, body: unknown, method = 'POST'): Request {
  return new Request(`https://app.test${url}`, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: method === 'DELETE' ? undefined : JSON.stringify(body),
  });
}

/** React Router hands the action `{ params, request, context }`; only two matter. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const args = (request: Request, params: Record<string, string> = {}): any => ({
  request,
  params,
  context: {},
});

beforeEach(() => {
  for (const fn of Object.values(mocks)) fn.mockReset();
  mocks.requireAuth.mockResolvedValue({ userId: 'user-1' });
  mocks.assertClassroomAccess.mockResolvedValue({
    userId: 'user-1',
    classroom: { id: CLASSROOM_ID, status: 'ACTIVE' },
    membership: { role: 'TEACHER' },
  });
  mocks.findUnique.mockResolvedValue({ classroom_id: CLASSROOM_ID });
  mocks.requestImpersonator.mockResolvedValue(null);
});

/** The actor the service is handed for the caller of `beforeEach`. */
const actorFor = (tool: string, impersonatedBy: string | null = null) => ({
  userId: 'user-1',
  role: 'TEACHER',
  tool,
  impersonatedBy,
});

describe('POST /api/media/uploads', () => {
  it('gates on the teaching team and passes the classroom to the service', async () => {
    mocks.createUpload.mockResolvedValue({
      mediaId: MEDIA_ID,
      uploadId: 'up-1',
      contentType: 'video/mp4',
      partSize: 1024,
      partCount: 2,
    });

    const response = await createAction(
      args(
        post('/api/media/uploads', {
          classroomId: CLASSROOM_ID,
          filename: 'a.mp4',
          sizeBytes: 2048,
        })
      )
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({ contentType: 'video/mp4' });

    expect(mocks.assertClassroomAccess).toHaveBeenCalledWith(
      expect.objectContaining({
        classroomId: CLASSROOM_ID,
        allowedRoles: ['OWNER', 'TEACHER', 'ASSISTANT'],
        resourceType: 'MEDIA',
      })
    );
    expect(mocks.createUpload).toHaveBeenCalledWith(
      expect.objectContaining({
        classroom: { id: CLASSROOM_ID },
        filename: 'a.mp4',
        sizeBytes: 2048,
      })
    );
  });

  it('answers a quota refusal with 409 and the numbers the client shows', async () => {
    mocks.createUpload.mockRejectedValue(new FakeMediaError('QUOTA_EXCEEDED', 900, 1000));

    const response = await createAction(
      args(
        post('/api/media/uploads', { classroomId: CLASSROOM_ID, filename: 'a.mp4', sizeBytes: 200 })
      )
    );

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toMatchObject({
      error: 'QUOTA_EXCEEDED',
      usedBytes: 900,
      quotaBytes: 1000,
    });
  });

  it('maps each media refusal to its own status', async () => {
    const cases: [string, number][] = [
      ['NOT_CONFIGURED', 503],
      ['PRO_REQUIRED', 403],
      ['DELIVERY_REQUIRED', 409],
      ['FILE_TOO_LARGE', 413],
      ['KIND_NOT_ALLOWED', 422],
      ['NOT_FOUND', 404],
      ['BAD_STATE', 409],
      ['SIZE_MISMATCH', 409],
      ['VERIFY_FAILED', 409],
      ['UPLOAD_EXPIRED', 410],
    ];

    for (const [code, status] of cases) {
      mocks.createUpload.mockRejectedValue(new FakeMediaError(code));
      const response = await createAction(
        args(
          post('/api/media/uploads', { classroomId: CLASSROOM_ID, filename: 'a.mp4', sizeBytes: 1 })
        )
      );
      expect(response.status, code).toBe(status);
      await expect(response.json()).resolves.toMatchObject({ error: code });
    }
  });

  it('passes explicit through, and answers USE_REPO with 409', async () => {
    mocks.createUpload.mockRejectedValue(new FakeMediaError('USE_REPO'));
    const response = await createAction(
      args(
        post('/api/media/uploads', {
          classroomId: CLASSROOM_ID,
          filename: 'notes.pdf',
          sizeBytes: 1,
          options: { explicit: true },
        })
      )
    );
    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toMatchObject({ error: 'USE_REPO' });
    expect(mocks.createUpload).toHaveBeenCalledWith(
      expect.objectContaining({ options: { explicit: true } })
    );
  });

  it('lets an auth refusal through as itself, audit row and all', async () => {
    mocks.assertClassroomAccess.mockRejectedValue(new Response('Forbidden', { status: 403 }));
    const response = await createAction(
      args(
        post('/api/media/uploads', { classroomId: CLASSROOM_ID, filename: 'a.mp4', sizeBytes: 1 })
      )
    );
    expect(response.status).toBe(403);
    expect(mocks.createUpload).not.toHaveBeenCalled();
  });

  it('refuses a body with no classroom or filename before authorizing anything', async () => {
    const response = await createAction(args(post('/api/media/uploads', { sizeBytes: 1 })));
    expect(response.status).toBe(400);
    expect(mocks.assertClassroomAccess).not.toHaveBeenCalled();
  });

  it('calls a missing or unusable size a bad request, not a file too large', async () => {
    // 413 is what the client shows as "your file is over the limit", which is
    // not what a body with no size in it means. Zero and negatives are the same
    // kind of nonsense: there is no file that is -1 bytes.
    for (const sizeBytes of [undefined, 'big', Number.NaN, Number.POSITIVE_INFINITY, 0, -1]) {
      const response = await createAction(
        args(
          post('/api/media/uploads', { classroomId: CLASSROOM_ID, filename: 'a.mp4', sizeBytes })
        )
      );
      expect(response.status, String(sizeBytes)).toBe(400);
      await expect(response.json()).resolves.toMatchObject({ error: 'BAD_REQUEST' });
    }
    expect(mocks.createUpload).not.toHaveBeenCalled();
  });

  it('refuses a body that is too large to be one of ours', async () => {
    const request = new Request('https://app.test/api/media/uploads', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'content-length': String(1024 * 1024) },
      body: JSON.stringify({ classroomId: CLASSROOM_ID, filename: 'a.mp4', sizeBytes: 1 }),
    });
    const response = await createAction(args(request));
    expect(response.status).toBe(413);
  });

  it('refuses a GET', async () => {
    const response = await createAction(
      args(new Request('https://app.test/api/media/uploads', { method: 'GET' }))
    );
    expect(response.status).toBe(405);
  });
});

describe('POST /api/media/uploads/:mediaId/parts', () => {
  it('requires a session before it will say whether an id exists', async () => {
    mocks.requireAuth.mockRejectedValue(new Response('Unauthorized', { status: 401 }));

    const response = await partsAction(
      args(post(`/api/media/uploads/${MEDIA_ID}/parts`, { partNumbers: [1] }), {
        mediaId: MEDIA_ID,
      })
    );

    expect(response.status).toBe(401);
    // The row was never read, so a real id and an invented one are the same 401.
    expect(mocks.findUnique).not.toHaveBeenCalled();
  });

  it('reads the classroom off the row and gates on that', async () => {
    mocks.signParts.mockResolvedValue({ urls: [{ partNumber: 1, url: 'u', expiresAt: 'x' }] });

    const response = await partsAction(
      args(post(`/api/media/uploads/${MEDIA_ID}/parts`, { partNumbers: [1, 2] }), {
        mediaId: MEDIA_ID,
      })
    );

    expect(response.status).toBe(200);
    expect(mocks.findUnique).toHaveBeenCalledWith({
      where: { id: MEDIA_ID },
      select: { classroom_id: true },
    });
    expect(mocks.assertClassroomAccess).toHaveBeenCalledWith(
      expect.objectContaining({ classroomId: CLASSROOM_ID })
    );
    expect(mocks.signParts).toHaveBeenCalledWith({
      classroom: { id: CLASSROOM_ID },
      mediaId: MEDIA_ID,
      partNumbers: [1, 2],
    });
  });

  it('is a 404 for an id that is not a media id at all', async () => {
    const response = await partsAction(
      args(post('/api/media/uploads/nope/parts', { partNumbers: [1] }), { mediaId: 'nope' })
    );
    expect(response.status).toBe(404);
    expect(mocks.requireAuth).not.toHaveBeenCalled();
  });

  it('refuses an empty batch', async () => {
    const response = await partsAction(
      args(post(`/api/media/uploads/${MEDIA_ID}/parts`, { partNumbers: [] }), { mediaId: MEDIA_ID })
    );
    expect(response.status).toBe(400);
  });
});

describe('POST /api/media/uploads/:mediaId/complete', () => {
  it('passes the parts through with their etags untouched', async () => {
    mocks.completeUpload.mockResolvedValue({
      mediaId: MEDIA_ID,
      ref: `media://${MEDIA_ID}`,
      sizeBytes: 10,
    });

    const response = await completeAction(
      args(
        post(`/api/media/uploads/${MEDIA_ID}/complete`, {
          parts: [
            { partNumber: 1, etag: '"abc"' },
            { partNumber: 2, etag: '"def"' },
          ],
        }),
        { mediaId: MEDIA_ID }
      )
    );

    expect(response.status).toBe(200);
    expect(mocks.completeUpload).toHaveBeenCalledWith({
      classroom: { id: CLASSROOM_ID },
      mediaId: MEDIA_ID,
      // Quotes intact: the browser read them off the ETag header, and S3 wants
      // them back the same way.
      parts: [
        { partNumber: 1, etag: '"abc"' },
        { partNumber: 2, etag: '"def"' },
      ],
      actor: actorFor('web:media.upload'),
    });
  });

  it("answers the service's result without its audit outcome", async () => {
    mocks.completeUpload.mockResolvedValue({
      mediaId: MEDIA_ID,
      ref: `media://${MEDIA_ID}`,
      sizeBytes: 10,
      audit: { written: 1, missed: 0 },
    });
    const response = await completeAction(
      args(
        post(`/api/media/uploads/${MEDIA_ID}/complete`, {
          parts: [{ partNumber: 1, etag: '"a"' }],
        }),
        { mediaId: MEDIA_ID }
      )
    );
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      mediaId: MEDIA_ID,
      ref: `media://${MEDIA_ID}`,
      sizeBytes: 10,
    });
  });

  it('names the platform admin viewing as the caller', async () => {
    mocks.requestImpersonator.mockResolvedValue('admin-1');
    mocks.completeUpload.mockResolvedValue({ mediaId: MEDIA_ID, ref: 'r', sizeBytes: 1 });
    await completeAction(
      args(
        post(`/api/media/uploads/${MEDIA_ID}/complete`, {
          parts: [{ partNumber: 1, etag: '"a"' }],
        }),
        { mediaId: MEDIA_ID }
      )
    );
    expect(mocks.completeUpload).toHaveBeenCalledWith(
      expect.objectContaining({ actor: actorFor('web:media.upload', 'admin-1') })
    );
  });

  it('drops malformed part entries and refuses when nothing is left', async () => {
    const response = await completeAction(
      args(
        post(`/api/media/uploads/${MEDIA_ID}/complete`, { parts: [{ partNumber: 'x' }, null] }),
        {
          mediaId: MEDIA_ID,
        }
      )
    );
    expect(response.status).toBe(400);
    expect(mocks.completeUpload).not.toHaveBeenCalled();
  });

  it('reports a size mismatch as 409 SIZE_MISMATCH', async () => {
    mocks.completeUpload.mockRejectedValue(new FakeMediaError('SIZE_MISMATCH'));
    const response = await completeAction(
      args(
        post(`/api/media/uploads/${MEDIA_ID}/complete`, {
          parts: [{ partNumber: 1, etag: '"a"' }],
        }),
        {
          mediaId: MEDIA_ID,
        }
      )
    );
    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toMatchObject({ error: 'SIZE_MISMATCH' });
  });
});

describe('DELETE /api/media/:mediaId', () => {
  it('is 204 with no body on success', async () => {
    mocks.deleteMedia.mockResolvedValue({ mediaId: MEDIA_ID });

    const response = await deleteAction(
      args(post(`/api/media/${MEDIA_ID}`, null, 'DELETE'), { mediaId: MEDIA_ID })
    );

    expect(response.status).toBe(204);
    expect(mocks.deleteMedia).toHaveBeenCalledWith({
      classroom: { id: CLASSROOM_ID },
      mediaId: MEDIA_ID,
      userId: 'user-1',
      actor: actorFor('web:media.delete'),
    });
  });

  it('is a 404 rather than a throw when the object is already gone', async () => {
    // The upload client fires this best-effort after any failure, so a repeat
    // has to be an ordinary answer.
    mocks.deleteMedia.mockRejectedValue(new FakeMediaError('NOT_FOUND'));
    const response = await deleteAction(
      args(post(`/api/media/${MEDIA_ID}`, null, 'DELETE'), { mediaId: MEDIA_ID })
    );
    expect(response.status).toBe(404);

    mocks.findUnique.mockResolvedValue(null);
    const gone = await deleteAction(
      args(post(`/api/media/${MEDIA_ID}`, null, 'DELETE'), { mediaId: MEDIA_ID })
    );
    expect(gone.status).toBe(404);
  });

  it('refuses a POST to the delete route', async () => {
    const response = await deleteAction(
      args(post(`/api/media/${MEDIA_ID}`, {}), { mediaId: MEDIA_ID })
    );
    expect(response.status).toBe(405);
  });
});

describe('the pages and slides copies of the complete, abort and delete handlers', () => {
  const complete = (handler: typeof completeAction) =>
    handler(
      args(
        post(`/api/media/uploads/${MEDIA_ID}/complete`, {
          parts: [{ partNumber: 1, etag: '"a"' }],
        }),
        { mediaId: MEDIA_ID }
      )
    );
  const remove = (handler: typeof deleteAction) =>
    handler(args(post(`/api/media/${MEDIA_ID}`, null, 'DELETE'), { mediaId: MEDIA_ID }));

  it('record the change under their own surface, gated and answered the same way', async () => {
    mocks.completeUpload.mockResolvedValue({ mediaId: MEDIA_ID, ref: 'r', sizeBytes: 1 });
    mocks.deleteMedia.mockResolvedValue({ mediaId: MEDIA_ID });

    mocks.abortUpload.mockResolvedValue({ mediaId: MEDIA_ID, aborted: true });

    for (const [surface, completeHandler, abortHandler, deleteHandler] of [
      ['pages', pagesMediaCompleteAction, pagesMediaAbortAction, pagesMediaDeleteAction],
      ['slides', slidesMediaCompleteAction, slidesMediaAbortAction, slidesMediaDeleteAction],
    ] as const) {
      mocks.completeUpload.mockClear();
      mocks.abortUpload.mockClear();
      mocks.deleteMedia.mockClear();
      expect((await complete(completeHandler)).status).toBe(200);
      expect(
        (
          await abortHandler(
            args(post(`/api/media/uploads/${MEDIA_ID}/abort`, null, 'POST'), {
              mediaId: MEDIA_ID,
            })
          )
        ).status
      ).toBe(204);
      expect((await remove(deleteHandler)).status).toBe(204);
      expect(mocks.abortUpload).toHaveBeenCalledWith(
        expect.objectContaining({ actor: actorFor(`${surface}:media.abort`) })
      );
      expect(mocks.completeUpload).toHaveBeenCalledWith(
        expect.objectContaining({ actor: actorFor(`${surface}:media.upload`) })
      );
      expect(mocks.deleteMedia).toHaveBeenCalledWith(
        expect.objectContaining({ actor: actorFor(`${surface}:media.delete`) })
      );
    }
    expect(mocks.assertClassroomAccess).toHaveBeenCalledWith(
      expect.objectContaining({ classroomId: CLASSROOM_ID, resourceType: 'MEDIA' })
    );
  });
});

describe('POST /api/media/uploads/:mediaId/abort', () => {
  it('is 204 and hands the classroom off the row to the service', async () => {
    mocks.abortUpload.mockResolvedValue({ mediaId: MEDIA_ID, aborted: true });

    const response = await abortAction(
      args(post(`/api/media/uploads/${MEDIA_ID}/abort`, null, 'POST'), { mediaId: MEDIA_ID })
    );

    expect(response.status).toBe(204);
    expect(mocks.assertClassroomAccess).toHaveBeenCalledWith(
      expect.objectContaining({ classroomId: CLASSROOM_ID, attemptedAction: 'abort_upload' })
    );
    // The service records the cancel of a staged agent upload for this
    // actor, and nothing for a browser upload; the route writes no row.
    expect(mocks.abortUpload).toHaveBeenCalledWith({
      classroom: { id: CLASSROOM_ID },
      mediaId: MEDIA_ID,
      userId: 'user-1',
      actor: actorFor('web:media.abort'),
    });
    expect(mocks.deleteMedia).not.toHaveBeenCalled();
  });

  it('is still 204 when there was nothing open to cancel', async () => {
    // A finished file is left alone and the cleanup call is not an error.
    mocks.abortUpload.mockResolvedValue({ mediaId: MEDIA_ID, aborted: false });
    const response = await abortAction(
      args(post(`/api/media/uploads/${MEDIA_ID}/abort`, null, 'POST'), { mediaId: MEDIA_ID })
    );
    expect(response.status).toBe(204);
  });

  it('requires a session before it will say whether an id exists', async () => {
    mocks.requireAuth.mockRejectedValue(new Response('Unauthorized', { status: 401 }));
    const response = await abortAction(
      args(post(`/api/media/uploads/${MEDIA_ID}/abort`, null, 'POST'), { mediaId: MEDIA_ID })
    );
    expect(response.status).toBe(401);
    expect(mocks.findUnique).not.toHaveBeenCalled();
  });

  it('refuses a DELETE', async () => {
    const response = await abortAction(
      args(post(`/api/media/uploads/${MEDIA_ID}/abort`, null, 'DELETE'), { mediaId: MEDIA_ID })
    );
    expect(response.status).toBe(405);
  });
});

/**
 * The id-addressed routes must have no reply that means "this exists,
 * elsewhere". A 403 was exactly that reply: it told a signed-in stranger that
 * the uuid they had named was a real object in somebody else's classroom,
 * which is the one fact the id alone was not supposed to be able to buy.
 */
describe('an id in a classroom the caller cannot edit', () => {
  const FOREIGN_CLASSROOM = '99999999-8888-4777-8666-555555555555';

  /** The gate's own refusal: text/plain 403, after the audit row is written. */
  const denied = () => new Response('Access denied', { status: 403 });

  beforeEach(() => {
    mocks.findUnique.mockResolvedValue({ classroom_id: FOREIGN_CLASSROOM });
    mocks.assertClassroomAccess.mockRejectedValue(denied());
  });

  it.each([
    [
      'parts',
      () =>
        partsAction(
          args(post(`/api/media/uploads/${MEDIA_ID}/parts`, { partNumbers: [1] }), {
            mediaId: MEDIA_ID,
          })
        ),
    ],
    [
      'complete',
      () =>
        completeAction(
          args(
            post(`/api/media/uploads/${MEDIA_ID}/complete`, {
              parts: [{ partNumber: 1, etag: '"a"' }],
            }),
            {
              mediaId: MEDIA_ID,
            }
          )
        ),
    ],
    [
      'delete',
      () =>
        deleteAction(args(post(`/api/media/${MEDIA_ID}`, null, 'DELETE'), { mediaId: MEDIA_ID })),
    ],
    [
      'abort',
      () =>
        abortAction(
          args(post(`/api/media/uploads/${MEDIA_ID}/abort`, null, 'POST'), { mediaId: MEDIA_ID })
        ),
    ],
  ])('answers %s with the same 404 an unknown id gets', async (_name, call) => {
    const response = await call();

    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toMatchObject({ error: 'NOT_FOUND' });
    // The service was never reached, so nothing was aborted or deleted either.
    expect(mocks.signParts).not.toHaveBeenCalled();
    expect(mocks.completeUpload).not.toHaveBeenCalled();
    expect(mocks.deleteMedia).not.toHaveBeenCalled();
    expect(mocks.abortUpload).not.toHaveBeenCalled();
  });

  it('is byte-identical to the answer for an id that was never issued', async () => {
    const foreign = await deleteAction(
      args(post(`/api/media/${MEDIA_ID}`, null, 'DELETE'), { mediaId: MEDIA_ID })
    );

    mocks.findUnique.mockResolvedValue(null);
    const unknown = await deleteAction(
      args(post(`/api/media/${MEDIA_ID}`, null, 'DELETE'), { mediaId: MEDIA_ID })
    );

    expect(foreign.status).toBe(unknown.status);
    await expect(foreign.text()).resolves.toBe(await unknown.text());
  });

  it('still writes the audit row, so a real attempt is not invisible to us', async () => {
    await deleteAction(args(post(`/api/media/${MEDIA_ID}`, null, 'DELETE'), { mediaId: MEDIA_ID }));

    // `assertClassroomAccess` writes it before it throws; masking the status
    // must not mean skipping the call that records the attempt.
    expect(mocks.assertClassroomAccess).toHaveBeenCalledWith(
      expect.objectContaining({ classroomId: FOREIGN_CLASSROOM, attemptedAction: 'delete_media' })
    );
  });

  it('leaves the locked-classroom refusal alone, since that one reveals nothing', async () => {
    // A member of the classroom, refused for a reason they can act on: telling
    // them "no such media object" would send them hunting a deleted file.
    mocks.assertClassroomAccess.mockResolvedValue({
      userId: 'user-1',
      classroom: { id: FOREIGN_CLASSROOM, status: 'LOCKED' },
      membership: { role: 'TEACHER' },
    });
    mocks.assertClassroomMutationAllowed.mockImplementation(() => {
      throw new Response(JSON.stringify({ error: 'CLASSROOM_LOCKED' }), { status: 403 });
    });

    const response = await deleteAction(
      args(post(`/api/media/${MEDIA_ID}`, null, 'DELETE'), { mediaId: MEDIA_ID })
    );

    expect(response.status).toBe(403);
  });
});

describe('a write refused in a LOCKED classroom', () => {
  const lockedWrites = (handlers: {
    uploads: typeof createAction;
    parts: typeof partsAction;
    complete: typeof completeAction;
    abort: typeof abortAction;
    remove: typeof deleteAction;
  }) => [
    () =>
      handlers.uploads(
        args(
          post('/api/media/uploads', {
            classroomId: CLASSROOM_ID,
            filename: 'a.png',
            sizeBytes: 10,
          })
        )
      ),
    () =>
      handlers.parts(
        args(post(`/api/media/uploads/${MEDIA_ID}/parts`, { partNumbers: [1] }), {
          mediaId: MEDIA_ID,
        })
      ),
    () =>
      handlers.complete(
        args(
          post(`/api/media/uploads/${MEDIA_ID}/complete`, {
            parts: [{ partNumber: 1, etag: '"a"' }],
          }),
          { mediaId: MEDIA_ID }
        )
      ),
    () =>
      handlers.abort(
        args(post(`/api/media/uploads/${MEDIA_ID}/abort`, null, 'POST'), { mediaId: MEDIA_ID })
      ),
    () =>
      handlers.remove(args(post(`/api/media/${MEDIA_ID}`, null, 'DELETE'), { mediaId: MEDIA_ID })),
  ];

  it('records one row per refusal, named for the app that mounts the route', async () => {
    mocks.findUnique.mockResolvedValue({ classroom_id: CLASSROOM_ID });
    mocks.assertClassroomAccess.mockResolvedValue({
      userId: 'user-1',
      classroom: { id: CLASSROOM_ID, status: 'LOCKED' },
      membership: { role: 'TEACHER' },
    });
    mocks.assertClassroomMutationAllowed.mockImplementation(() => {
      throw new Response(JSON.stringify({ error: 'CLASSROOM_LOCKED' }), { status: 403 });
    });
    mocks.auditRecord.mockResolvedValue({ written: true });

    for (const [surface, handlers] of [
      [
        'web',
        {
          uploads: createAction,
          parts: partsAction,
          complete: completeAction,
          abort: abortAction,
          remove: deleteAction,
        },
      ],
      [
        'pages',
        {
          uploads: pagesMediaUploadsAction,
          parts: pagesMediaPartsAction,
          complete: pagesMediaCompleteAction,
          abort: pagesMediaAbortAction,
          remove: pagesMediaDeleteAction,
        },
      ],
      [
        'slides',
        {
          uploads: slidesMediaUploadsAction,
          parts: slidesMediaPartsAction,
          complete: slidesMediaCompleteAction,
          abort: slidesMediaAbortAction,
          remove: slidesMediaDeleteAction,
        },
      ],
    ] as const) {
      mocks.auditRecord.mockClear();
      for (const write of lockedWrites(handlers)) {
        expect((await write()).status).toBe(403);
      }
      expect(mocks.auditRecord.mock.calls.map(c => c[0])).toEqual(
        Array.from({ length: 5 }, () => ({
          user_id: 'user-1',
          classroom_id: CLASSROOM_ID,
          role: 'TEACHER',
          resource_type: 'CLASSROOM',
          resource_id: CLASSROOM_ID,
          action: 'ACCESS_DENIED',
          data: { tool: `${surface}:media`, reason: 'classroom_locked' },
        }))
      );
    }
    expect(mocks.createUpload).not.toHaveBeenCalled();
    expect(mocks.deleteMedia).not.toHaveBeenCalled();
  });

  it('a list in a LOCKED classroom is allowed and records nothing', async () => {
    mocks.assertClassroomAccess.mockResolvedValue({
      userId: 'user-1',
      classroom: { id: CLASSROOM_ID, status: 'LOCKED' },
      membership: { role: 'TEACHER' },
    });
    mocks.listReadyMedia.mockResolvedValue([]);
    const response = await listLoader(
      args(new Request(`https://app.test/api/media/list?classroomId=${CLASSROOM_ID}`))
    );
    expect(response.status).toBe(200);
    expect(mocks.auditRecord).not.toHaveBeenCalled();
  });
});

describe('GET /api/media/list', () => {
  const get = (query: string) =>
    new Request(`https://app.test/api/media/list${query}`, { method: 'GET' });

  it('lists the classroom’s READY media for the teaching team, as JSON', async () => {
    mocks.listReadyMedia.mockResolvedValue([
      {
        id: MEDIA_ID,
        filename: 'intro.mp4',
        kind: 'VIDEO',
        sizeBytes: 2048,
        ref: `media://${MEDIA_ID}`,
        createdAt: new Date('2026-09-26T12:00:00Z'),
      },
    ]);

    const response = await listLoader(args(get(`?classroomId=${CLASSROOM_ID}&kind=VIDEO`)));

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      items: [
        {
          id: MEDIA_ID,
          filename: 'intro.mp4',
          kind: 'VIDEO',
          sizeBytes: 2048,
          ref: `media://${MEDIA_ID}`,
          createdAt: '2026-09-26T12:00:00.000Z',
        },
      ],
    });
    expect(mocks.assertClassroomAccess).toHaveBeenCalledWith(
      expect.objectContaining({
        classroomId: CLASSROOM_ID,
        allowedRoles: ['OWNER', 'TEACHER', 'ASSISTANT'],
        attemptedAction: 'list_media',
      })
    );
    // Scoped to the classroom the gate granted, never to anything else.
    expect(mocks.listReadyMedia).toHaveBeenCalledWith(CLASSROOM_ID, { kind: 'VIDEO' });
  });

  it('lists every kind when none is asked for', async () => {
    mocks.listReadyMedia.mockResolvedValue([]);
    const response = await listLoader(args(get(`?classroomId=${CLASSROOM_ID}`)));
    expect(response.status).toBe(200);
    expect(mocks.listReadyMedia).toHaveBeenCalledWith(CLASSROOM_ID, { kind: undefined });
  });

  it('is a read: a locked classroom’s staff may list, an unpublished one’s entry gate applies', async () => {
    mocks.listReadyMedia.mockResolvedValue([]);
    await listLoader(args(get(`?classroomId=${CLASSROOM_ID}`)));
    expect(mocks.assertClassroomMutationAllowed).not.toHaveBeenCalled();
    expect(mocks.assertClassroomEntryAllowed).toHaveBeenCalled();
  });

  it('refuses a kind that is not one with a 400, before authorizing', async () => {
    const response = await listLoader(args(get(`?classroomId=${CLASSROOM_ID}&kind=video`)));
    expect(response.status).toBe(400);
    expect(mocks.assertClassroomAccess).not.toHaveBeenCalled();
    expect(mocks.listReadyMedia).not.toHaveBeenCalled();
  });

  it('refuses a request with no classroom', async () => {
    const response = await listLoader(args(get('')));
    expect(response.status).toBe(400);
  });

  it('lets an auth refusal through as itself', async () => {
    mocks.assertClassroomAccess.mockRejectedValue(new Response('Forbidden', { status: 403 }));
    const response = await listLoader(args(get(`?classroomId=${CLASSROOM_ID}`)));
    expect(response.status).toBe(403);
    expect(mocks.listReadyMedia).not.toHaveBeenCalled();
  });
});
