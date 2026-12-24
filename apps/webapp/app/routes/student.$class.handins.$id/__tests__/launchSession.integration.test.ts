/**
 * File upload assignments for a learner whose session an LMS launch opened
 * (held to one classroom as STUDENT), through the real gates, routes and
 * service on a real database:
 *
 *   - they open the assignment, reserve an upload, submit, comment and ask for
 *     their own file in the session's classroom;
 *   - another classroom they are a student of answers 403 on every one;
 *   - another student's file and thread stay out of reach;
 *   - a person who teaches the class has no such session at all;
 *   - once the session has ended every one is refused, an upload reserved
 *     before it included: nothing is submitted.
 *
 * SAFETY: fixtures are namespaced with a fresh uuid and torn down in afterAll.
 * Skipped unless DATABASE_URL names a LOCAL, non-shared database.
 */

import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@trigger.dev/sdk', async importOriginal => ({
  ...(await importOriginal<typeof import('@trigger.dev/sdk')>()),
  tasks: { trigger: vi.fn(), batchTrigger: vi.fn() },
}));

const DATABASE_URL = process.env.DATABASE_URL ?? '';
const isLocal = /@(localhost|127\.0\.0\.1)[:/]/.test(DATABASE_URL);
const isSharedDevDb = /\/classmoji(\?|$)/.test(DATABASE_URL);
const RUN = Boolean(DATABASE_URL) && isLocal && !isSharedDevDb;

const ORIGIN = 'http://localhost:3000';

describe.skipIf(!RUN)('hand-ins in a launch session (integration)', () => {
  const suite = randomUUID().slice(0, 8);
  const userIds: string[] = [];
  const envNames = [
    'WEBAPP_URL',
    'BETTER_AUTH_SECRET',
    'MEDIA_R2_ACCOUNT_ID',
    'MEDIA_R2_ACCESS_KEY_ID',
    'MEDIA_R2_SECRET_ACCESS_KEY',
    'MEDIA_R2_BUCKET',
    'MEDIA_R2_ENDPOINT',
  ];
  const savedEnv = Object.fromEntries(envNames.map(name => [name, process.env[name]]));
  let prisma: ReturnType<(typeof import('@classmoji/database'))['default']>;
  let routes: {
    page: typeof import('../route');
    upload: typeof import('../../api.handin-upload.$class.$assignmentId/route');
    file: typeof import('../../api.handin-file.$class.$fileId/route');
    comments: typeof import('../../api.handin-comments.$class.$assignmentId/route');
  };
  let orgId = '';
  let platformId = '';
  let installId = '';

  interface Side {
    id: string;
    slug: string;
    assignment: string;
    linkId: string;
  }
  let X: Side;
  let Y: Side;
  let learner = '';
  let other = '';
  let otherFile = '';
  let otherComment = '';
  let cookie = '';
  let sessionId = '';

  const makeUser = async (label: string) => {
    const { id } = await prisma.user.create({
      data: { name: `${label} ${suite}`, lti_created_at: new Date() },
      select: { id: true },
    });
    userIds.push(id);
    return id;
  };

  const makeSide = async (label: string): Promise<Side> => {
    const slug = `lsh-${label}-${suite}`;
    const classroom = await prisma.classroom.create({
      data: {
        slug,
        git_org_id: orgId,
        name: slug,
        status: 'ACTIVE',
        students_use_git: false,
        content_namespace: slug,
        content_repo: `content-${slug}`,
      },
      select: { id: true },
    });
    const link = await prisma.ltiCourseLink.create({
      data: {
        install_id: installId,
        platform_id: platformId,
        course_key: `course-${slug}`,
        classroom_id: classroom.id,
        approved_at: new Date(),
        learner_accounts: 'lms_only',
      },
      select: { id: true },
    });
    const mod = await prisma.module.create({
      data: { classroom_id: classroom.id, title: 'Week 1', is_published: true },
      select: { id: true },
    });
    const assignment = await prisma.assignment.create({
      data: {
        module_id: mod.id,
        type: 'SUBMISSION',
        title: `Essay ${label}`,
        is_published: true,
      },
      select: { id: true },
    });
    return { id: classroom.id, slug, assignment: assignment.id, linkId: link.id };
  };

  const enrol = (classroomId: string, userId: string, role: 'STUDENT' | 'TEACHER' = 'STUDENT') =>
    prisma.classroomMembership.create({
      data: { classroom_id: classroomId, user_id: userId, role, has_accepted_invite: true },
    });

  /** A launch session of `userId` in `side`, as its cookie. */
  const launch = async (side: Side, userId: string) => {
    const token = randomBytes(24).toString('hex');
    const session = await prisma.session.create({
      data: {
        token,
        user_id: userId,
        // Not due for a refresh: a launch session is never refreshed.
        expires_at: new Date(Date.now() + 7 * 24 * 3_600_000),
        lti_classroom_id: side.id,
        lti_course_link_id: side.linkId,
        lti_user_key: `key-${userId}`,
      },
      select: { id: true },
    });
    const { auth } = await import('@classmoji/auth/server');
    const { secret, authCookies } = await auth.$context;
    const signature = createHmac('sha256', secret).update(token).digest('base64');
    const { name } = authCookies.sessionToken;
    return { id: session.id, cookie: `${name}=${encodeURIComponent(`${token}.${signature}`)}` };
  };

  const request = (path: string, init: RequestInit = {}) =>
    new Request(`${ORIGIN}${path}`, {
      ...init,
      headers: { cookie, origin: ORIGIN, ...(init.headers as Record<string, string>) },
    });
  const args = (path: string, params: Record<string, string>, init?: RequestInit) =>
    ({
      request: request(path, init),
      params,
      url: new URL(`${ORIGIN}${path}`),
      context: {},
    }) as never;
  const json = (body: unknown): RequestInit => ({
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });

  const open = (side: Side) =>
    routes.page.loader(
      args(`/student/${side.slug}/handins/${side.assignment}`, {
        class: side.slug,
        id: side.assignment,
      })
    );
  const submit = (side: Side, fields: Record<string, string>) => {
    const form = new FormData();
    for (const [name, value] of Object.entries(fields)) form.append(name, value);
    return routes.page.action(
      args(
        `/student/${side.slug}/handins/${side.assignment}`,
        { class: side.slug, id: side.assignment },
        { method: 'POST', body: form }
      )
    );
  };
  const startUpload = (side: Side) =>
    routes.upload.action(
      args(
        `/api/handin-upload/${side.slug}/${side.assignment}`,
        { class: side.slug, assignmentId: side.assignment },
        json({ filename: 'essay.txt', contentType: 'text/plain', sizeBytes: 5 })
      )
    );
  const thread = (side: Side, query = '') =>
    routes.comments.loader(
      args(`/api/handin-comments/${side.slug}/${side.assignment}${query}`, {
        class: side.slug,
        assignmentId: side.assignment,
      })
    );
  const comment = (side: Side, body: unknown) =>
    routes.comments.action(
      args(
        `/api/handin-comments/${side.slug}/${side.assignment}`,
        { class: side.slug, assignmentId: side.assignment },
        json(body)
      )
    );
  // A HEAD: the headers are what the gate decided, and no bucket is read.
  const file = (side: Side, fileId: string) =>
    routes.file.loader(
      args(
        `/api/handin-file/${side.slug}/${fileId}`,
        { class: side.slug, fileId },
        { method: 'HEAD' }
      )
    );

  /** The status a route answered or threw. */
  const status = async (run: () => Promise<unknown>): Promise<number> => {
    try {
      const answer = await run();
      if (answer instanceof Response) return answer.status;
      // `data(body, { status })`: what the submit answers a signed-out person.
      return (answer as { init?: ResponseInit | null } | null)?.init?.status ?? 200;
    } catch (thrown) {
      if (thrown instanceof Response) return thrown.status;
      throw thrown;
    }
  };
  const every = (side: Side) => ({
    open: () => open(side),
    submit: () => submit(side, { body: 'notes' }),
    startUpload: () => startUpload(side),
    thread: () => thread(side),
    comment: () => comment(side, { intent: 'add', body: 'hello' }),
    file: () => file(side, otherFile),
  });

  beforeAll(async () => {
    process.env.WEBAPP_URL = ORIGIN;
    process.env.BETTER_AUTH_SECRET ??= 'launch-session-handins-secret-32-chars-min';
    process.env.MEDIA_R2_ACCOUNT_ID = 'account';
    process.env.MEDIA_R2_ACCESS_KEY_ID = 'key';
    process.env.MEDIA_R2_SECRET_ACCESS_KEY = 'secret';
    process.env.MEDIA_R2_BUCKET = 'media';
    process.env.MEDIA_R2_ENDPOINT = 'http://127.0.0.1:9';
    prisma = (await import('@classmoji/database')).default();
    routes = {
      page: await import('../route'),
      upload: await import('../../api.handin-upload.$class.$assignmentId/route'),
      file: await import('../../api.handin-file.$class.$fileId/route'),
      comments: await import('../../api.handin-comments.$class.$assignmentId/route'),
    };
    orgId = (
      await prisma.gitOrganization.create({
        data: { provider: 'GITHUB', provider_id: `lsh:${suite}`, login: `lsh-${suite}` },
      })
    ).id;
    const base = `https://lms-${suite}.example.test`;
    platformId = (
      await prisma.ltiPlatform.create({
        data: {
          name: `LMS ${suite}`,
          issuer: base,
          auth_url: `${base}/auth`,
          keys_url: `${base}/jwks`,
          token_url: `${base}/token`,
          api_origin: base,
          kind: 'canvas',
        },
      })
    ).id;
    installId = (
      await prisma.ltiInstall.create({
        data: {
          platform_id: platformId,
          client_id: `client-${suite}`,
          deployment_id: `dep-${suite}`,
          approved_at: new Date(),
        },
      })
    ).id;
    X = await makeSide('x');
    Y = await makeSide('y');
    learner = await makeUser('Learner');
    other = await makeUser('Other');
    for (const side of [X, Y]) {
      await enrol(side.id, learner);
      await enrol(side.id, other);
    }
    // The other student's hand-in in X, with a file and a comment.
    const handed = await prisma.assignmentSubmission.create({
      data: {
        assignment_id: X.assignment,
        classroom_id: X.id,
        student_id: other,
        body: 'theirs',
        submitted_at: new Date(),
        files: {
          create: {
            filename: 'theirs.txt',
            content_type: 'text/plain',
            size_bytes: 5,
            storage_key: `${X.id}/theirs`,
          },
        },
      },
      select: { files: { select: { id: true } } },
    });
    otherFile = handed.files[0]!.id;
    otherComment = (
      await prisma.assignmentSubmissionComment.create({
        data: {
          classroom_id: X.id,
          assignment_id: X.assignment,
          student_id: other,
          author_id: other,
          body: 'their question',
        },
      })
    ).id;
  });

  beforeEach(async () => {
    ({ id: sessionId, cookie } = await launch(X, learner));
  });

  afterAll(async () => {
    if (prisma) {
      const classrooms = { git_org_id: orgId };
      await prisma.auditLog.deleteMany({ where: { classroom: classrooms } });
      await prisma.classroom.deleteMany({ where: classrooms });
      await prisma.gitOrganization.deleteMany({ where: { id: orgId } });
      await prisma.ltiInstall.deleteMany({ where: { id: installId } });
      await prisma.ltiPlatform.deleteMany({ where: { id: platformId } });
      await prisma.user.deleteMany({ where: { id: { in: userIds } } });
    }
    for (const name of envNames) {
      if (savedEnv[name] === undefined) delete process.env[name];
      else process.env[name] = savedEnv[name];
    }
  });

  it('opens, reserves an upload, submits, submits again, comments and gets their own file', async () => {
    const page = (await open(X)) as { canSubmit: boolean; canComment: boolean };
    expect(page).toMatchObject({ canSubmit: true, canComment: true, whyNot: null });

    const started = (await (await startUpload(X)).json()) as { ok: boolean; uploadUrl: string };
    expect(started.ok).toBe(true);
    expect(started.uploadUrl).toMatch(/^http:\/\/127\.0\.0\.1:9\//);

    expect(await submit(X, { body: 'first' })).toMatchObject({ ok: true });
    expect(await submit(X, { body: 'second' })).toMatchObject({ ok: true });
    const mine = await prisma.assignmentSubmission.findFirstOrThrow({
      where: { assignment_id: X.assignment, student_id: learner },
    });
    expect(mine).toMatchObject({ body: 'second', submit_count: 2 });

    const own = await prisma.assignmentSubmissionFile.create({
      data: {
        submission_id: mine.id,
        filename: 'mine.txt',
        content_type: 'text/plain',
        size_bytes: 5,
        storage_key: `${X.id}/mine`,
      },
    });
    const download = await file(X, own.id);
    expect(download.status).toBe(200);
    expect(download.headers.get('content-disposition')).toMatch(/^attachment/);

    expect(await status(() => comment(X, { intent: 'add', body: 'Is this right?' }))).toBe(200);
    const { thread: read } = (await (await thread(X)).json()) as {
      thread: { comments: { body: string }[] };
    };
    expect(read.comments.map(c => c.body)).toEqual(['Is this right?']);
  });

  it('answers 403 for another classroom they are a student of', async () => {
    for (const [name, run] of Object.entries(every(Y))) {
      expect([name, await status(run)]).toEqual([name, 403]);
    }
    expect(await prisma.assignmentSubmission.count({ where: { classroom_id: Y.id } })).toBe(0);
    expect(await prisma.assignmentSubmissionUpload.count({ where: { classroom_id: Y.id } })).toBe(
      0
    );
  });

  it("keeps another student's file and thread out of reach", async () => {
    expect(await status(() => file(X, otherFile))).toBe(404);
    const text = await (await thread(X, `?student=${other}`)).text();
    expect(text).not.toContain('their question');
    expect(await status(() => comment(X, { intent: 'delete', commentId: otherComment }))).toBe(404);
  });

  it('gives a person who teaches the class no launch session to do any of it with', async () => {
    const both = await makeUser('Both');
    await enrol(X.id, both, 'TEACHER');
    await enrol(X.id, both);
    ({ cookie } = await launch(X, both));
    for (const [name, run] of Object.entries(every(X))) {
      expect([name, await status(run)]).toEqual([name, 401]);
    }
  });

  it('refuses everything once the session has ended, an upload reserved before included', async () => {
    const { uploadId } = (await (await startUpload(X)).json()) as { uploadId: string };
    const before = await prisma.assignmentSubmission.findMany({ where: { classroom_id: X.id } });
    await prisma.session.delete({ where: { id: sessionId } });

    expect(await status(() => submit(X, { body: 'after', upload: uploadId }))).not.toBe(200);
    for (const [name, run] of Object.entries(every(X))) {
      expect([name, await status(run)]).not.toEqual([name, 200]);
    }
    expect(await prisma.assignmentSubmission.findMany({ where: { classroom_id: X.id } })).toEqual(
      before
    );
    expect(
      await prisma.assignmentSubmissionUpload.findUniqueOrThrow({ where: { id: uploadId } })
    ).toMatchObject({ used_at: null });
  });

  it('refuses everything once the course link is turned off', async () => {
    await prisma.ltiCourseLink.update({
      where: { id: X.linkId },
      data: { disabled_at: new Date() },
    });
    try {
      for (const [name, run] of Object.entries(every(X))) {
        expect([name, await status(run)]).not.toEqual([name, 200]);
      }
    } finally {
      await prisma.ltiCourseLink.update({ where: { id: X.linkId }, data: { disabled_at: null } });
    }
  });
});
