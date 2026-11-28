/**
 * Every read-only-classroom refusal in the pages app records itself: each
 * call of `formMutationBlocked` or `pageMutationBlocked` in app/ is preceded,
 * in the same function and since the previous call there, by
 * `await recordMutationRefusal(…)` (`@classmoji/auth/refusal-audit`), which
 * writes the ACCESS_DENIED row when the same rule refuses (its rows are pinned
 * by packages/auth's refusalAudit.test.ts). Read from disk, comments left out
 * (`@classmoji/utils/testing/refusal-guard`); a new call site without its
 * recorder fails here.
 *
 * A call that only sets the `mutationBlocked` flag a page shows (no refusal
 * is answered) is listed in FLAGS, and that list is checked against the files.
 */

import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test, expect } from '@playwright/test';
import { gateSites, isNameNotCall, stripComments } from '@classmoji/utils/testing/refusal-guard';

const APP = fileURLToPath(new URL('../../app', import.meta.url));
const GATES = /(?<![\w$.])(formMutationBlocked|pageMutationBlocked)\s*\(/g;

/** Files (from app/) whose calls set the page's `mutationBlocked` flag. */
const FLAGS = [
  'routes/$classroomSlug.$pageId/route.server.ts',
  'routes/api.page-comments/route.ts',
];

function files(dir: string): string[] {
  return readdirSync(dir).flatMap(entry => {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) return entry === '__tests__' ? [] : files(full);
    return /\.(tsx?)$/.test(entry) ? [full] : [];
  });
}

/** The call sets the page's flag: `mutationBlocked: Boolean(… gate(…))`. */
const isFlag = (source: string, index: number) =>
  /mutationBlocked:\s*Boolean\([^\n]*$/.test(
    source.slice(source.lastIndexOf('\n', index) + 1, index)
  );

test('every write refusal has its recorder before it', () => {
  const problems: string[] = [];
  const flagFiles = new Set<string>();
  let calls = 0;
  for (const file of files(APP)) {
    const text = stripComments(readFileSync(file, 'utf8'));
    const name = relative(APP, file);
    for (const match of text.matchAll(GATES)) {
      if (isFlag(text, match.index)) flagFiles.add(name);
    }
    let sites: ReturnType<typeof gateSites>;
    try {
      sites = gateSites(text, GATES, (s, i) => isNameNotCall(s, i) || isFlag(s, i));
    } catch (error) {
      problems.push(`${name}: ${(error as Error).message}`);
      continue;
    }
    for (const site of sites) {
      calls += 1;
      if (!site.recorded) problems.push(`${name}:${site.line}`);
    }
  }
  expect(calls).toBeGreaterThanOrEqual(9);
  expect(problems).toEqual([]);
  expect([...flagFiles].sort()).toEqual([...FLAGS].sort());
});

test('a recorder in another function does not count', () => {
  const sites = gateSites(
    `
      const read = async () => {
        await recordMutationRefusal(request, caller, 'pages.x');
      };
      export async function action() {
        const blocked = pageMutationBlocked(classroom, role);
        if (blocked) return blocked;
      }
    `,
    GATES,
    isNameNotCall
  );
  expect(sites).toEqual([{ line: 6, recorded: false }]);
});
