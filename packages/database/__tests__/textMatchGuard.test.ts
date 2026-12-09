/**
 * A case-insensitive match is written in one place: `equalsIgnoringCase`
 * (`textMatch.ts`). Outside tests, the value `insensitive` ('…', "…", `…` or
 * `.insensitive`) may appear only there and in the pattern searches listed
 * below, which use `contains` / `startsWith` / `endsWith`; and in those, never
 * within a few lines of an `equals`. How the filter object is written (one
 * line or several, key order, shorthand, a shared object spread in) does not
 * matter: the value is found wherever it is.
 *
 * Skipped outside a git checkout (it lists files with `git grep`).
 */
import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const run = promisify(execFile);
const REPO_ROOT = fileURLToPath(new URL('../../..', import.meta.url));

const HELPER = 'packages/database/textMatch.ts';

/** Pattern searches over text (`contains`, `startsWith`, `endsWith`). */
const PATTERN_SEARCHES = [
  'apps/admin/app/routes/_shell.classrooms/route.server.ts',
  'apps/admin/app/routes/_shell.feedback/route.server.ts',
  'apps/admin/app/routes/_shell.ops.delivery/route.server.ts',
  'apps/admin/app/routes/_shell.people/route.server.ts',
  'apps/admin/app/routes/api.search/route.ts',
  'packages/services/src/classmoji/feedback.service.ts',
  'packages/services/src/classmoji/formResponse.service.ts',
];

/** The value as code writes it; prose such as "case-insensitive" is not it. */
const INSENSITIVE = /['"`]insensitive['"`]|\.insensitive(?![\w$])/;
const NEAR = 3;
const HOW =
  'Match exactly, ignoring case, with equalsIgnoringCase (@classmoji/database/text-match).';

const inGitCheckout = await run('git', ['rev-parse', '--is-inside-work-tree'], { cwd: REPO_ROOT })
  .then(({ stdout }) => stdout.trim() === 'true')
  .catch(() => false);

/** A test by its own name (`x.test.ts`, `x.spec.tsx`); a route folder such as `api.test.x/` is not. */
const isTestFile = (file: string): boolean =>
  /\.(test|spec)\.[^./]+$/.test(file.split('/').pop() ?? '');

/** Source files (tracked or new, never tests) that hold the value. */
const filesHoldingInsensitive = async (): Promise<string[]> => {
  const pattern = `['"\`]insensitive['"\`]|\\.insensitive([^A-Za-z0-9_$]|$)`;
  const paths = ['*.ts', '*.tsx', '*.js', '*.mjs', '*.cjs'];
  const notTests = [':!**/__tests__/**', ':!**/tests/**'];
  try {
    const { stdout } = await run(
      'git',
      ['grep', '--untracked', '-lE', pattern, '--', ...paths, ...notTests],
      { cwd: REPO_ROOT }
    );
    return stdout
      .split('\n')
      .filter(Boolean)
      .filter(file => !isTestFile(file));
  } catch (error) {
    if ((error as { code?: unknown }).code === 1) return []; // no file matches
    throw error;
  }
};

describe.skipIf(!inGitCheckout)('where a case-insensitive match may be written', () => {
  it('only in the helper and the listed pattern searches', async () => {
    const allowed = new Set([HELPER, ...PATTERN_SEARCHES]);
    const elsewhere = (await filesHoldingInsensitive()).filter(file => !allowed.has(file));
    expect(elsewhere, `${HOW} Found 'insensitive' in: ${elsewhere.join(', ')}`).toEqual([]);
  });

  it('keeps the list to files that still search', async () => {
    const holding = new Set(await filesHoldingInsensitive());
    const stale = PATTERN_SEARCHES.filter(file => !holding.has(file));
    expect(stale, `Remove from PATTERN_SEARCHES: ${stale.join(', ')}`).toEqual([]);
  });

  it('never beside an equals in the listed pattern searches', async () => {
    const offending: string[] = [];
    for (const file of PATTERN_SEARCHES) {
      // A listed file that is gone is reported by the test above.
      const text = await readFile(`${REPO_ROOT}${file}`, 'utf8').catch(() => null);
      if (text === null) continue;
      const lines = text.split('\n');
      lines.forEach((line, i) => {
        if (!INSENSITIVE.test(line)) return;
        const around = lines.slice(Math.max(0, i - NEAR), i + NEAR + 1).join('\n');
        if (/\bequals\b/.test(around)) offending.push(`${file}:${i + 1}`);
      });
    }
    expect(offending, `${HOW} An exact match next to: ${offending.join(', ')}`).toEqual([]);
  });
});
