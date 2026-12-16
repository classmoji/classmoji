/**
 * The presenter sync socket and a confined launch session (an LMS learner's).
 *
 * The socket reads its session as every route does (`getAuthSession`, with
 * `allowConfined`), from the handshake's own cookie, Origin and Sec-Fetch
 * headers, so a handshake another site starts reads a confined session as
 * none; a confined session also connects only from this deployment's own
 * pages: `Sec-Fetch-Site` same-origin or same-site, else an Origin of one of
 * our hosts. Its memberships are cut to its STUDENT rows in its own
 * classroom, so a join to another classroom's slide finds no membership, as
 * a signed-out connection finds none. A share-code connection never reads
 * the session at all.
 *
 * `server.ts` boots a server when imported, so its wiring is checked from its
 * source; the cut itself runs here (`server/socketSession.ts`) with the
 * services twin of the gates' rule, which answers as `confinedRoles` does.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { test, expect } from '@playwright/test';

import { socketSessionUser } from '../../server/socketSession.ts';
import { createJoinHandler } from '../../server/multiplexJoin.ts';
import { confinedRoles } from '../../../../packages/services/src/classmoji/confinedScope.ts';
import { crossSiteRefusesConfined } from '../../../../packages/auth/src/lti/crossSite.ts';

const SLIDES = 'https://slides.classmoji.test';
const OWN = (origin: string) => origin === SLIDES;
/** A handshake from one of our own pages, with `headers` on top. */
const hs = (headers: Record<string, string> = {}) => ({
  headers: { cookie: 'c', origin: SLIDES, 'sec-fetch-site': 'same-origin', ...headers },
});

const CLASS_X = 'class-x';
const CLASS_Y = 'class-y';

/** One person holding rows in two classrooms: a student in X, an owner in Y. */
const user = () => ({
  id: 'u1',
  login: 'learner',
  classroom_memberships: [
    { role: 'STUDENT', has_accepted_invite: true, classroom: { id: CLASS_X } },
    { role: 'TEACHER', has_accepted_invite: true, classroom: { id: CLASS_X } },
    { role: 'OWNER', has_accepted_invite: true, classroom: { id: CLASS_Y } },
  ],
});

const read = (session: { userId: string; confined?: { classroomId: string } | null } | null) => {
  const seen: Request[] = [];
  return {
    seen,
    deps: {
      readSession: async (request: Request) => {
        seen.push(request);
        return session;
      },
      loadUser: async () => user(),
      ownOrigin: OWN,
      confinedRoles,
    },
  };
};

test.describe('the socket session', () => {
  test('is read from the handshake cookie, Origin and Sec-Fetch headers', async () => {
    const t = read({ userId: 'u1' });
    await socketSessionUser(
      hs({
        cookie: 'classmoji.session_token=abc',
        'sec-fetch-site': 'cross-site',
        'sec-fetch-mode': 'websocket',
        'sec-fetch-dest': 'websocket',
      }),
      t.deps
    );
    const seen = t.seen[0].headers;
    expect(seen.get('cookie')).toBe('classmoji.session_token=abc');
    expect(seen.get('origin')).toBe(SLIDES);
    expect(seen.get('sec-fetch-site')).toBe('cross-site');
    expect(seen.get('sec-fetch-mode')).toBe('websocket');
  });

  test('a handshake another site starts reads a confined session as none', async () => {
    // What the session read does with the request the socket builds.
    const t = read({ userId: 'u1' });
    await socketSessionUser(
      hs({
        origin: 'https://evil.example',
        'sec-fetch-site': 'cross-site',
        'sec-fetch-mode': 'websocket',
      }),
      t.deps
    );
    expect(crossSiteRefusesConfined(t.seen[0])).toBe(true);
    // From our own page it counts.
    const own = read({ userId: 'u1' });
    await socketSessionUser(hs({ 'sec-fetch-mode': 'websocket' }), own.deps);
    expect(crossSiteRefusesConfined(own.seen[0])).toBe(false);
  });

  test('a confined session connects from our own pages: same-site, or by Origin', async () => {
    const confined = { userId: 'u1', confined: { classroomId: CLASS_X } };
    // Socket.IO's first request is a same-origin long-polling GET: no Origin.
    const polling = { cookie: 'c', 'sec-fetch-site': 'same-origin', 'sec-fetch-mode': 'cors' };
    expect(await socketSessionUser({ headers: polling }, read(confined).deps)).not.toBeNull();
    // From the pages or webapp host (same site, another origin).
    const sameSite = { cookie: 'c', 'sec-fetch-site': 'same-site', 'sec-fetch-mode': 'cors' };
    expect(await socketSessionUser({ headers: sameSite }, read(confined).deps)).not.toBeNull();
    // A websocket-only handshake carries Origin and Sec-Fetch-Site.
    const websocket = hs({ 'sec-fetch-mode': 'websocket', 'sec-fetch-dest': 'websocket' });
    expect(await socketSessionUser(websocket, read(confined).deps)).not.toBeNull();
    // No Sec-Fetch-Site (an older browser): one of our hosts' Origin decides.
    const noSite = { cookie: 'c', origin: SLIDES };
    expect(await socketSessionUser({ headers: noSite }, read(confined).deps)).not.toBeNull();
    const foreign = { origin: 'https://evil.example', 'sec-fetch-site': '' };
    expect(await socketSessionUser(hs(foreign), read(confined).deps)).toBeNull();
    // Neither header: refused.
    expect(await socketSessionUser({ headers: { cookie: 'c' } }, read(confined).deps)).toBeNull();
    // A full session is not held to it (its cookies are Lax).
    expect(await socketSessionUser(hs(foreign), read({ userId: 'u1' }).deps)).not.toBeNull();
  });

  test('an Origin that is null or not a URL is a refusal, not an error', async () => {
    const confined = { userId: 'u1', confined: { classroomId: CLASS_X } };
    const throwing = {
      ...read(confined).deps,
      ownOrigin: (origin: string) => {
        // As `firstPartyOrigin` does for a value that does not parse.
        new URL(origin);
        return false;
      },
    };
    for (const origin of ['null', 'not a url', ' ']) {
      expect(await socketSessionUser({ headers: { cookie: 'c', origin } }, throwing)).toBeNull();
    }
  });

  test('no session is no user', async () => {
    expect(await socketSessionUser(hs(), read(null).deps)).toBeNull();
  });

  test('a full session keeps every membership', async () => {
    const got = await socketSessionUser(hs(), read({ userId: 'u1', confined: null }).deps);
    expect(got?.classroom_memberships).toHaveLength(3);
  });

  test('a confined session keeps only its STUDENT rows in its own classroom', async () => {
    const got = await socketSessionUser(
      hs(),
      read({ userId: 'u1', confined: { classroomId: CLASS_X } }).deps
    );
    expect(got?.classroom_memberships).toEqual([
      { role: 'STUDENT', has_accepted_invite: true, classroom: { id: CLASS_X } },
    ]);
  });

  test('confined to Y, the same person keeps nothing in X and no owner row in Y', async () => {
    const got = await socketSessionUser(
      hs(),
      read({ userId: 'u1', confined: { classroomId: CLASS_Y } }).deps
    );
    expect(got?.classroom_memberships).toEqual([]);
  });
});

test.describe('a join with the cut memberships', () => {
  const join = async (
    memberships: ReturnType<typeof user>['classroom_memberships'],
    classroomId: string
  ) => {
    const emits: Array<[string, unknown?]> = [];
    const data: Parameters<typeof createJoinHandler>[0]['data'] = {
      user: { login: 'learner', classroom_memberships: memberships },
    };
    await createJoinHandler({
      socket: { emit: (event, payload) => void emits.push([event, payload]), join: () => {} },
      data,
      findSlide: async () => ({ classroom_id: classroomId, multiplex_id: 'share' }),
      currentState: () => undefined,
      roomSize: () => 1,
      broadcastViewerCount: () => {},
    })({ slideId: 'slide-1' });
    return { emits, data };
  };

  test('in its own classroom it follows and never drives', async () => {
    const got = await socketSessionUser(
      hs(),
      read({ userId: 'u1', confined: { classroomId: CLASS_X } }).deps
    );
    const { emits, data } = await join(got!.classroom_memberships, CLASS_X);
    expect(emits[0]).toEqual(['joined', { slideId: 'slide-1', canBroadcast: false }]);
    expect(data.canBroadcast).toBe(false);
  });

  test("another classroom's slide is refused, though the person owns it", async () => {
    const got = await socketSessionUser(
      hs(),
      read({ userId: 'u1', confined: { classroomId: CLASS_X } }).deps
    );
    const { emits } = await join(got!.classroom_memberships, CLASS_Y);
    expect(emits).toEqual([['join_error', { reason: 'not_a_member' }]]);
  });
});

test.describe('server.ts wiring', () => {
  const source = readFileSync(fileURLToPath(new URL('../../server.ts', import.meta.url)), 'utf8');

  test('both handshakes read the session through the confining reader', () => {
    expect(source).toContain('getAuthSession(request, { allowConfined: true })');
    expect(source).toContain('socketSessionUser(handshake, {');
    expect(source).toContain(
      "ownOrigin: origin => firstPartyOrigin(origin, process.env.SLIDES_URL ?? '')"
    );
    expect(source).toMatch(/confinedRoles,\s*\n\s*\}\);/);
    expect(source.match(/await getSocketAuthSession\(socket\.handshake\)/g)).toHaveLength(2);
  });

  test('a share-code connection never reads the session', () => {
    // In each middleware the share-code branch returns before the session read.
    for (const marker of ['io.use(', 'multiplex.use(']) {
      const block = source.slice(source.indexOf(marker));
      const shareReturn = block.indexOf('return next();');
      const sessionRead = block.indexOf('getSocketAuthSession(socket.handshake)');
      expect(shareReturn, marker).toBeGreaterThan(-1);
      expect(shareReturn, marker).toBeLessThan(sessionRead);
      expect(block.slice(0, shareReturn), marker).toContain('if (shareCode)');
    }
  });
});
