/**
 * Every read-only-classroom refusal in the webapp records itself: each call of
 * the mutation gate (`assertClassroomMutationAllowed`, thrown) and of the
 * returned refusals (`formMutationBlocked`, `mutationRefusal`) in app/routes is
 * preceded, in the same function and since the previous gate call there, by
 * `await recordMutationRefusal(…)` (`@classmoji/auth/refusal-audit`), which
 * writes the ACCESS_DENIED row when the same rule refuses. Read from disk,
 * comments left out (`@classmoji/utils/testing/refusal-guard`): a new call
 * site without its recorder fails here. The rows themselves are pinned by
 * packages/auth's refusalAudit.test.ts and the route tests (forms, api.quiz,
 * calendar).
 */

import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';
import { gateSites, isNameNotCall } from '@classmoji/utils/testing/refusal-guard';

import { ROUTES_DIR, stripComments } from '../../__tests__/support/webActions.ts';

const GATES =
  /(?<![\w$.])(assertClassroomMutationAllowed|formMutationBlocked|mutationRefusal)\s*\(/g;

function files(dir: string): string[] {
  return readdirSync(dir).flatMap(entry => {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) return entry === '__tests__' ? [] : files(full);
    return /\.(tsx?|jsx?)$/.test(entry) ? [full] : [];
  });
}

/** The lines of the gate calls with no recorder before them in their function. */
const unrecorded = (text: string): number[] =>
  gateSites(text, GATES, isNameNotCall)
    .filter(site => !site.recorded)
    .map(site => site.line);

describe('read-only refusals record themselves', () => {
  const sites = files(ROUTES_DIR).flatMap(file => {
    const text = stripComments(readFileSync(file, 'utf8'));
    return [...text.matchAll(GATES)].length ? [{ file, text }] : [];
  });

  it('finds the gate calls, so this file cannot pass by finding nothing', () => {
    expect(sites.length).toBeGreaterThanOrEqual(45);
  });

  it('puts a recorder before every one of them', () => {
    const problems = sites.flatMap(({ file, text }) => {
      try {
        return unrecorded(text).map(line => `${relative(ROUTES_DIR, file)}:${line}`);
      } catch (error) {
        return [`${relative(ROUTES_DIR, file)}: ${(error as Error).message}`];
      }
    });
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

  it('does not count a recorder in another function', () => {
    expect(
      unrecorded(`
        const read = async ({ request }) => {
          await recordMutationRefusal(request, { userId, classroom, role }, 'web:x');
        };
        export const action = async ({ request }) => {
          assertClassroomMutationAllowed({ status: classroom.status, role });
        };
      `)
    ).toEqual([6]);
  });
});
