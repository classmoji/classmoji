/**
 * Every read-only-classroom refusal in the slides app records itself: each
 * call of `classroomWriteRefusal`, `classroomWriteBlock` or the list's
 * `writeRefusal` in app/routes is preceded, since the previous one, by
 * `await recordMutationRefusal(…)` (`@classmoji/auth/refusal-audit`), which
 * writes the ACCESS_DENIED row when the same rule refuses (its rows are pinned
 * by packages/auth's refusalAudit.test.ts). Read from disk; a new call site
 * without its recorder fails here.
 */

import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test, expect } from '@playwright/test';

const ROUTES = fileURLToPath(new URL('../../app/routes', import.meta.url));
const GATES = /(?<![\w$.])(classroomWriteRefusal|classroomWriteBlock|writeRefusal)\s*\(/g;

function files(dir: string): string[] {
  return readdirSync(dir).flatMap(entry => {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) return files(full);
    return /\.(tsx?)$/.test(entry) ? [full] : [];
  });
}

test('every write refusal in the routes has its recorder before it', () => {
  const problems: string[] = [];
  let calls = 0;
  for (const file of files(ROUTES)) {
    const text = readFileSync(file, 'utf8');
    let from = 0;
    for (const match of text.matchAll(GATES)) {
      const lineStart = text.lastIndexOf('\n', match.index) + 1;
      const line = text.slice(lineStart, match.index);
      // An import, a comment, or the body of the list's own `writeRefusal`
      // (an arrow that returns the call) is not a refusal site.
      if (/^\s*(import\b|\/\/|\*)/.test(line)) continue;
      if (text.slice(0, match.index).trimEnd().endsWith('=>')) continue;
      calls += 1;
      if (!/await\s+recordMutationRefusal\s*\(/.test(text.slice(from, match.index))) {
        problems.push(`${relative(ROUTES, file)}:${text.slice(0, match.index).split('\n').length}`);
      }
      from = match.index + match[0].length;
    }
  }
  expect(calls).toBeGreaterThanOrEqual(9);
  expect(problems).toEqual([]);
});
