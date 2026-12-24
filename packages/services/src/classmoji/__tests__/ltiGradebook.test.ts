/**
 * The gradebook sync's pure parts and its LMS reads, against a fake LMS
 * behind ltiFetch's test seams:
 *   - matching (`matchRows`): a launch's pairing is the match; in an LMS-only
 *     classroom a launch-only account's pairing is a conflict when a student
 *     who is not launch-only matches the LMS email or name; otherwise a
 *     verified email with agreeing names is proposed, a differing name a
 *     conflict, an unverified email nothing; a student named by two rows, or
 *     already matched, is proposed for neither; a proposal is flagged when
 *     its student launched as another LMS user; staff's confirmed match is
 *     kept while its user is a STUDENT and launched as no one else, and a
 *     launch beats it (the launched row is the launch's, a confirmed row of a
 *     student launch-paired elsewhere a held conflict, kept until staff act);
 *   - names agree in any order, without accents, case or punctuation;
 *   - `nextLink` reads RFC 8288 `rel="next"`;
 *   - NRPS: members read and capped, control characters taken out of their
 *     text (an id holding one not read), paged by `Link`, the roster scope
 *     and media type asked for; a member with no `user_id` or a page that is
 *     not a container makes the read incomplete, as does the byte limit;
 *     status Inactive is not active; a next page off the API origin is
 *     refused;
 *   - line items: found by `resource_id` and `tag` on the first page (each
 *     checked again, the URL on the API origin), made with `resourceId`,
 *     `tag`, a label and a maximum of 100; an answer off the API origin is
 *     refused; a read of one answers there, gone (404) or throws.
 */

import { generateKeyPairSync } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AGS_LINEITEM_READ_SCOPE,
  AGS_LINEITEM_SCOPE,
  AgsError,
  NRPS_SCOPE,
  clearTokenCache,
  createLineItem,
  findLineItem,
  lineItemExists,
  nextLink,
  type AgsFetchSeams,
} from '../ltiAgs.ts';
import { matchRows, namesAgree, type MatchInput } from '../ltiGradebook.service.ts';
import { ROSTER_READ_MAX_BYTES, readMember, readMemberships } from '../ltiNrps.ts';
import { LTI_PAGE_LIMIT } from '../ltiFetch.ts';
import { sealPrivateJwk, type ToolKeyJwk } from '../ltiToolKeySeal.ts';

// ─── Matching ────────────────────────────────────────────────────────────────

const student = (
  id: string,
  over: Partial<{
    name: string;
    email: string;
    verified: boolean;
    launchOnly: boolean;
  }> = {}
) => ({
  id,
  name: over.name ?? `Name ${id}`,
  email: over.email ?? `${id}@school.test`,
  emailVerified: over.verified ?? true,
  launchOnly: over.launchOnly ?? false,
});
const row = (userKey: string, name: string | null, email: string | null, confirmed?: string) => ({
  userKey,
  name,
  email,
  confirmedUserId: confirmed ?? null,
});
const input = (over: Partial<MatchInput>): MatchInput => ({
  rows: [],
  students: [],
  pairing: new Map(),
  courseKeyOf: new Map(),
  lmsOnly: false,
  ...over,
});

describe('matchRows', () => {
  it('a launch-proven pairing is the match', () => {
    const [r] = matchRows(
      input({
        rows: [row('k1', 'Ada Lovelace', 'ada@lms.test')],
        students: [student('u1')],
        pairing: new Map([['k1', 'u1']]),
      })
    );
    expect(r).toMatchObject({ match: 'launch', matchedUserId: 'u1', proposedUserId: null });
  });

  it('LMS-only: a launch-only pairing conflicts with a student matching the email (verified or not)', () => {
    const [r] = matchRows(
      input({
        lmsOnly: true,
        rows: [row('k1', 'Ada Lovelace', 'ada@school.test')],
        students: [
          student('u1', { launchOnly: true, name: 'Ada Lovelace', email: null as never }),
          student('u2', { email: 'ada@school.test', verified: false, name: 'Someone Else' }),
        ],
        pairing: new Map([['k1', 'u1']]),
      })
    );
    expect(r).toMatchObject({ match: 'conflict', matchedUserId: null });
    expect(r!.candidateUserIds).toEqual(['u1', 'u2']);
  });

  it('LMS-only: a launch-only pairing conflicts with a student matching the LMS name', () => {
    const [r] = matchRows(
      input({
        lmsOnly: true,
        rows: [row('k1', 'Ada Lovelace', null)],
        students: [
          student('u1', { launchOnly: true, name: 'A L' }),
          student('u2', { name: 'lovelace, ADA' }),
        ],
        pairing: new Map([['k1', 'u1']]),
      })
    );
    expect(r!.match).toBe('conflict');
    expect(r!.candidateUserIds).toEqual(['u1', 'u2']);
  });

  it("LMS-only: staff's pick of the launch-only account the key pairs with stands; another pick does not", () => {
    const students = [
      student('u1', { launchOnly: true, name: 'Ada Lovelace' }),
      student('u2', { name: 'Ada Lovelace' }),
    ];
    const pairing = new Map([['k1', 'u1']]);
    const [kept] = matchRows(
      input({ lmsOnly: true, rows: [row('k1', 'Ada Lovelace', null, 'u1')], students, pairing })
    );
    expect(kept).toMatchObject({ match: 'confirmed', matchedUserId: 'u1', held: false });
    // Staff's match of the other student, made before the learner launched.
    const [other] = matchRows(
      input({ lmsOnly: true, rows: [row('k1', 'Ada Lovelace', null, 'u2')], students, pairing })
    );
    expect(other).toMatchObject({ match: 'conflict', matchedUserId: null });
  });

  it('LMS-only: another launch-only account matching the name is no conflict', () => {
    const [r] = matchRows(
      input({
        lmsOnly: true,
        rows: [row('k1', 'Ada Lovelace', null)],
        students: [
          student('u1', { launchOnly: true, name: 'Ada Lovelace' }),
          student('u2', { launchOnly: true, name: 'Ada Lovelace' }),
        ],
        pairing: new Map([['k1', 'u1']]),
      })
    );
    expect(r).toMatchObject({ match: 'launch', matchedUserId: 'u1' });
  });

  it('Classmoji accounts: a pairing is the match whatever else matches', () => {
    const [r] = matchRows(
      input({
        lmsOnly: false,
        rows: [row('k1', 'Ada Lovelace', 'ada@school.test')],
        students: [
          student('u1', { launchOnly: true }),
          student('u2', { email: 'ada@school.test', name: 'Ada Lovelace' }),
        ],
        pairing: new Map([['k1', 'u1']]),
      })
    );
    expect(r).toMatchObject({ match: 'launch', matchedUserId: 'u1' });
  });

  it('a verified email with agreeing names is proposed; differing names a conflict', () => {
    const results = matchRows(
      input({
        rows: [
          row('k1', 'Ada Lovelace', 'ADA@school.test'),
          row('k2', 'Grace H', 'grace@school.test'),
        ],
        students: [
          student('u1', { email: 'ada@school.test', name: 'Lovelace Ada' }),
          student('u2', { email: 'grace@school.test', name: 'Grace Hopper' }),
        ],
      })
    );
    expect(results[0]).toMatchObject({ match: 'proposed', proposedUserId: 'u1', flagged: false });
    expect(results[1]).toMatchObject({ match: 'conflict', candidateUserIds: ['u2'] });
  });

  it('an unverified email, a launch-only holder, or no email proposes nothing', () => {
    const results = matchRows(
      input({
        rows: [
          row('k1', 'Ada Lovelace', 'ada@school.test'),
          row('k2', 'Grace Hopper', 'grace@school.test'),
          row('k3', 'Alan Turing', null),
        ],
        students: [
          student('u1', { email: 'ada@school.test', name: 'Ada Lovelace', verified: false }),
          student('u2', { email: 'grace@school.test', name: 'Grace Hopper', launchOnly: true }),
          student('u3', { name: 'Alan Turing' }),
        ],
      })
    );
    expect(results.map(r => r.match)).toEqual(['none', 'none', 'none']);
  });

  it('a proposal is flagged when its student launched in this course as another LMS user', () => {
    const [r] = matchRows(
      input({
        rows: [row('k1', 'Ada Lovelace', 'ada@school.test')],
        students: [student('u1', { email: 'ada@school.test', name: 'Ada Lovelace' })],
        courseKeyOf: new Map([['u1', 'k-other']]),
      })
    );
    expect(r).toMatchObject({ match: 'proposed', flagged: true });
  });

  it('no student is proposed for two rows, nor while matched by another', () => {
    const results = matchRows(
      input({
        rows: [
          row('k1', 'Ada Lovelace', 'ada@school.test'),
          row('k2', 'Ada Lovelace', 'ada@school.test'),
          row('k3', 'Grace Hopper', 'grace@school.test'),
          row('k4', 'Grace Hopper', null),
        ],
        students: [
          student('u1', { email: 'ada@school.test', name: 'Ada Lovelace' }),
          student('u2', { email: 'grace@school.test', name: 'Grace Hopper' }),
        ],
        pairing: new Map([['k4', 'u2']]),
      })
    );
    expect(results.map(r => r.match)).toEqual(['conflict', 'conflict', 'conflict', 'launch']);
  });

  it("a launch beats staff's match: the row whose LMS user launched is that student's", () => {
    const [r] = matchRows(
      input({
        rows: [row('k1', 'Ada', null, 'u1')],
        students: [student('u1'), student('u2')],
        pairing: new Map([['k1', 'u2']]),
      })
    );
    expect(r).toMatchObject({
      match: 'launch',
      matchedUserId: 'u2',
      held: false,
    });
  });

  it("staff's match is set aside once its user is no longer a STUDENT here: a held conflict", () => {
    const [r] = matchRows(
      input({
        rows: [row('k1', 'Ada', null, 'gone')],
        students: [student('u1')],
      })
    );
    expect(r).toMatchObject({
      match: 'conflict',
      matchedUserId: null,
      candidateUserIds: ['gone'],
      held: true,
    });
  });

  it("a launch beats staff's match: launch-paired on one row, the confirmed row is a conflict", () => {
    const results = matchRows(
      input({
        rows: [row('k1', 'Ada', null, 'u1'), row('k2', 'Ada', null)],
        students: [student('u1')],
        pairing: new Map([['k2', 'u1']]),
      })
    );
    expect(results[0]).toMatchObject({
      match: 'conflict',
      matchedUserId: null,
      candidateUserIds: ['u1'],
      held: true,
    });
    expect(results[1]).toMatchObject({ match: 'launch', matchedUserId: 'u1' });
  });

  it("staff's match is a conflict once its student launched in this course as another LMS user", () => {
    const [r] = matchRows(
      input({
        rows: [row('k1', 'Ada', null, 'u1')],
        students: [student('u1')],
        courseKeyOf: new Map([['u1', 'k9']]),
      })
    );
    expect(r).toMatchObject({
      match: 'conflict',
      matchedUserId: null,
      held: true,
    });
  });

  it('a held conflict stays one, with its candidates, until staff resolve it', () => {
    const [r] = matchRows(
      input({
        rows: [
          {
            ...row('k1', 'Name u1', 'u1@school.test'),
            heldCandidateIds: ['u1'],
          },
        ],
        students: [student('u1')],
      })
    );
    expect(r).toMatchObject({
      match: 'conflict',
      candidateUserIds: ['u1'],
      held: true,
    });
  });

  it("staff's confirmed match is kept while its student is here and launched as no one else", () => {
    const [r] = matchRows(
      input({
        rows: [row('k1', 'Ada', null, 'u1')],
        students: [student('u1')],
        courseKeyOf: new Map([['u1', 'k1']]),
      })
    );
    expect(r).toMatchObject({
      match: 'confirmed',
      matchedUserId: 'u1',
      held: false,
    });
  });
});

describe('namesAgree', () => {
  it('same words in any order, without accents, case or punctuation', () => {
    expect(namesAgree('José  Álvarez', 'alvarez, jose')).toBe(true);
    expect(namesAgree('Ada Lovelace', 'Ada King Lovelace')).toBe(false);
    expect(namesAgree('', '')).toBe(false);
    expect(namesAgree(null, 'Ada')).toBe(false);
  });
});

// ─── Link headers ────────────────────────────────────────────────────────────

describe('nextLink', () => {
  it('reads rel="next" among other links', () => {
    expect(
      nextLink(
        '<https://lms.test/a?page=1>; rel="current", <https://lms.test/a?page=2>; rel="next"'
      )
    ).toBe('https://lms.test/a?page=2');
    expect(nextLink('<https://lms.test/a?page=2>; rel=next')).toBe('https://lms.test/a?page=2');
    expect(nextLink('<https://lms.test/a?page=1>; rel="prev first"')).toBeNull();
    expect(nextLink(undefined)).toBeNull();
  });
});

// ─── The fake LMS ────────────────────────────────────────────────────────────

const LMS = 'https://lms.example.com';
const TOKEN_URL = `${LMS}/login/oauth2/token`;
const INSTALL = { id: 'install-gb', client_id: 'client-gb', token_url: TOKEN_URL, stamp: 1 };
const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const keyDb = {
  ltiToolKey: {
    findMany: vi.fn(async () => [
      {
        kid: 'kid-gb',
        private_key: sealPrivateJwk(privateKey.export({ format: 'jwk' }) as ToolKeyJwk),
      },
    ]),
    updateMany: vi.fn(async () => ({ count: 0 })),
  },
} as never;

type Answer = {
  status: number;
  body?: unknown;
  headers?: Record<string, string>;
};
interface Seen {
  url: string;
  method: string;
  headers: Record<string, string>;
  body?: string;
}

function fakeLms(answer: (req: Seen) => Answer) {
  const requests: Seen[] = [];
  const scopes: string[] = [];
  const seams: AgsFetchSeams = {
    resolveAll: async () => [{ address: '93.184.216.34', family: 4 }],
    send: async (url, _pinned, init) => {
      const req = {
        url: url.toString(),
        method: init.method,
        headers: init.headers,
        body: init.body,
      };
      let a: Answer;
      if (req.url === TOKEN_URL) {
        scopes.push(new URLSearchParams(init.body).get('scope') ?? '');
        a = { status: 200, body: { access_token: `tok-${scopes.length}`, expires_in: 3600 } };
      } else {
        requests.push(req);
        a = answer(req);
      }
      const body = a.body === undefined ? '' : JSON.stringify(a.body);
      return {
        status: a.status,
        headers: a.headers ?? {},
        chunks: (async function* () {
          if (body) yield body;
        })(),
        destroy() {},
      };
    },
  };
  return { seams, requests, scopes };
}

beforeEach(() => clearTokenCache());

// ─── NRPS ────────────────────────────────────────────────────────────────────

describe('readMember', () => {
  it('caps and checks each field', () => {
    expect(
      readMember({ user_id: 'u1', given_name: 'Ada', family_name: 'Lovelace', roles: ['x'] })
    ).toEqual({ lmsUserId: 'u1', name: 'Ada Lovelace', email: null, roles: ['x'], active: true });
    expect(readMember({ user_id: 'u1', email: 'not-an-email', status: 'Inactive' })).toMatchObject({
      email: null,
      active: false,
    });
    expect(readMember({ user_id: 'x'.repeat(256) })).toBeNull();
    expect(readMember({ name: 'No id' })).toBeNull();
    expect(readMember({ user_id: 'u1', name: 'n'.repeat(201) })!.name).toBeNull();
  });

  it('takes control characters out of the text, and reads no id holding one', () => {
    expect(
      readMember({
        user_id: 'u1',
        name: 'Ada\u0000 Love\u001blace\u0085',
        email: 'ada\u0000@school.test',
        roles: ['Learner', 'bad\u0000role'],
      })
    ).toEqual({
      lmsUserId: 'u1',
      name: 'Ada Lovelace',
      email: 'ada@school.test',
      roles: ['Learner'],
      active: true,
    });
    expect(readMember({ user_id: 'u\u00001' })).toBeNull();
  });
});

describe('readMemberships', () => {
  const MEMBERS = `${LMS}/api/lti/courses/7/names_and_roles`;

  it('reads every page with the roster scope and media type, and asks for 200 a page', async () => {
    const { seams, requests, scopes } = fakeLms(req =>
      req.url.includes('page=2')
        ? { status: 200, body: { id: MEMBERS, members: [{ user_id: 'b', roles: ['Learner'] }] } }
        : {
            status: 200,
            body: { id: MEMBERS, members: [{ user_id: 'a', name: 'A', email: 'a@x.test' }] },
            headers: { link: `<${MEMBERS}?page=2>; rel="next"` },
          }
    );
    const { members, complete } = await readMemberships(
      { install: INSTALL, apiOrigin: LMS, membershipsUrl: MEMBERS },
      { db: keyDb, __testOnly: seams }
    );
    expect(complete).toBe(true);
    expect(members.map(m => m.lmsUserId)).toEqual(['a', 'b']);
    expect(new URL(requests[0]!.url).searchParams.get('limit')).toBe('200');
    expect(requests[0]!.headers.accept).toBe(
      'application/vnd.ims.lti-nrps.v2.membershipcontainer+json'
    );
    expect(requests[0]!.headers.authorization).toBe('Bearer tok-1');
    expect(scopes).toEqual([NRPS_SCOPE]);
  });

  it('a member with no user_id, or a page with no members list, makes the read incomplete', async () => {
    const { seams } = fakeLms(() => ({
      status: 200,
      body: { members: [{ user_id: 'a' }, { name: 'no id' }] },
    }));
    const read = await readMemberships(
      { install: INSTALL, apiOrigin: LMS, membershipsUrl: MEMBERS },
      { db: keyDb, __testOnly: seams }
    );
    expect(read).toMatchObject({ complete: false });
    expect(read.members.map(m => m.lmsUserId)).toEqual(['a']);

    const { seams: notAContainer } = fakeLms(() => ({ status: 200, body: { nope: true } }));
    expect(
      (
        await readMemberships(
          { install: INSTALL, apiOrigin: LMS, membershipsUrl: MEMBERS },
          { db: keyDb, __testOnly: notAContainer }
        )
      ).complete
    ).toBe(false);
  });

  it('a next page off the API origin is refused, with no bearer sent there', async () => {
    const { seams, requests } = fakeLms(() => ({
      status: 200,
      body: { members: [] },
      headers: { link: '<https://elsewhere.example.com/m?page=2>; rel="next"' },
    }));
    await expect(
      readMemberships(
        { install: INSTALL, apiOrigin: LMS, membershipsUrl: MEMBERS },
        { db: keyDb, __testOnly: seams }
      )
    ).rejects.toBeInstanceOf(AgsError);
    expect(requests.every(r => new URL(r.url).origin === LMS)).toBe(true);
  });

  it('stops reading at the byte limit, and the read is incomplete', async () => {
    const big = 'x'.repeat(900 * 1024);
    let page = 0;
    const { seams, requests } = fakeLms(() => ({
      status: 200,
      body: {
        members: [{ user_id: `m${++page}`, name: big.slice(0, 10) }],
        pad: big,
      },
      headers: { link: `<${MEMBERS}?page=${page + 1}>; rel="next"` },
    }));
    const read = await readMemberships(
      { install: INSTALL, apiOrigin: LMS, membershipsUrl: MEMBERS },
      { db: keyDb, __testOnly: seams }
    );
    expect(read.complete).toBe(false);
    const pages = requests.filter(r => r.url.startsWith(MEMBERS)).length;
    expect(pages).toBeGreaterThan(1);
    expect(pages).toBeLessThanOrEqual(Math.ceil(ROSTER_READ_MAX_BYTES / (900 * 1024)));
  });

  it('stops reading at the page limit, and the read is incomplete', async () => {
    let page = 0;
    const { seams, requests } = fakeLms(() => ({
      status: 200,
      body: { members: [{ user_id: `p${++page}` }] },
      headers: { link: `<${MEMBERS}?page=${page + 1}>; rel="next"` },
    }));
    const read = await readMemberships(
      { install: INSTALL, apiOrigin: LMS, membershipsUrl: MEMBERS },
      { db: keyDb, __testOnly: seams }
    );
    expect(read.complete).toBe(false);
    expect(requests.filter(r => r.url.startsWith(MEMBERS))).toHaveLength(LTI_PAGE_LIMIT);
    expect(read.members).toHaveLength(LTI_PAGE_LIMIT);
  });

  it('a refused roster read throws a final AgsError; a 5xx a retryable one', async () => {
    const forbidden = fakeLms(() => ({ status: 403 }));
    await expect(
      readMemberships(
        { install: INSTALL, apiOrigin: LMS, membershipsUrl: MEMBERS },
        { db: keyDb, __testOnly: forbidden.seams }
      )
    ).rejects.toMatchObject({ retry: false });
    const down = fakeLms(() => ({ status: 503 }));
    await expect(
      readMemberships(
        { install: INSTALL, apiOrigin: LMS, membershipsUrl: MEMBERS },
        { db: keyDb, __testOnly: down.seams }
      )
    ).rejects.toMatchObject({ retry: true });
  });
});

// ─── Line items ──────────────────────────────────────────────────────────────

describe('lineItemExists', () => {
  const ITEM = `${LMS}/api/lti/courses/7/line_items/3`;
  const ask = (seams: AgsFetchSeams) =>
    lineItemExists(
      { install: INSTALL, apiOrigin: LMS, lineitemUrl: ITEM },
      { db: keyDb, __testOnly: seams }
    );

  it('reads the line item: there, or a 404; anything else throws', async () => {
    const there = fakeLms(() => ({ status: 200, body: { id: ITEM } }));
    expect(await ask(there.seams)).toBe(true);
    expect(there.requests.find(r => r.url === ITEM)!.headers.accept).toBe(
      'application/vnd.ims.lis.v2.lineitem+json'
    );
    // The read-only line-item scope: the read changes nothing.
    expect(there.scopes).toEqual([AGS_LINEITEM_READ_SCOPE]);
    expect(await ask(fakeLms(() => ({ status: 404 })).seams)).toBe(false);
    await expect(ask(fakeLms(() => ({ status: 403 })).seams)).rejects.toMatchObject({
      retry: false,
    });
    await expect(ask(fakeLms(() => ({ status: 503 })).seams)).rejects.toMatchObject({
      retry: true,
    });
  });

  it("gradebook sync's recheck reads with the full line-item scope it already holds", async () => {
    clearTokenCache();
    const there = fakeLms(() => ({ status: 200, body: { id: ITEM } }));
    expect(
      await lineItemExists(
        { install: INSTALL, apiOrigin: LMS, lineitemUrl: ITEM },
        { db: keyDb, scope: AGS_LINEITEM_SCOPE, __testOnly: there.seams }
      )
    ).toBe(true);
    expect(there.scopes).toEqual([AGS_LINEITEM_SCOPE]);
  });

  it('a token refused for a scope the install was not granted throws: never read as gone', async () => {
    clearTokenCache();
    const asked: string[] = [];
    const seams: AgsFetchSeams = {
      resolveAll: async () => [{ address: '93.184.216.34', family: 4 }],
      send: async (url, _pinned, init) => {
        const answer = (status: number, body?: unknown) => ({
          status,
          headers: {},
          chunks: (async function* () {
            if (body !== undefined) yield JSON.stringify(body);
          })(),
          destroy() {},
        });
        if (url.toString() === TOKEN_URL) {
          asked.push(new URLSearchParams(init.body).get('scope') ?? '');
          return answer(400, { error: 'invalid_scope' });
        }
        return answer(404);
      },
    };
    await expect(ask(seams)).rejects.toBeInstanceOf(AgsError);
    expect(asked).toEqual([AGS_LINEITEM_READ_SCOPE]);
  });
});

describe('line items', () => {
  const ITEMS = `${LMS}/api/lti/courses/7/line_items`;
  const ids = {
    install: INSTALL,
    apiOrigin: LMS,
    lineitemsUrl: ITEMS,
    resourceId: 'asg-1',
    tag: 'classmoji',
  };

  it('finds the item by resource_id and tag, checking each answer and its origin', async () => {
    const { seams, requests, scopes } = fakeLms(() => ({
      status: 200,
      body: [
        { id: `${ITEMS}/1`, resourceId: 'asg-1', tag: 'other' },
        { id: 'https://elsewhere.example.com/2', resourceId: 'asg-1', tag: 'classmoji' },
        { id: `${ITEMS}/3`, resourceId: 'asg-1', tag: 'classmoji' },
      ],
    }));
    expect(await findLineItem(ids, { db: keyDb, __testOnly: seams })).toBe(`${ITEMS}/3`);
    expect(requests.filter(r => r.url.startsWith(ITEMS))).toHaveLength(1);
    const asked = new URL(requests[0]!.url).searchParams;
    expect(asked.get('resource_id')).toBe('asg-1');
    expect(asked.get('tag')).toBe('classmoji');
    expect(requests[0]!.headers.accept).toBe('application/vnd.ims.lis.v2.lineitemcontainer+json');
    expect(scopes).toEqual([AGS_LINEITEM_SCOPE]);
  });

  it('answers null when no item matches', async () => {
    const { seams } = fakeLms(() => ({ status: 200, body: [] }));
    expect(await findLineItem(ids, { db: keyDb, __testOnly: seams })).toBeNull();
  });

  it('refuses an item found only off the API origin, so no second column is made', async () => {
    const { seams } = fakeLms(() => ({
      status: 200,
      body: [{ id: 'https://elsewhere.example.com/2', resourceId: 'asg-1', tag: 'classmoji' }],
    }));
    await expect(findLineItem(ids, { db: keyDb, __testOnly: seams })).rejects.toMatchObject({
      code: 'lineitem_off_origin',
      retry: false,
    });
  });

  it('makes an item with resourceId, tag, a label and a maximum of 100', async () => {
    const { seams, requests } = fakeLms(() => ({
      status: 201,
      body: { id: `${ITEMS}/9`, resourceId: 'asg-1', tag: 'classmoji' },
    }));
    expect(
      await createLineItem({ ...ids, label: '  Lab 1  ' }, { db: keyDb, __testOnly: seams })
    ).toBe(`${ITEMS}/9`);
    expect(requests[0]!.method).toBe('POST');
    expect(requests[0]!.headers['content-type']).toBe('application/vnd.ims.lis.v2.lineitem+json');
    expect(JSON.parse(requests[0]!.body!)).toEqual({
      scoreMaximum: 100,
      label: 'Lab 1',
      resourceId: 'asg-1',
      tag: 'classmoji',
    });
  });

  it('a blank label is sent as "Assignment"', async () => {
    const { seams, requests } = fakeLms(() => ({ status: 201, body: { id: `${ITEMS}/9` } }));
    await createLineItem({ ...ids, label: '   ' }, { db: keyDb, __testOnly: seams });
    expect(JSON.parse(requests[0]!.body!).label).toBe('Assignment');
  });

  it('an item answered off the API origin is refused, not retried', async () => {
    const { seams } = fakeLms(() => ({
      status: 201,
      body: { id: 'https://elsewhere.example.com/9' },
    }));
    await expect(
      createLineItem({ ...ids, label: 'Lab' }, { db: keyDb, __testOnly: seams })
    ).rejects.toMatchObject({ code: 'lineitem_off_origin', retry: false });
  });
});
