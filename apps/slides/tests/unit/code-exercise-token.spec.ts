/**
 * Who gets a token for a deck's code exercises:
 * `/api/slides/:slideId/code-exercise-token`.
 *
 * The route, the deck gate (`assertSlideAccess`), the session rule for LMS
 * learners (`getAuthSession`) and the signer run as in production; only the
 * session store, the deck row and the membership rows are faked. Everyone who
 * may view the deck gets a token, a follower with the deck's share code among
 * them, and nobody else; an LMS learner's session never does.
 */
import { generateKeyPairSync } from 'node:crypto';
import { test, expect } from '@playwright/test';

import { importWithStubs, stubModule } from '../helpers/dataRequest.helpers.ts';

type Role = 'OWNER' | 'TEACHER' | 'ASSISTANT' | 'STUDENT';

interface Fakes {
  signedIn: boolean;
  /** The classroom an LMS learner's session is confined to, or null for a full session. */
  confinedTo: string | null;
  /** The rows the user holds, by classroom. */
  rows: Record<string, { role: Role; accepted: boolean }[]>;
  slide: { is_public: boolean; is_draft: boolean; kind: string; enabled: boolean };
  nonMemberRefusals: unknown[];
}

const CLASS = 'class-1';
const OTHER_CLASS = 'class-2';
const CODE = 'share-1';

const g = globalThis as unknown as { __tokenFakes: Fakes; __tokenAuth: unknown };

const F = 'const f = () => globalThis.__tokenFakes;';

/** What the auth package reads: sessions and rows, nothing of its own rules. */
const AUTH_STUBS = {
  'better-auth': stubModule(`${F}
export const betterAuth = () => ({
  $context: Promise.resolve({ authCookies: { sessionToken: { name: 't' } }, secret: 's' }),
  api: {
    getSession: async () =>
      f().signedIn
        ? {
            user: { id: 'user-1', name: 'User' },
            session: { id: 'session-1', lti_classroom_id: f().confinedTo },
          }
        : null,
  },
});`),
  '@classmoji/database': stubModule(
    'export default () => ({ account: { findFirst: async () => null }, user: { findUnique: async () => null } });'
  ),
  '@classmoji/services/github-user-token': stubModule(
    'export const getGitHubTokenForUser = async () => null;'
  ),
  '@classmoji/services/classroom-membership': stubModule(`${F}
export const findByClassroomAndUser = async (classroomId, _userId, roles) => {
  const row = (f().rows[classroomId] ?? []).find(one => roles.includes(one.role));
  return row ? { id: 'm-1', role: row.role, has_accepted_invite: row.accepted } : null;
};`),
  '@classmoji/services/audit': stubModule(`${F}
export const record = async () => {};
export const withImpersonator = data => data;
export const recordNonMemberRefusal = async who => { f().nonMemberRefusals.push(who); };`),
  '@classmoji/services/lti-launch': stubModule(`${F}
export const liveConfinedSession = async sessionId => ({
  sessionId, userId: 'user-1', classroomId: f().confinedTo, courseLinkId: 'link-1', embedded: true,
  frameResizeOrigins: [],
});
export const endSessionRow = async () => {};`),
  './lastSeen.ts': stubModule('export const noteSeen = () => {};'),
};

const ROUTE_STUBS = {
  '@classmoji/database': stubModule(`${F}
export default () => ({
  slide: {
    findUnique: async ({ where }) =>
      where.id === 'slide-1'
        ? {
            id: 'slide-1',
            classroom_id: '${CLASS}',
            created_by: 'user-9',
            allow_team_edit: false,
            show_speaker_notes: false,
            multiplex_id: '${CODE}',
            kind: f().slide.kind,
            is_public: f().slide.is_public,
            is_draft: f().slide.is_draft,
            classroom: { id: '${CLASS}', code_exercises_enabled: f().slide.enabled },
          }
        : null,
  },
});`),
  '@classmoji/auth/server': stubModule(`
export const assertSlideAccess = options => globalThis.__tokenAuth.assertSlideAccess(options);
export const getAuthSession = (request, options) =>
  globalThis.__tokenAuth.getAuthSession(request, options);`),
};

const key = generateKeyPairSync('ed25519').privateKey.export({ format: 'jwk' });
const RUNNER: Record<string, string> = {
  WEBAPP_URL: 'https://app.example.test',
  PAGES_URL: 'https://pages.example.test',
  SLIDES_URL: 'https://slides.example.test',
  MOJISHELL_RUNNER_URL: 'https://runner.test',
  MOJISHELL_PREVIEW_URL: 'https://preview.test',
  MOJISHELL_TOKEN_ISSUER: 'example',
  MOJISHELL_TOKEN_KEY: JSON.stringify({ ...key, kid: 'k' }),
};
const NAMES = [...Object.keys(RUNNER), 'MOJISHELL_TOKEN_OTHER_KEYS', 'MOJISHELL_RUNNER_RECORD'];
const before = Object.fromEntries(NAMES.map(name => [name, process.env[name]]));

function setEnv(values: Record<string, string | undefined>) {
  for (const name of NAMES) {
    const value = values[name];
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
}

let loader: (args: {
  request: Request;
  params: Record<string, string | undefined>;
}) => Promise<Response>;

test.beforeAll(async () => {
  g.__tokenAuth = await importWithStubs(
    new URL('../../../../packages/auth/src/server.ts?token', import.meta.url),
    AUTH_STUBS
  );
  ({ loader } = await importWithStubs<{ loader: typeof loader }>(
    new URL(
      '../../app/routes/api.slides.$slideId.code-exercise-token/route.ts?token',
      import.meta.url
    ),
    ROUTE_STUBS
  ));
});
test.beforeEach(() => {
  g.__tokenFakes = {
    signedIn: true,
    confinedTo: null,
    rows: {},
    slide: { is_public: false, is_draft: false, kind: 'DECK', enabled: true },
    nonMemberRefusals: [],
  };
  setEnv(RUNNER);
});
test.afterAll(() => setEnv(before));

/** The status of a request, and whether a token came with it. A refusal may be thrown. */
async function ask(
  change: (fakes: Fakes) => void = () => {},
  { shareCode = '', slideId = 'slide-1' } = {}
) {
  change(g.__tokenFakes);
  const response = await loader({
    request: new Request(
      `https://slides.example.test/api/slides/${slideId}/code-exercise-token${
        shareCode && `?shareCode=${shareCode}`
      }`
    ),
    params: { slideId },
  }).catch((thrown: unknown) => {
    if (thrown instanceof Response) return thrown;
    throw thrown;
  });
  const body = await response.text();
  return { status: response.status, token: body.includes('"token"') };
}

const TOKEN = { status: 200, token: true };
const REFUSED = { status: 403, token: false };

const holds =
  (role: Role, slide: Partial<Fakes['slide']> = {}, accepted = true) =>
  (fakes: Fakes) => {
    fakes.rows = { [CLASS]: [{ role, accepted }] };
    Object.assign(fakes.slide, slide);
  };
const signedOut =
  (slide: Partial<Fakes['slide']> = {}) =>
  (fakes: Fakes) => {
    fakes.signedIn = false;
    Object.assign(fakes.slide, slide);
  };

test.describe('a published deck', () => {
  for (const role of ['OWNER', 'TEACHER', 'ASSISTANT', 'STUDENT'] as const) {
    test(`${role} of the class: a token`, async () => {
      expect(await ask(holds(role))).toEqual(TOKEN);
    });
  }

  test('an invited student who has not accepted: a token, as they can view the deck', async () => {
    expect(await ask(holds('STUDENT', {}, false))).toEqual(TOKEN);
  });

  test('an owner of another class: refused, and recorded as a non-member', async () => {
    expect(
      await ask(fakes => {
        fakes.rows = { [OTHER_CLASS]: [{ role: 'OWNER', accepted: true }] };
      })
    ).toEqual(REFUSED);
    expect(g.__tokenFakes.nonMemberRefusals).toEqual([{ userId: 'user-1', classroomId: CLASS }]);
  });

  test('signed out: refused', async () => {
    expect(await ask(signedOut())).toEqual(REFUSED);
  });

  test('signed out, with the share code: a token; with another code, refused', async () => {
    expect(await ask(signedOut(), { shareCode: CODE })).toEqual(TOKEN);
    expect(await ask(signedOut(), { shareCode: 'share-2' })).toEqual(REFUSED);
  });

  test('public, signed out: a token', async () => {
    expect(await ask(signedOut({ is_public: true }))).toEqual(TOKEN);
  });
});

test.describe('a draft', () => {
  for (const [role, answer] of [
    ['OWNER', TOKEN],
    ['ASSISTANT', TOKEN],
    ['STUDENT', REFUSED],
  ] as const) {
    test(`${role}: ${answer.token ? 'a token' : 'refused'}`, async () => {
      expect(await ask(holds(role, { is_draft: true }))).toEqual(answer);
    });
  }

  test('signed out with the share code, public or not: refused', async () => {
    for (const is_public of [false, true]) {
      expect(await ask(signedOut({ is_draft: true, is_public }), { shareCode: CODE })).toEqual(
        REFUSED
      );
    }
  });
});

test.describe('an LMS learner', () => {
  for (const [name, confinedTo, is_public, shareCode] of [
    ['a deck of their own class', CLASS, false, ''],
    ['a public deck of their own class', CLASS, true, ''],
    ['a public deck of another class', OTHER_CLASS, true, ''],
    ['another class, with the share code', OTHER_CLASS, false, CODE],
  ] as const) {
    test(`${name}: refused`, async () => {
      expect(
        await ask(
          fakes => {
            holds('STUDENT', { is_public })(fakes);
            fakes.confinedTo = confinedTo;
          },
          { shareCode }
        )
      ).toEqual(REFUSED);
    });
  }
});

test.describe('where exercises do not run', () => {
  test('the class switch is off: refused, for its owner and a follower', async () => {
    expect(await ask(holds('OWNER', { enabled: false }))).toEqual(REFUSED);
    expect(await ask(signedOut({ enabled: false }), { shareCode: CODE })).toEqual(REFUSED);
  });

  test('the deployment has no runner: refused', async () => {
    setEnv({});
    expect(await ask(holds('OWNER'))).toEqual(REFUSED);
  });

  test('an uploaded document: refused, after the gate', async () => {
    expect(await ask(holds('STUDENT', { kind: 'FILE' }))).toEqual({ status: 409, token: false });
    expect(await ask(signedOut({ kind: 'FILE' }))).toEqual(REFUSED);
  });

  test('no such deck: 404', async () => {
    expect(await ask(holds('OWNER'), { slideId: 'slide-2' })).toEqual({
      status: 404,
      token: false,
    });
  });
});
