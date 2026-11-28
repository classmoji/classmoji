/**
 * Every read-only-classroom refusal in the webapp records itself: each call of
 * the mutation gate (`assertClassroomMutationAllowed`, thrown) and of the
 * returned refusals (`formMutationBlocked`, `mutationRefusal`) in app/routes is
 * preceded, in the same function, by `await recordMutationRefusal(…)`
 * (`@classmoji/auth/refusal-audit`), which writes the ACCESS_DENIED row when
 * the same rule refuses. Read from disk, comments left out: a new call site
 * without its recorder fails here. The rows themselves are pinned by
 * packages/auth's refusalAudit.test.ts and the route tests (forms, api.quiz,
 * calendar).
 */

import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';

import { ROUTES_DIR, stripComments } from '../../__tests__/support/webActions.ts';

const GATES = /(?<![\w$.])(assertClassroomMutationAllowed|formMutationBlocked|mutationRefusal)\s*\(/g;
const RECORDER = /await\s+recordMutationRefusal\s*\(/g;

function files(dir: string): string[] {
  return readdirSync(dir).flatMap(entry => {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) return entry === '__tests__' ? [] : files(full);
    return /\.(tsx?|jsx?)$/.test(entry) ? [full] : [];
  });
}

/** Each gate call with no recorder between it and the previous gate call (or the file's start). */
function unrecorded(text: string): number[] {
  const missing: number[] = [];
  let from = 0;
  for (const match of text.matchAll(GATES)) {
    const before = text.slice(from, match.index);
    // An import or export of the name is not a call.
    const line = text.slice(text.lastIndexOf('\n', match.index) + 1, match.index);
    if (/^\s*(import|export)\b/.test(line) || /^\s*\w+,?\s*$/.test(line)) continue;
    if (!RECORDER.test(before)) missing.push(text.slice(0, match.index).split('\n').length);
    RECORDER.lastIndex = 0;
    from = match.index + match[0].length;
  }
  return missing;
}

describe('read-only refusals record themselves', () => {
  const sites = files(ROUTES_DIR).flatMap(file => {
    const text = stripComments(readFileSync(file, 'utf8'));
    return [...text.matchAll(GATES)].length ? [{ file, text }] : [];
  });

  it('finds the gate calls, so this file cannot pass by finding nothing', () => {
    expect(sites.length).toBeGreaterThanOrEqual(45);
  });

  it('puts a recorder before every one of them', () => {
    const problems = sites.flatMap(({ file, text }) =>
      unrecorded(text).map(line => `${relative(ROUTES_DIR, file)}:${line}`)
    );
    expect(problems).toEqual([]);
  });

  it('reads a call without its recorder as missing', () => {
    expect(
      unrecorded(`
        export const action = async ({ request }) => {
          await recordMutationRefusal(request, { userId, classroom, role }, 'web:x');
          assertClassroomMutationAllowed({ status: classroom.status, role });
          assertClassroomMutationAllowed({ status: classroom.status, role });
        };
      `)
    ).toEqual([5]);
  });
});
