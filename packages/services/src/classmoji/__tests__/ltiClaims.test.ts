/**
 * Reading a verified launch (`readLaunchClaims`): each claim check failing on
 * its own, the `product_family_code` matrix, roles matched as whole URIs only,
 * the Canvas act-as field, the tenant and the course key. Pure: no database.
 */

import { describe, expect, it } from 'vitest';
import {
  CANVAS_MASQUERADING_UNEXPANDED,
  CLAIM,
  courseKeyFor,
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

describe('Canvas act-as', () => {
  const custom = (value: unknown) => ({
    [CLAIM.custom]: value === undefined ? {} : { masquerading_user: value },
  });

  it('refuses a Canvas launch without the field', () => {
    expect(read('canvas', custom(undefined))).toEqual({ refused: 'act_as' });
    expect(read('canvas', { [CLAIM.custom]: undefined })).toEqual({ refused: 'act_as' });
    expect(read('canvas', custom(12345))).toEqual({ refused: 'act_as' });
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
