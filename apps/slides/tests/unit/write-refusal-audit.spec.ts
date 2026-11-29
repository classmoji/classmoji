/**
 * Every read-only-classroom refusal in the slides app records itself: each
 * call of `classroomWriteRefusal`, `classroomWriteBlock` or the list's
 * `writeRefusal` in app/routes is preceded, in the same function and since the
 * previous call there, by `await recordMutationRefusal(…)`
 * (`@classmoji/auth/refusal-audit`), which writes the ACCESS_DENIED row when
 * the same rule refuses (its rows are pinned by packages/auth's
 * refusalAudit.test.ts). Read from disk, comments left out
 * (`@classmoji/utils/testing/refusal-guard`); a new call site without its
 * recorder fails here.
 */

import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test, expect } from '@playwright/test';
import { gateSites, isNameNotCall, stripComments } from '@classmoji/utils/testing/refusal-guard';

const ROUTES = fileURLToPath(new URL('../../app/routes', import.meta.url));
const GATES = /(?<![\w$.])(classroomWriteRefusal|classroomWriteBlock|writeRefusal)\s*\(/g;

function files(dir: string): string[] {
  return readdirSync(dir).flatMap(entry => {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) return files(full);
    return /\.(tsx?)$/.test(entry) ? [full] : [];
  });
}

/**
 * Not a refusal site: an import or declaration of the name, or the body of
 * the list's own `writeRefusal` (an arrow that returns the call).
 */
const notASite = (source: string, index: number) =>
  isNameNotCall(source, index) || source.slice(0, index).trimEnd().endsWith('=>');

test('every write refusal in the routes has its recorder before it', () => {
  const problems: string[] = [];
  let calls = 0;
  for (const file of files(ROUTES)) {
    const text = stripComments(readFileSync(file, 'utf8'));
    let sites: ReturnType<typeof gateSites>;
    try {
      sites = gateSites(text, GATES, notASite);
    } catch (error) {
      problems.push(`${relative(ROUTES, file)}: ${(error as Error).message}`);
      continue;
    }
    for (const site of sites) {
      calls += 1;
      if (!site.recorded) problems.push(`${relative(ROUTES, file)}:${site.line}`);
    }
  }
  expect(calls).toBeGreaterThanOrEqual(9);
  expect(problems).toEqual([]);
});

test('a recorder in another function does not count', () => {
  const sites = gateSites(
    `
      const read = async () => {
        await recordMutationRefusal(request, caller, 'slides.x');
      };
      export async function action() {
        return classroomWriteRefusal(classroom, role);
      }
    `,
    GATES,
    notASite
  );
  expect(sites).toEqual([{ line: 6, recorded: false }]);
});
