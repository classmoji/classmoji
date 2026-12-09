/**
 * A case-insensitive match is written in one place, `equalsIgnoringCase`
 * (`textMatch.ts`): `scripts/check-text-match.mjs` checks it, as part of
 * `npm run lint`. This runs the same check in the database suite.
 */
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const REPO_ROOT = fileURLToPath(new URL('../../../', import.meta.url));

/** Runs the check; resolves with its exit code and output (a failing exit is not an error here). */
function runCheck(): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise(resolve => {
    execFile(
      process.execPath,
      ['scripts/check-text-match.mjs'],
      { cwd: REPO_ROOT, encoding: 'utf8' },
      (error, stdout, stderr) => {
        const code = error ? (typeof error.code === 'number' ? error.code : 1) : 0;
        resolve({ code, stdout, stderr });
      }
    );
  });
}

describe('case-insensitive matching', () => {
  it('goes through equalsIgnoringCase (scripts/check-text-match.mjs)', async () => {
    const run = await runCheck();
    expect(run.stderr).toBe('');
    expect(run.code).toBe(0);
  }, 60_000);
});
