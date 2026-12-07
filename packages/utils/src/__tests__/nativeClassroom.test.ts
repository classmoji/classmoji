import { describe, expect, it } from 'vitest';
import {
  isNativeClassroom,
  isNativeOrg,
  memberPathKey,
  NativeClassroomError,
  nativeOrgProviderId,
} from '../nativeClassroom.ts';

describe('isNativeOrg', () => {
  it('is true only for the NATIVE provider', () => {
    expect(isNativeOrg({ provider: 'NATIVE' })).toBe(true);
    expect(isNativeOrg('NATIVE')).toBe(true);
    for (const provider of ['GITHUB', 'GITLAB', 'GITEA', 'BITBUCKET', '', null]) {
      expect(isNativeOrg({ provider })).toBe(false);
    }
    expect(isNativeOrg(null)).toBe(false);
    expect(isNativeOrg(undefined)).toBe(false);
  });
});

describe('isNativeClassroom', () => {
  it('reads the classroom organization', () => {
    expect(isNativeClassroom({ git_organization: { provider: 'NATIVE' } })).toBe(true);
    expect(isNativeClassroom({ git_organization: { provider: 'GITHUB' } })).toBe(false);
    expect(isNativeClassroom({ git_organization: null })).toBe(false);
    expect(isNativeClassroom(null)).toBe(false);
  });
});

describe('nativeOrgProviderId', () => {
  it('names the classroom, so each classroom gets its own row', () => {
    expect(nativeOrgProviderId('abc')).toBe('native:abc');
    expect(nativeOrgProviderId('a')).not.toBe(nativeOrgProviderId('b'));
  });
});

describe('memberPathKey', () => {
  it('is the git username, else the user id', () => {
    expect(memberPathKey({ id: 'u1', login: 'ada' })).toBe('ada');
    expect(memberPathKey({ id: 'u1', login: null })).toBe('u1');
    expect(memberPathKey({ id: 'u1', login: '' })).toBe('u1');
    expect(memberPathKey({ id: 'u1' })).toBe('u1');
  });
});

describe('NativeClassroomError', () => {
  it('carries a code callers can match', () => {
    const error = new NativeClassroomError();
    expect(error).toBeInstanceOf(Error);
    expect(error.code).toBe('native_classroom');
    expect(error.message).toMatch(/no Github or Gitlab/);
  });
});
