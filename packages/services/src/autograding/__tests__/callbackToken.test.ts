import { createHash, createHmac } from 'node:crypto';
import { describe, it, expect, beforeEach } from 'vitest';
import {
  autogradeReportToken,
  hashAutogradeReportToken,
  isAutogradeReportToken,
  mintAutogradeReportToken,
  signAutogradeCallbackToken,
  signAutogradeRepoToken,
  verifyAutogradeCallbackToken,
} from '../callbackToken.ts';

beforeEach(() => {
  process.env.AUTOGRADE_CALLBACK_SECRET = 'test-secret';
});

describe('autograde callback tokens', () => {
  it("accepts a repo's own token, case-insensitively on the path", () => {
    const token = signAutogradeRepoToken('cs10', 'cs/cs10/projects/hw1-alice');
    expect(
      verifyAutogradeCallbackToken('cs10', token, { repoPath: 'CS/cs10/projects/HW1-alice' })
    ).toBe(true);
  });

  it("refuses one repo's token for a classmate's repo", () => {
    const token = signAutogradeRepoToken('cs10', 'org/hw1-alice');
    expect(verifyAutogradeCallbackToken('cs10', token, { repoPath: 'org/hw1-bob' })).toBe(false);
    expect(verifyAutogradeCallbackToken('cs11', token, { repoPath: 'org/hw1-alice' })).toBe(false);
  });

  it('accepts the old per-classroom token only when allowed (Github)', () => {
    const legacy = signAutogradeCallbackToken('cs10');
    expect(verifyAutogradeCallbackToken('cs10', legacy, { repoPath: 'org/hw1-bob' })).toBe(false);
    expect(
      verifyAutogradeCallbackToken('cs10', legacy, {
        repoPath: 'org/hw1-bob',
        allowLegacyClassroomToken: true,
      })
    ).toBe(true);
  });

  it('refuses without a secret or token', () => {
    const token = signAutogradeRepoToken('cs10', 'org/r');
    expect(verifyAutogradeCallbackToken('cs10', null, { repoPath: 'org/r' })).toBe(false);
    delete process.env.AUTOGRADE_CALLBACK_SECRET;
    expect(verifyAutogradeCallbackToken('cs10', token, { repoPath: 'org/r' })).toBe(false);
  });
});

describe('a repo’s derived autograde report token', () => {
  const REPO = 'f3b1c2d4-0000-4000-8000-000000000001';
  const SALT = '0123456789abcdef0123456789abcdef';

  it('is `cmag_` and an HMAC of the repo id and salt in base64url, with its SHA-256 as the hash to store', () => {
    const { token, hash } = autogradeReportToken(REPO, SALT);

    expect(token).toMatch(/^cmag_[A-Za-z0-9_-]{43}$/);
    expect(token).toBe(
      `cmag_${createHmac('sha256', 'test-secret').update(`report:${REPO}:${SALT}`).digest('base64url')}`
    );
    expect(isAutogradeReportToken(token)).toBe(true);
    expect(hash).toBe(createHash('sha256').update(token).digest('hex'));
    expect(hashAutogradeReportToken(token)).toBe(hash);
  });

  it('is the same every time for the same repo and salt', () => {
    expect(autogradeReportToken(REPO, SALT)).toEqual(autogradeReportToken(REPO, SALT));
  });

  it('differs with the salt, the repo and the secret', () => {
    const { token } = autogradeReportToken(REPO, SALT);
    expect(autogradeReportToken(REPO, `${SALT.slice(0, -1)}0`).token).not.toBe(token);
    expect(autogradeReportToken(`${REPO.slice(0, -1)}2`, SALT).token).not.toBe(token);
    process.env.AUTOGRADE_CALLBACK_SECRET = 'another-secret';
    expect(autogradeReportToken(REPO, SALT).token).not.toBe(token);
  });

  it('does not carry the repo id or the salt', () => {
    const { token, hash } = autogradeReportToken(REPO, SALT);
    expect(token).not.toContain(REPO);
    expect(token).not.toContain(SALT);
    expect(hash).not.toContain(token.slice(5));
  });

  it('is not the repo’s HMAC token, nor accepted as one', () => {
    const { token } = autogradeReportToken(REPO, SALT);
    expect(token).not.toBe(signAutogradeRepoToken('cs10', 'org/hw1-alice'));
    expect(
      verifyAutogradeCallbackToken('cs10', token, {
        repoPath: 'org/hw1-alice',
        allowLegacyClassroomToken: true,
      })
    ).toBe(false);
  });

  it('throws without the secret, instead of deriving from nothing', () => {
    delete process.env.AUTOGRADE_CALLBACK_SECRET;
    expect(() => autogradeReportToken(REPO, SALT)).toThrow('AUTOGRADE_CALLBACK_SECRET is not set');
  });
});

describe('random autograde report tokens', () => {
  it('mints `cmag_` and 32 random bytes in base64url, with its SHA-256 as the hash to store', () => {
    const { token, hash } = mintAutogradeReportToken();

    expect(token).toMatch(/^cmag_[A-Za-z0-9_-]{43}$/);
    expect(Buffer.from(token.slice(5), 'base64url')).toHaveLength(32);
    expect(hash).toBe(createHash('sha256').update(token).digest('hex'));
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    expect(hashAutogradeReportToken(token)).toBe(hash);
    // The hash gives nothing of the token away.
    expect(hash).not.toContain(token.slice(5));
  });

  it('mints a different token every time', () => {
    const tokens = new Set(Array.from({ length: 50 }, () => mintAutogradeReportToken().token));
    expect(tokens.size).toBe(50);
  });

  it('needs no secret: nothing about the token is derived', () => {
    delete process.env.AUTOGRADE_CALLBACK_SECRET;
    expect(isAutogradeReportToken(mintAutogradeReportToken().token)).toBe(true);
  });

  it('recognizes a minted token, every time', () => {
    for (let i = 0; i < 50; i++) {
      expect(isAutogradeReportToken(mintAutogradeReportToken().token)).toBe(true);
    }
  });

  it.each([
    ['an HMAC repo token', 'a'.repeat(64)],
    ['the prefix alone', 'cmag_'],
    ['one character short', `cmag_${'a'.repeat(42)}`],
    ['one character long', `cmag_${'a'.repeat(44)}`],
    ['another prefix', `cmat_${'a'.repeat(43)}`],
    ['the prefix in another case', `CMAG_${'a'.repeat(43)}`],
    ['a character outside base64url', `cmag_${'a'.repeat(42)}+`],
    ['padding', `cmag_${'a'.repeat(42)}=`],
    ['text before it', ` cmag_${'a'.repeat(43)}`],
    ['a line after it', `cmag_${'a'.repeat(43)}\nx`],
    ['an empty string', ''],
    ['null', null],
    ['undefined', undefined],
    ['a number', 42],
    ['an array holding one', [`cmag_${'a'.repeat(43)}`]],
    ['an object', { token: `cmag_${'a'.repeat(43)}` }],
  ])('does not take %s for one', (_label, value) => {
    expect(isAutogradeReportToken(value)).toBe(false);
  });

  it('is never accepted as an HMAC token, for any repo or as the old class token', () => {
    const { token } = mintAutogradeReportToken();
    expect(verifyAutogradeCallbackToken('cs10', token, { repoPath: 'org/hw1-alice' })).toBe(false);
    expect(
      verifyAutogradeCallbackToken('cs10', token, {
        repoPath: 'org/hw1-alice',
        allowLegacyClassroomToken: true,
      })
    ).toBe(false);
  });
});
