/**
 * The presenter sync socket and a confined launch session (an LMS learner's).
 *
 * The socket reads its session as every route does (`getAuthSession`, with
 * `allowConfined`), and a confined session's memberships are cut to its
 * STUDENT rows in its own classroom, so a join to another classroom's slide
 * finds no membership, as a signed-out connection finds none. A share-code
 * connection never reads the session at all.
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
      confinedRoles,
    },
  };
};

test.describe('the socket session', () => {
  test('is read from the handshake cookie', async () => {
    const t = read({ userId: 'u1' });
    await socketSessionUser('classmoji.session_token=abc', t.deps);
    expect(t.seen[0].headers.get('cookie')).toBe('classmoji.session_token=abc');
  });

  test('no session is no user', async () => {
    expect(await socketSessionUser('', read(null).deps)).toBeNull();
  });

  test('a full session keeps every membership', async () => {
    const got = await socketSessionUser('c', read({ userId: 'u1', confined: null }).deps);
    expect(got?.classroom_memberships).toHaveLength(3);
  });

  test('a confined session keeps only its STUDENT rows in its own classroom', async () => {
    const got = await socketSessionUser(
      'c',
      read({ userId: 'u1', confined: { classroomId: CLASS_X } }).deps
    );
    expect(got?.classroom_memberships).toEqual([
      { role: 'STUDENT', has_accepted_invite: true, classroom: { id: CLASS_X } },
    ]);
  });

  test('confined to Y, the same person keeps nothing in X and no owner row in Y', async () => {
    const got = await socketSessionUser(
      'c',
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
      'c',
      read({ userId: 'u1', confined: { classroomId: CLASS_X } }).deps
    );
    const { emits, data } = await join(got!.classroom_memberships, CLASS_X);
    expect(emits[0]).toEqual(['joined', { slideId: 'slide-1', canBroadcast: false }]);
    expect(data.canBroadcast).toBe(false);
  });

  test("another classroom's slide is refused, though the person owns it", async () => {
    const got = await socketSessionUser(
      'c',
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
    expect(source).toContain('socketSessionUser(cookieHeader, {');
    expect(source).toMatch(/confinedRoles,\s*\n\s*\}\);/);
    expect(source.match(/await getSocketAuthSession\(cookieHeader\)/g)).toHaveLength(2);
  });

  test('a share-code connection never reads the session', () => {
    // In each middleware the share-code branch returns before the session read.
    for (const marker of ['io.use(', 'multiplex.use(']) {
      const block = source.slice(source.indexOf(marker));
      const shareReturn = block.indexOf('return next();');
      const sessionRead = block.indexOf('getSocketAuthSession(cookieHeader)');
      expect(shareReturn, marker).toBeGreaterThan(-1);
      expect(shareReturn, marker).toBeLessThan(sessionRead);
      expect(block.slice(0, shareReturn), marker).toContain('if (shareCode)');
    }
  });
});
