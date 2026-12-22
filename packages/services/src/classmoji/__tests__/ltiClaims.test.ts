/**
 * Reading a verified launch (`readLaunchClaims`): each claim check failing on
 * its own, the `product_family_code` matrix, roles matched as whole URIs only,
 * the Canvas act-as field, the tenant and the course key; the time they were
 * verified, and how long claims carried forward lead anywhere. Pure: no
 * database.
 */

import { describe, expect, it, vi } from 'vitest';
import {
  askAnswered,
  CANVAS_MASQUERADING_UNEXPANDED,
  CLAIM,
  LAUNCH_CLAIMS_MAX_AGE_MS,
  courseKeyFor,
  launchClaimsFresh,
  launchDisplayName,
  linkIdentityRefusal,
  linkAskFor,
  lmsIdentity,
  loginNamesUser,
  isLearnerLaunch,
  isPrincipalInstructor,
  productFamilyMatches,
  readLaunchClaims,
  readRoles,
} from '../ltiClaims.ts';

const LAUNCH_URL = 'https://app.example.test/lti/launch';
const CLIENT_ID = 'client-1';
const MEMBERSHIP = 'http://purl.imsglobal.org/vocab/lis/v2/membership#';
const TEST_USER = 'http://purl.imsglobal.org/vocab/lti/system/person#TestUser';
const TA = 'http://purl.imsglobal.org/vocab/lis/v2/membership/Instructor#TeachingAssistant';

type Kind = 'canvas' | 'coursera' | 'other';
const platform = (kind: Kind, multi_tenant = false) => ({ id: 'p1', kind, multi_tenant });
const FAMILY: Record<Kind, string | undefined> = {
  canvas: 'canvas',
  coursera: 'Coursera',
  other: undefined,
};

/** A payload that passes every check for `kind`; `override` replaces or deletes (undefined) claims. */
function payload(kind: Kind, override: Record<string, unknown> = {}) {
  const base: Record<string, unknown> = {
    sub: 'sub-1',
    name: 'Ada',
    email: 'ada@lms.example',
    [CLAIM.messageType]: 'LtiResourceLinkRequest',
    [CLAIM.version]: '1.3.0',
    [CLAIM.targetLinkUri]: LAUNCH_URL,
    [CLAIM.deploymentId]: 'dep-1',
    [CLAIM.context]: { id: 'course-1', title: 'Course' },
    [CLAIM.roles]: [`${MEMBERSHIP}Learner`],
    [CLAIM.toolPlatform]: FAMILY[kind] ? { product_family_code: FAMILY[kind] } : {},
    [CLAIM.launchPresentation]: { return_url: 'https://school.instructure.com/courses/1' },
    [CLAIM.custom]: kind === 'canvas' ? { masquerading_user: CANVAS_MASQUERADING_UNEXPANDED } : {},
  };
  for (const [key, value] of Object.entries(override)) {
    if (value === undefined) delete base[key];
    else base[key] = value;
  }
  return base;
}

const STAMP = 1_765_000_000_000;

const read = (kind: Kind, override?: Record<string, unknown>, multiTenant = false) =>
  readLaunchClaims(payload(kind, override), platform(kind, multiTenant), {
    clientId: CLIENT_ID,
    launchUrl: LAUNCH_URL,
    platformStamp: STAMP,
  });

describe('readLaunchClaims: each check failing on its own', () => {
  it('passes a complete launch on each kind of platform', () => {
    for (const kind of ['canvas', 'coursera', 'other'] as const) {
      const claims = read(kind);
      expect(claims).not.toHaveProperty('refused');
    }
  });

  it.each([
    ['message type', { [CLAIM.messageType]: 'LtiDeepLinkingRequest' }, 'bad_message'],
    ['missing message type', { [CLAIM.messageType]: undefined }, 'bad_message'],
    ['version', { [CLAIM.version]: '1.1' }, 'bad_version'],
    ['missing version', { [CLAIM.version]: undefined }, 'bad_version'],
    ['target link URI', { [CLAIM.targetLinkUri]: 'https://evil.example/lti/launch' }, 'bad_target'],
    ['target link URI with a query', { [CLAIM.targetLinkUri]: `${LAUNCH_URL}?x=1` }, 'bad_target'],
    ['missing sub', { sub: undefined }, 'no_sub'],
    ['empty sub', { sub: '' }, 'no_sub'],
    ['missing context', { [CLAIM.context]: undefined }, 'no_context'],
    ['context without id', { [CLAIM.context]: { title: 'x' } }, 'no_context'],
    ['missing deployment', { [CLAIM.deploymentId]: undefined }, 'no_deployment'],
  ] as const)('refuses a bad %s', (_label, override, refused) => {
    for (const kind of ['canvas', 'coursera', 'other'] as const) {
      expect(read(kind, override as Record<string, unknown>)).toEqual({ refused });
    }
  });

  it('refuses a multi-tenant launch with no tenant, never reading Origin or Referer', () => {
    expect(read('canvas', { [CLAIM.launchPresentation]: undefined }, true)).toEqual({
      refused: 'no_tenant',
    });
    // An http return URL is no tenant either.
    expect(
      read('canvas', { [CLAIM.launchPresentation]: { return_url: 'http://x.example/' } }, true)
    ).toEqual({ refused: 'no_tenant' });
    const canvas = read('canvas', {}, true);
    expect(canvas).toMatchObject({ tenant: 'school.instructure.com' });
    // Elsewhere the tenant is the platform's guid.
    expect(read('other', {}, true)).toEqual({ refused: 'no_tenant' });
    expect(read('other', { [CLAIM.toolPlatform]: { guid: 'g-1' } }, true)).toMatchObject({
      tenant: 'g-1',
    });
  });

  it('caps every carried field that is not a key', () => {
    const long = 'x'.repeat(5000);
    const claims = read('other', {
      name: long,
      email: long,
      [CLAIM.context]: { id: 'course-1', title: long },
      [CLAIM.custom]: { page: long },
    });
    if ('refused' in claims) throw new Error('refused');
    expect(claims.name).toHaveLength(200);
    expect(claims.email).toHaveLength(320);
    expect(claims.contextTitle).toHaveLength(200);
    expect(claims.custom.page).toHaveLength(255);
  });

  // MUTATION: cut a key to 255 characters instead of refusing it → two LMS
  // users (or courses) sharing their first 255 characters become one.
  it('refuses a key past 255 characters rather than cutting it', () => {
    const long = 'x'.repeat(256);
    const exact = 'x'.repeat(255);
    for (const kind of ['canvas', 'coursera', 'other'] as const) {
      expect(read(kind, { sub: long })).toEqual({ refused: 'key_too_long' });
      expect(read(kind, { [CLAIM.context]: { id: long } })).toEqual({ refused: 'key_too_long' });
      expect(read(kind, { [CLAIM.deploymentId]: long })).toEqual({ refused: 'key_too_long' });
      expect(read(kind, { [CLAIM.resourceLink]: { id: long } })).toEqual({
        refused: 'key_too_long',
      });
      expect(read(kind, { sub: exact })).toMatchObject({ sub: exact });
      expect(read(kind, { [CLAIM.resourceLink]: { id: exact } })).toMatchObject({
        resourceLinkId: exact,
      });
    }
    expect(read('other', { [CLAIM.toolPlatform]: { guid: long } }, true)).toEqual({
      refused: 'key_too_long',
    });
  });
});

describe('the grade service line item', () => {
  const AGS = 'https://purl.imsglobal.org/spec/lti-ags/claim/endpoint';
  const SCORE = 'https://purl.imsglobal.org/spec/lti-ags/scope/score';
  const lineitem = (url: string, scope = [SCORE]) => {
    const claims = read('other', { [AGS]: { scope, lineitem: url } });
    if ('refused' in claims) throw new Error('refused');
    return claims.agsLineitem;
  };

  it('is read with the score scope only', () => {
    expect(lineitem('https://lms.example/li/1')).toBe('https://lms.example/li/1');
    expect(lineitem('https://lms.example/li/1', ['other'])).toBeNull();
  });

  it('is refused, never cut, when longer than 2048 characters', () => {
    const url = `https://lms.example/li/${'x'.repeat(2048)}`;
    expect(lineitem(url)).toBeNull();
  });
});

describe('product_family_code', () => {
  const family = (code: unknown) =>
    code === undefined ? {} : { [CLAIM.toolPlatform]: { product_family_code: code } };

  it('refuses a Coursera launch on a canvas platform and a Canvas launch on a coursera one', () => {
    expect(read('canvas', family('Coursera'))).toEqual({ refused: 'product_family' });
    expect(read('coursera', family('canvas'))).toEqual({ refused: 'product_family' });
  });

  it('refuses either on an other platform', () => {
    expect(read('other', family('canvas'))).toEqual({ refused: 'product_family' });
    expect(read('other', family('Coursera'))).toEqual({ refused: 'product_family' });
    expect(read('other', family('coursera'))).toEqual({ refused: 'product_family' });
    expect(read('other', family(' Canvas '))).toEqual({ refused: 'product_family' });
  });

  it('refuses a missing claim on canvas or coursera', () => {
    expect(read('canvas', { [CLAIM.toolPlatform]: undefined })).toEqual({
      refused: 'product_family',
    });
    expect(read('coursera', { [CLAIM.toolPlatform]: {} })).toEqual({ refused: 'product_family' });
  });

  it('passes an other launch without the claim, or with another family', () => {
    expect(read('other', { [CLAIM.toolPlatform]: undefined })).not.toHaveProperty('refused');
    expect(read('other', family('moodle'))).not.toHaveProperty('refused');
  });

  it('matches exactly on canvas and coursera', () => {
    expect(productFamilyMatches('canvas', 'canvas')).toBe(true);
    expect(productFamilyMatches('canvas', 'Canvas')).toBe(false);
    expect(productFamilyMatches('coursera', 'Coursera')).toBe(true);
    expect(productFamilyMatches('coursera', 'coursera')).toBe(false);
    expect(productFamilyMatches('other', 42)).toBe(false);
  });
});

describe('roles', () => {
  it('match whole URIs and LTI short forms', () => {
    expect(readRoles([`${MEMBERSHIP}Instructor`]).context).toEqual(['Instructor']);
    expect(readRoles(['Learner']).context).toEqual(['Learner']);
    expect(readRoles([TA])).toMatchObject({ context: [], teachingAssistant: true });
    expect(readRoles([TEST_USER])).toMatchObject({ context: [], testUser: true });
  });

  it('never count institution or system roles as context roles', () => {
    const roles = readRoles([
      'http://purl.imsglobal.org/vocab/lis/v2/institution/person#Administrator',
      'http://purl.imsglobal.org/vocab/lis/v2/institution/person#Student',
      'http://purl.imsglobal.org/vocab/lis/v2/institution/person#Instructor',
      'http://purl.imsglobal.org/vocab/lis/v2/system/person#User',
      'http://purl.imsglobal.org/vocab/lis/v2/system/person#Administrator',
    ]);
    expect(roles).toEqual({
      context: [],
      teachingAssistant: false,
      instructorSubRole: false,
      testUser: false,
    });
  });

  it('fail a suffix match', () => {
    const roles = readRoles([
      'https://evil.example/vocab/lis/v2/membership#Instructor',
      'urn:lti:role:ims/lis/Instructor',
      `${MEMBERSHIP}InstructorX`,
      `x${MEMBERSHIP}Administrator`,
      `${MEMBERSHIP}Learner `,
      'Instructor#Learner',
      'evil#TestUser',
      'https://evil.example/membership/Instructor#TeachingAssistant',
      'https://evil.example/vocab/lis/v2/membership/Instructor#Grader',
      'http://purl.imsglobal.org/vocab/lis/v2/membership/Instructor#',
      'Instructor#Grader',
    ]);
    expect(roles).toEqual({
      context: [],
      teachingAssistant: false,
      instructorSubRole: false,
      testUser: false,
    });
  });

  it('a Learner launch has #Learner and no other context role or the TA sub-role', () => {
    expect(isLearnerLaunch(readRoles([`${MEMBERSHIP}Learner`]))).toBe(true);
    expect(isLearnerLaunch(readRoles([`${MEMBERSHIP}Learner`, TEST_USER]))).toBe(true);
    expect(isLearnerLaunch(readRoles([`${MEMBERSHIP}Learner`, `${MEMBERSHIP}Mentor`]))).toBe(false);
    expect(isLearnerLaunch(readRoles([`${MEMBERSHIP}Learner`, TA]))).toBe(false);
    // An institution admin who is a learner in the course is still a learner.
    expect(
      isLearnerLaunch(
        readRoles([
          `${MEMBERSHIP}Learner`,
          'http://purl.imsglobal.org/vocab/lis/v2/institution/person#Administrator',
        ])
      )
    ).toBe(true);
    expect(isLearnerLaunch(readRoles([]))).toBe(false);
  });

  // MUTATION: exclude only the TeachingAssistant sub-role → a Grader proves an install.
  it('a principal instructor has Instructor or Administrator and no Instructor sub-role', () => {
    expect(isPrincipalInstructor(readRoles([`${MEMBERSHIP}Instructor`]))).toBe(true);
    expect(isPrincipalInstructor(readRoles([`${MEMBERSHIP}Administrator`]))).toBe(true);
    expect(isPrincipalInstructor(readRoles([`${MEMBERSHIP}Instructor`, TA]))).toBe(false);
    for (const sub of ['Grader', 'Guest', 'Lecturer', 'PrimaryInstructor', 'ExternalInstructor']) {
      const role = `http://purl.imsglobal.org/vocab/lis/v2/membership/Instructor#${sub}`;
      expect(readRoles([role])).toMatchObject({
        instructorSubRole: true,
        teachingAssistant: false,
      });
      expect(isPrincipalInstructor(readRoles([`${MEMBERSHIP}Instructor`, role]))).toBe(false);
      expect(isPrincipalInstructor(readRoles([`${MEMBERSHIP}Administrator`, role]))).toBe(false);
      // A Learner holding an Instructor sub-role is no Learner launch.
      expect(isLearnerLaunch(readRoles([`${MEMBERSHIP}Learner`, role]))).toBe(false);
    }
    expect(isPrincipalInstructor(readRoles([`${MEMBERSHIP}ContentDeveloper`]))).toBe(false);
    expect(
      isPrincipalInstructor(
        readRoles(['http://purl.imsglobal.org/vocab/lis/v2/institution/person#Administrator'])
      )
    ).toBe(false);
  });
});

// MUTATION: drop the course-role check from readLaunchClaims → these launches pass; this fails.
describe('a launch with no course role', () => {
  const SYSTEM_USER = 'http://purl.imsglobal.org/vocab/lis/v2/system/person#User';
  const ADMIN = 'http://purl.imsglobal.org/vocab/lis/v2/institution/person#Administrator';

  // Canvas launches a concluded enrollment with only a system role: no course role at all.
  it('is refused under its own code, on every kind of platform', () => {
    for (const kind of ['canvas', 'coursera', 'other'] as const) {
      expect(read(kind, { [CLAIM.roles]: [SYSTEM_USER] })).toEqual({ refused: 'no_course_role' });
      expect(read(kind, { [CLAIM.roles]: [] })).toEqual({ refused: 'no_course_role' });
      expect(read(kind, { [CLAIM.roles]: undefined })).toEqual({ refused: 'no_course_role' });
      expect(read(kind, { [CLAIM.roles]: [ADMIN, TEST_USER] })).toEqual({
        refused: 'no_course_role',
      });
    }
  });

  it('passes any course role, and an Instructor sub-role alone', () => {
    for (const roles of [
      [`${MEMBERSHIP}Learner`, SYSTEM_USER],
      [`${MEMBERSHIP}Learner`, TEST_USER],
      [`${MEMBERSHIP}Instructor`],
      [`${MEMBERSHIP}Mentor`],
      ['http://purl.imsglobal.org/vocab/lis/v2/membership/Instructor#TeachingAssistant'],
    ]) {
      expect(read('canvas', { [CLAIM.roles]: roles })).not.toHaveProperty('refused');
    }
  });

  // An admin acting as such a learner: the act-as notice says what to do.
  it('leaves a Canvas act-as launch its own code', () => {
    expect(
      read('canvas', {
        [CLAIM.roles]: [SYSTEM_USER],
        [CLAIM.custom]: { masquerading_user: '12345' },
      })
    ).toEqual({ refused: 'act_as' });
  });
});

describe('Canvas act-as', () => {
  const custom = (value: unknown) => ({
    [CLAIM.custom]: value === undefined ? {} : { masquerading_user: value },
  });

  // A tool set up without the field is not someone acting: its own code, so
  // the notice never tells them to stop acting.
  it('refuses a Canvas launch without the field, as a field missing', () => {
    expect(read('canvas', custom(undefined))).toEqual({ refused: 'no_act_as_field' });
    expect(read('canvas', { [CLAIM.custom]: undefined })).toEqual({ refused: 'no_act_as_field' });
    expect(read('canvas', custom(12345))).toEqual({ refused: 'no_act_as_field' });
  });

  it('refuses an act-as launch (the field expanded) by anyone but the test student', () => {
    expect(read('canvas', custom('12345'))).toEqual({ refused: 'act_as' });
    expect(
      read('canvas', {
        ...custom('12345'),
        [CLAIM.roles]: [`${MEMBERSHIP}Instructor`, TEST_USER],
      })
    ).toEqual({ refused: 'act_as' });
    expect(read('canvas', { ...custom(''), [CLAIM.roles]: [`${MEMBERSHIP}Learner`] })).toEqual({
      refused: 'act_as',
    });
  });

  it('a TestUser Learner launch with the expanded field carries it as the acting id', () => {
    const claims = read('canvas', {
      ...custom('12345'),
      [CLAIM.roles]: [`${MEMBERSHIP}Learner`, TEST_USER],
    });
    expect(claims).toMatchObject({ actingId: '12345', roles: { testUser: true } });
    // Unexpanded: no one is acting.
    expect(read('canvas')).toMatchObject({ actingId: null });
  });

  it('is not read on other kinds of platform', () => {
    expect(read('coursera', custom('12345'))).toMatchObject({ actingId: null });
    expect(read('other', custom(undefined))).toMatchObject({ actingId: null });
  });
});

describe('the course key', () => {
  it('is context.id, except the course id of a Coursera session context', () => {
    expect(courseKeyFor('canvas', 'ondemand~abc!~xyz')).toBe('ondemand~abc!~xyz');
    expect(courseKeyFor('coursera', 'ondemand~abc!~xyz')).toBe('abc');
    expect(courseKeyFor('coursera', 'plain-id')).toBe('plain-id');
    expect(read('coursera', { [CLAIM.context]: { id: 'ondemand~c1!~s9' } })).toMatchObject({
      contextId: 'ondemand~c1!~s9',
      courseKey: 'c1',
    });
  });
});

describe('the age of verified claims', () => {
  it('stamps the claims with the time they were read', () => {
    vi.useFakeTimers({ now: 1_765_000_123_000 });
    try {
      expect(read('canvas')).toMatchObject({ verifiedAt: 1_765_000_123_000 });
    } finally {
      vi.useRealTimers();
    }
  });

  it('leads anywhere for the longest chain of launch states, and no longer', async () => {
    const { STATE_TTL_MS, TICKET_TTL_MS } = await import('../ltiLaunch.service.ts');
    const { LINK_STATE_TTL_MS } = await import('../ltiLink.service.ts');
    // The launch's ticket and frame check, a handoff to a new tab and its
    // ticket, then a Join, the link screen, the staff landing and a Join again.
    const chain =
      2 * TICKET_TTL_MS + STATE_TTL_MS + TICKET_TTL_MS + 3 * STATE_TTL_MS + LINK_STATE_TTL_MS;
    expect(chain).toBe(76 * 60 * 1000);
    expect(LAUNCH_CLAIMS_MAX_AGE_MS).toBeGreaterThanOrEqual(chain);
    expect(LAUNCH_CLAIMS_MAX_AGE_MS).toBeLessThanOrEqual(2 * chain);
    const now = 1_765_000_000_000;
    expect(launchClaimsFresh({ verifiedAt: now }, now)).toBe(true);
    expect(launchClaimsFresh({ verifiedAt: now - LAUNCH_CLAIMS_MAX_AGE_MS }, now)).toBe(true);
    expect(launchClaimsFresh({ verifiedAt: now - LAUNCH_CLAIMS_MAX_AGE_MS - 1 }, now)).toBe(false);
    // No time (claims stored before they carried one).
    expect(launchClaimsFresh({}, now)).toBe(false);
    expect(launchClaimsFresh({ verifiedAt: '1' }, now)).toBe(false);
    // Another server's clock a little ahead.
    expect(launchClaimsFresh({ verifiedAt: now + 2_000 }, now)).toBe(true);
  });
});

describe('the name "Continue as …?" shows (launchDisplayName)', () => {
  it('is the token’s name, else its given and family name, else none', () => {
    expect(launchDisplayName({ name: 'Ada Lovelace', given_name: 'A', family_name: 'L' })).toBe(
      'Ada Lovelace'
    );
    expect(launchDisplayName({ given_name: 'Ada', family_name: 'Lovelace' })).toBe('Ada Lovelace');
    expect(launchDisplayName({ name: '  ', given_name: 'Ada' })).toBe('Ada');
    expect(launchDisplayName({ family_name: 'Lovelace' })).toBe('Lovelace');
    expect(launchDisplayName({ name: 42, email: 'ada@lms.example' })).toBeNull();
    expect(launchDisplayName({})).toBeNull();
    expect(launchDisplayName({ name: ' \u200D\u00AD\u200C ', given_name: 'Ada' })).toBe('Ada');
    expect(launchDisplayName({ name: '\u200D', family_name: '\u00AD' })).toBeNull();
  });

  it('cuts what it shows to 80 characters, by character, ending "…"', () => {
    const cut = launchDisplayName({ name: 'x'.repeat(500) })!;
    expect(cut).toBe(`${'x'.repeat(79)}…`);
    expect(
      Array.from(launchDisplayName({ given_name: 'g'.repeat(60), family_name: 'f'.repeat(60) })!)
    ).toHaveLength(80);
    expect(launchDisplayName({ name: 'y'.repeat(80) })).toBe('y'.repeat(80));
    // A character outside the basic plane counts once and is never split.
    const astral = launchDisplayName({ name: '😀'.repeat(100) })!;
    expect(Array.from(astral)).toHaveLength(80);
    expect(astral).toBe(`${'😀'.repeat(79)}…`);
  });

  it('removes bidi controls, zero-width spaces and controls outright, and folds white space', () => {
    const bidi = [
      '\u061C',
      '\u200E',
      '\u200F',
      '\u202A',
      '\u202B',
      '\u202C',
      '\u202D',
      '\u202E',
      '\u2066',
      '\u2067',
      '\u2068',
      '\u2069',
    ];
    for (const mark of bidi) {
      expect(launchDisplayName({ name: `Ada ${mark}Love${mark}lace` })).toBe('Ada Lovelace');
    }
    // Removed, never made a space: the word stays whole.
    expect(launchDisplayName({ name: 'Ada Love\u200Blace\uFEFF\u2060' })).toBe('Ada Lovelace');
    expect(launchDisplayName({ name: 'Ada\n\tLove\u0000\u001F\u007Flace\u0085' })).toBe(
      'Ada Lovelace'
    );
    expect(launchDisplayName({ name: '\u202E\u200B ', given_name: 'Ada' })).toBe('Ada');
    expect(
      launchDisplayName({ name: '\u202E', given_name: '\u2066', family_name: '\u200F' })
    ).toBeNull();
    // A real right-to-left name is kept as written.
    expect(launchDisplayName({ name: 'نور الهدى' })).toBe('نور الهدى');
  });

  it('keeps the joiners and the soft hyphen real names are spelled with', () => {
    // A Persian name with a zero-width non-joiner.
    expect(launchDisplayName({ name: 'محمد\u200Cزاده' })).toBe('محمد\u200Cزاده');
    // An emoji sequence joined by ZWJ, and a Devanagari conjunct with one.
    expect(launchDisplayName({ name: 'Ada 👩\u200D💻' })).toBe('Ada 👩\u200D💻');
    expect(launchDisplayName({ name: 'क्\u200Dष' })).toBe('क्\u200Dष');
    // A soft hyphen.
    expect(launchDisplayName({ name: 'Ada Love\u00ADlace' })).toBe('Ada Love\u00ADlace');
  });
});

describe('whose LMS login a launch is', () => {
  const LTI = 'https://purl.imsglobal.org/spec/lti/claim/';
  const isHint = (value: string) => value === 'hint';

  it('the login names the user when every LTI 1.1 id the token carries is its hint, and it carries one', () => {
    const legacy = `${LTI}lti11_legacy_user_id`;
    const lti1p1 = `${LTI}lti1p1`;
    expect(loginNamesUser({ [legacy]: 'hint' }, isHint)).toBe(true);
    expect(loginNamesUser({ [lti1p1]: { user_id: 'hint' } }, isHint)).toBe(true);
    expect(loginNamesUser({ [legacy]: 'hint', [lti1p1]: { user_id: 'hint' } }, isHint)).toBe(true);
    for (const payload of [
      {},
      { [lti1p1]: {} },
      { [legacy]: 'other' },
      { [legacy]: 'hint', [lti1p1]: { user_id: 'other' } },
      { [legacy]: 7 },
      { [legacy]: '' },
    ]) {
      expect(loginNamesUser(payload, isHint)).toBe(false);
    }
  });

  const named = (shownName: string | null, email: string | null = null) =>
    lmsIdentity({ shownName, email });

  it('is the name and the email, either alone, or no one', () => {
    expect(named('Ada', ' ada@x.edu ')).toEqual({ name: 'Ada', email: 'ada@x.edu' });
    expect(named(null, 'ada@x.edu')).toEqual({ name: null, email: 'ada@x.edu' });
    expect(named('Ada')).toEqual({ name: 'Ada', email: null });
    expect(named(null, ' \u200B ')).toBeNull();
    expect(named(null)).toBeNull();
  });

  it('shows no email that is not a plausible address', () => {
    for (const email of [
      'ada@school',
      'ada',
      'a b@school.edu',
      '"ada"@school.edu',
      'ada@x@school.edu',
      'ada\u202E@school.edu',
      `${'a'.repeat(260)}@school.edu`,
    ]) {
      expect(named('Ada', email)).toEqual({ name: 'Ada', email: null });
      expect(named(null, email)).toBeNull();
    }
  });

  const claims = (over: Record<string, unknown> = {}) => ({
    shownName: 'Mal Reed' as string | null,
    email: 'Mal@school.edu' as string | null,
    loginMatches: true,
    ...over,
  });

  it('may link by a name, or by an email alone when the login names the same user', () => {
    const refusal = (over: Record<string, unknown>) => linkIdentityRefusal(claims(over));
    expect(refusal({ loginMatches: false })).toBeNull();
    for (const none of [null, '', '  ']) expect(refusal({ email: none })).toBeNull();
    expect(refusal({ shownName: null })).toBeNull();
    expect(refusal({ shownName: null, loginMatches: false })).toBe('no_identity');
    expect(refusal({ shownName: null, email: null })).toBe('no_identity');
  });

  it('may not link when the LMS gives an email that is not an address, name or not', () => {
    for (const email of ['mal@school', 'mal\u202E@school.edu', '\u200B', 'a b@school.edu']) {
      for (const shownName of ['Mal Reed', null]) {
        expect(linkIdentityRefusal(claims({ email, shownName }))).toBe('unusable_email');
      }
    }
  });

  it('asks for another email, for the name under a login that names someone else, or both', () => {
    const [email, name] = ['Mal@school.edu', 'Mal Reed'];
    expect(linkAskFor(claims(), 'mal@school.edu')).toBeNull();
    expect(linkAskFor(claims(), 'sara@school.edu')).toEqual({ email, name: null });
    const other = { loginMatches: false };
    expect(linkAskFor(claims(other), 'sara@school.edu')).toEqual({ email, name });
    expect(linkAskFor(claims(other), 'mal@school.edu')).toEqual({ email: null, name });
    expect(linkAskFor(claims({ email: null }), 'mal@school.edu')).toEqual({ email: null, name });
    // Asked for a name there is none of, nothing answers.
    const nameless = linkAskFor(claims({ ...other, shownName: null }), 'mal@school.edu')!;
    for (const typed of ['', 'Mal@school.edu', '\u0301']) {
      expect(askAnswered(nameless, { email: typed, name: typed })).toBe(false);
    }
  });

  it('is answered only by all it asks', () => {
    const both = { email: 'mal@school.edu', name: 'Mal Reed' };
    expect(askAnswered(both, { email: 'mal@school.edu', name: 'mal reed' })).toBe(true);
    expect(askAnswered(both, { email: 'mal@school.edu' })).toBe(false);
    expect(askAnswered(both, { name: 'mal reed' })).toBe(false);
    expect(askAnswered(both, { email: 'mal reed', name: 'mal@school.edu' })).toBe(false);
    expect(askAnswered(both, undefined)).toBe(false);
  });

  it('takes an email in any case and nothing less', () => {
    const ask = { email: 'Mal.Reed@school.edu', name: null };
    for (const typed of ['mal.reed@school.edu', ' MAL.REED@SCHOOL.EDU ']) {
      expect(askAnswered(ask, { email: typed })).toBe(true);
    }
    for (const typed of ['malreed@school.edu', 'mal.reed', 'Mal Reed', '', undefined]) {
      expect(askAnswered(ask, { email: typed })).toBe(false);
    }
  });

  it('takes a name in any case, accents, spacing and punctuation, and nothing less', () => {
    const takes = (text: string, typed: unknown) =>
      askAnswered({ email: null, name: text }, { name: typed });
    for (const typed of ['Zoë O’Brien-Lee', "zoe o'brien lee", ' ZOE OBRIENLEE ']) {
      expect(takes('Zoë O’Brien-Lee', typed)).toBe(true);
    }
    for (const typed of ['', '  ', 'Zoë', 'Zoe O Brien Leee', null, 7, 'z'.repeat(401)]) {
      expect(takes('Zoë O’Brien-Lee', typed)).toBe(false);
    }
    // A name with no Latin letter, and one with no letter at all.
    expect(takes('李 小龙', '李小龙')).toBe(true);
    expect(takes('李 小龙', '李')).toBe(false);
    expect(takes('👩\u200D💻', '...')).toBe(false);
    expect(takes('👩\u200D💻', '👩\u200D💻')).toBe(true);
    // A name shown cut is typed as shown.
    expect(takes(launchDisplayName({ name: 'n'.repeat(200) })!, 'n'.repeat(79))).toBe(true);
  });
});
