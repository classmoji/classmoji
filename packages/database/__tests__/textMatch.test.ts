import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { equalsIgnoringCase } from '../textMatch.ts';
import { whereGitUsername } from '../gitIdentity.ts';

const REPO_ROOT = fileURLToPath(new URL('../../..', import.meta.url));

/** Source lines that write `{ equals: …, mode: 'insensitive' }` by hand. */
const handWrittenInsensitiveEquals = async (): Promise<string[]> => {
  const args = ['grep', '-nE', "equals: [^,}]+, mode: 'insensitive'", '--', '*.ts', '*.tsx'];
  const exclude = [':!**/__tests__/**', ':!*.test.ts', ':!*.test.tsx', ':!*.spec.ts'];
  try {
    const { stdout } = await promisify(execFile)('git', [...args, ...exclude], { cwd: REPO_ROOT });
    return stdout.split('\n').filter(Boolean);
  } catch (error) {
    if ((error as { code?: unknown }).code === 1) return []; // no match
    throw error;
  }
};

describe('equalsIgnoringCase', () => {
  it('leaves an ordinary value as it is', () => {
    expect(equalsIgnoringCase('Ada.Lovelace@school.edu')).toEqual({
      equals: 'Ada.Lovelace@school.edu',
      mode: 'insensitive',
    });
  });

  it('escapes _, % and \\ so each matches only itself', () => {
    expect(equalsIgnoringCase('a_b%c\\d').equals).toBe('a\\_b\\%c\\\\d');
    expect(equalsIgnoringCase('ab\\').equals).toBe('ab\\\\');
  });

  it('is how the code writes an exact case-insensitive match', async () => {
    expect(await handWrittenInsensitiveEquals()).toEqual([]);
  });

  it('is what whereGitUsername matches a username with', () => {
    expect(whereGitUsername('a_b', 'GITLAB')).toEqual({
      accounts: { some: { provider_id: 'gitlab', username: equalsIgnoringCase('a_b') } },
    });
  });
});
