/**
 * Reads where a read-only-classroom refusal records itself, for the guard
 * tests of the webapp (routes/__tests__/mutationRefusalAudit.test.ts), the
 * pages app and the slides app (tests/unit/write-refusal-audit.spec.ts): each
 * call of a mutation gate must be preceded, in the same function and since the
 * previous gate call of that function, by `await recordMutationRefusal(…)`
 * (`@classmoji/auth/refusal-audit`). A check of the text, not of a run.
 *
 * Test support only, on comment-free source (`stripComments`).
 */

import { stripComments } from './routeActions.ts';

export { stripComments };

const RECORDER = /await\s+recordMutationRefusal\s*\(/;

/** Keywords whose `( … ) {` opens a block, not a function body. */
const BLOCK_KEYWORDS = new Set(['if', 'for', 'while', 'switch', 'catch', 'with']);

/** The index of the `(` that the `)` at `close` closes (strings skipped), or -1. */
function matchingOpenParen(source: string, close: number): number {
  let depth = 0;
  for (let i = close; i >= 0; i--) {
    const c = source[i];
    if (c === "'" || c === '"' || c === '`') {
      let j = i - 1;
      while (j >= 0 && !(source[j] === c && source[j - 1] !== '\\')) j--;
      i = j;
      continue;
    }
    if (c === ')') depth++;
    else if (c === '(') {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/** Whether the `{` at `open` starts a function body (arrow, function, method). */
export function opensFunctionBody(source: string, open: number): boolean {
  let before = source.slice(0, open).trimEnd();
  if (before.endsWith('=>')) return true;
  // A return type between the parameters and the body: `): Promise<X> {`.
  const annotated = /\)\s*:[^(){};=]*$/.exec(before);
  if (annotated) before = before.slice(0, annotated.index + 1);
  if (!before.endsWith(')')) return false;
  const paren = matchingOpenParen(before, before.length - 1);
  if (paren < 0) return false;
  const word = /([A-Za-z_$][\w$]*)\s*$/.exec(before.slice(0, paren))?.[1];
  return !word || !BLOCK_KEYWORDS.has(word);
}

/**
 * The index of the `{` opening the innermost function body around `index`,
 * or 0 at module scope. Strings and template literals are skipped.
 */
export function enclosingFunctionStart(source: string, index: number): number {
  const stack: Array<{ at: number; fn: boolean }> = [];
  for (let i = 0; i < index; i++) {
    const c = source[i];
    if (c === "'" || c === '"' || c === '`') {
      let j = i + 1;
      while (j < source.length && source[j] !== c) j += source[j] === '\\' ? 2 : 1;
      i = j;
      continue;
    }
    if (c === '{') stack.push({ at: i, fn: opensFunctionBody(source, i) });
    else if (c === '}') stack.pop();
  }
  for (let k = stack.length - 1; k >= 0; k--) if (stack[k].fn) return stack[k].at;
  return 0;
}

export interface GateSite {
  /** The 1-based line of the gate call. */
  line: number;
  /** Whether `await recordMutationRefusal(` precedes it in its function since the previous gate there. */
  recorded: boolean;
}

/**
 * Every call of `gates` (a global regex matching the call, e.g.
 * `/(?<![\w$.])(assertClassroomMutationAllowed)\s*\(/g`) in comment-free
 * `source`, except those `skip` says are not refusal sites (an import, a
 * declaration, a display flag), and whether its recorder comes first.
 */
export function gateSites(
  source: string,
  gates: RegExp,
  skip: (source: string, index: number) => boolean = () => false
): GateSite[] {
  const sites: GateSite[] = [];
  /** Per function body: where the last gate call there ended. */
  const lastGate = new Map<number, number>();
  for (const match of source.matchAll(gates)) {
    const index = match.index;
    if (skip(source, index)) continue;
    const fn = enclosingFunctionStart(source, index);
    const from = Math.max(fn, lastGate.get(fn) ?? fn);
    sites.push({
      line: source.slice(0, index).split('\n').length,
      recorded: RECORDER.test(source.slice(from, index)),
    });
    lastGate.set(fn, index + match[0].length);
  }
  return sites;
}

/** An import or export of the gate's name, or its own declaration: not a call. */
export function isNameNotCall(source: string, index: number): boolean {
  const line = source.slice(source.lastIndexOf('\n', index) + 1, index);
  return (
    /^\s*import\b/.test(line) || /^\s*export\s*(\{|\*)/.test(line) || /\bfunction\s*$/.test(line)
  );
}
