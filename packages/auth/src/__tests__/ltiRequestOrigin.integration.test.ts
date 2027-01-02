/**
 * Request-origin checking on an LMS-opened session, through the readers the
 * apps use: `getAuthSession` and a classroom gate (`assertClassroomAccess`).
 * A POST counts with the session when it comes from a page of ours, and reads
 * as signed out from any other origin, `null` included, with or without the
 * `Sec-Fetch-*` headers. The rule itself is unit-tested in ltiCrossSite.test.ts.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { Jar, makeHarness, RUN, WEBAPP } from './ltiHarness.ts';

const keysByUrl = vi.hoisted(() => new Map<string, unknown>());
vi.mock('@classmoji/services/lti-fetch', async importOriginal => ({
  ...(await importOriginal<typeof import('@classmoji/services/lti-fetch')>()),
  ltiFetchJson: vi.fn(async (url: string) => {
    const keys = keysByUrl.get(url);
    if (!keys) throw new Error('unreachable');
    return keys;
  }),
}));

const SAME_ORIGIN = { 'sec-fetch-site': 'same-origin', 'sec-fetch-mode': 'cors' };
const CROSS_SITE = { 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'cors' };
const CROSS_SITE_FORM = { 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'navigate' };

describe.skipIf(!RUN)('request origin on an LMS-opened session (real database)', async () => {
  const h = makeHarness(keysByUrl);
  const { db, server } = await h.m();
  const jar = new Jar();
  let classroom: { id: string; slug: string };
  let userId: string;

  beforeAll(async () => {
    const owner = await h.createUser('Request origin owner');
    classroom = await h.createClassroom(owner.id);
    const install = await h.createInstall(await h.createPlatform(), { registeredBy: owner.id });
    await h.createLink(install, classroom.id, { courseKey: 'course-1', boundBy: owner.id });
    await h.launch(jar, install);
    const session = await db.session.findUniqueOrThrow({
      where: { token: jar.sessionToken() ?? '' },
    });
    expect(session.lti_classroom_id).toBe(classroom.id);
    userId = session.user_id;
  });
  afterAll(() => h.cleanup());

  const post = (headers: Record<string, string>) =>
    new Request(`${WEBAPP}/api/something`, {
      method: 'POST',
      headers: { cookie: jar.header(), ...headers },
    });
  const read = (headers: Record<string, string>) =>
    server.getAuthSession(post(headers), { allowConfined: true });
  const gate = (headers: Record<string, string>) =>
    server.assertClassroomAccess({
      request: post(headers),
      classroomSlug: classroom.slug,
      allowedRoles: ['STUDENT'],
      resourceType: 'STUDENT_ASSIGNMENTS',
      attemptedAction: 'request_origin_test',
    });

  const own: [string, Record<string, string>][] = [
    ['its own origin', { origin: WEBAPP }],
    ['its own origin, with Sec-Fetch headers', { origin: WEBAPP, ...SAME_ORIGIN }],
  ];
  const others: [string, Record<string, string>][] = ['https://other.example', 'null'].flatMap(
    (origin): [string, Record<string, string>][] => [
      [`Origin ${origin}`, { origin }],
      [`Origin ${origin}, a cross-site fetch`, { origin, ...CROSS_SITE }],
      [`Origin ${origin}, a cross-site form post`, { origin, ...CROSS_SITE_FORM }],
    ]
  );

  it.each(own)('accepts a POST from %s', async (_name, headers) => {
    expect(await read(headers)).toMatchObject({
      userId,
      confined: { classroomId: classroom.id },
    });
    expect(await gate(headers)).toMatchObject({ userId, membership: { role: 'STUDENT' } });
  });

  it.each(others)('reads a POST as signed out: %s', async (_name, headers) => {
    expect(await read(headers)).toBeNull();
    await expect(gate(headers)).rejects.toMatchObject({ status: 401 });
  });

  it('keeps the session open after a refused POST', async () => {
    await expect(gate({ origin: 'null' })).rejects.toMatchObject({ status: 401 });
    expect(await gate({ origin: WEBAPP })).toMatchObject({ userId });
  });
});
