/**
 * Who gets a token for a page's code exercises: `/api/code-exercise-token`.
 *
 * The route, the page gate (`assertPageAccess`), the role rule and the signer
 * run as in production; only the session, the page row and the membership rows
 * are faked. Everyone who may read the page gets a token, nobody else, and an
 * LMS learner's session never does, not even for a public page.
 */
import { test, expect } from '@playwright/test';

import { restoreRunner, withoutRunner, withRunner } from '../helpers/codeExerciseEnv.helpers.ts';
import { importTreeWithStubs, stubModule } from '../helpers/dataRequest.helpers.ts';

type Role = 'OWNER' | 'TEACHER' | 'ASSISTANT' | 'STUDENT';

interface Fakes {
  signedIn: boolean;
  /** The classroom an LMS learner's session is confined to, or null for a full session. */
  confinedTo: string | null;
  /** The rows the user holds, by classroom. */
  rows: Record<string, { role: Role; accepted: boolean }[]>;
  page: { is_public: boolean; is_draft: boolean; enabled: boolean };
  refusals: unknown[];
}

const CLASS = 'class-1';
const OTHER_CLASS = 'class-2';

const start = (): Fakes => ({
  signedIn: true,
  confinedTo: null,
  rows: {},
  page: { is_public: false, is_draft: false, enabled: true },
  refusals: [],
});
const g = globalThis as unknown as { __tokenFakes: Fakes };

const F = 'const f = () => globalThis.__tokenFakes;';
const STUBS = {
  '/app/utils/db.server.ts': stubModule(`${F}
export const getAuthSession = async (_request, options) => {
  if (!f().signedIn) return null;
  if (f().confinedTo && !options?.allowConfined) return null;
  return {
    userId: 'user-1',
    session: { session: {} },
    confined: f().confinedTo ? { classroomId: f().confinedTo, embedded: true } : null,
  };
};
export const ClassmojiService = {
  page: {
    findById: async id =>
      id === 'page-1'
        ? {
            id,
            classroom_id: '${CLASS}',
            is_public: f().page.is_public,
            is_draft: f().page.is_draft,
            classroom: { id: '${CLASS}', code_exercises_enabled: f().page.enabled },
          }
        : null,
  },
};`),
  '@classmoji/auth/server': stubModule('export const assertClassroomMutationAllowed = () => {};'),
  '@classmoji/auth/refusal-audit': stubModule(`${F}
export const recordMemberOrNonMemberRefusal = async (_request, who) => {
  f().refusals.push(who);
};`),
  '@classmoji/auth/classroom-role': stubModule(`${F}
const ORDER = ['OWNER', 'TEACHER', 'ASSISTANT', 'STUDENT'];
export const findClassroomRole = async ({ classroomId, acceptedOnly }) => {
  const roles = (f().rows[classroomId] ?? [])
    .filter(row => row.accepted || !acceptedOnly)
    .map(row => row.role);
  return ORDER.find(role => roles.includes(role)) ?? null;
};
export const canEditPages = role => role === 'OWNER' || role === 'TEACHER';`),
};

let loader: (args: { request: Request }) => Promise<Response>;

test.beforeAll(async () => {
  ({ loader } = await importTreeWithStubs<{ loader: typeof loader }>(
    new URL('../../app/routes/api.code-exercise-token/route.ts', import.meta.url),
    STUBS,
    'code-exercise-token'
  ));
});
test.beforeEach(() => {
  g.__tokenFakes = start();
  withRunner();
});
test.afterAll(restoreRunner);

/** The status of a request, and whether a token came with it. A refusal may be thrown. */
async function ask(change: (fakes: Fakes) => void = () => {}, pageId = 'page-1') {
  change(g.__tokenFakes);
  const response = await loader({
    request: new Request(`https://pages.example.test/api/code-exercise-token?pageId=${pageId}`),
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
  (role: Role, page: Partial<Fakes['page']> = {}, accepted = true) =>
  (fakes: Fakes) => {
    fakes.rows = { [CLASS]: [{ role, accepted }] };
    Object.assign(fakes.page, page);
  };

test.describe('a published page', () => {
  for (const role of ['OWNER', 'TEACHER', 'ASSISTANT', 'STUDENT'] as const) {
    test(`${role} of the class: a token`, async () => {
      expect(await ask(holds(role))).toEqual(TOKEN);
    });
  }

  test('an invited student who has not accepted: a token, as they can read the page', async () => {
    expect(await ask(holds('STUDENT', {}, false))).toEqual(TOKEN);
  });

  test('an owner of another class: refused, and recorded as a non-member', async () => {
    expect(
      await ask(fakes => {
        fakes.rows = { [OTHER_CLASS]: [{ role: 'OWNER', accepted: true }] };
      })
    ).toEqual(REFUSED);
    expect(g.__tokenFakes.refusals).toEqual([
      { userId: 'user-1', classroom: { id: CLASS }, role: null },
    ]);
  });

  test('signed out: refused', async () => {
    expect(await ask(fakes => void (fakes.signedIn = false))).toEqual(REFUSED);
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

  test('one marked public: refused when signed out', async () => {
    expect(
      await ask(fakes => {
        fakes.signedIn = false;
        fakes.page = { is_public: true, is_draft: true, enabled: true };
      })
    ).toEqual(REFUSED);
  });
});

test.describe('a public page', () => {
  test('signed out: a token', async () => {
    expect(
      await ask(fakes => {
        fakes.signedIn = false;
        fakes.page.is_public = true;
      })
    ).toEqual(TOKEN);
  });

  test('a non-member: a token', async () => {
    expect(await ask(fakes => void (fakes.page.is_public = true))).toEqual(TOKEN);
  });
});

test.describe('an LMS learner', () => {
  for (const [name, confinedTo, is_public] of [
    ['their own class', CLASS, false],
    ['a public page of their own class', CLASS, true],
    ['a public page of another class', OTHER_CLASS, true],
  ] as const) {
    test(`${name}: refused`, async () => {
      expect(
        await ask(fakes => {
          holds('STUDENT', { is_public })(fakes);
          fakes.confinedTo = confinedTo;
        })
      ).toEqual(REFUSED);
    });
  }
});

test.describe('where exercises do not run', () => {
  test('the class switch is off: refused, for its owner too', async () => {
    expect(await ask(holds('OWNER', { enabled: false }))).toEqual(REFUSED);
  });

  test('the deployment has no runner: refused', async () => {
    withoutRunner();
    expect(await ask(holds('OWNER'))).toEqual(REFUSED);
  });

  test('no such page: 404', async () => {
    expect(await ask(holds('OWNER'), 'page-2')).toEqual({ status: 404, token: false });
  });
});
