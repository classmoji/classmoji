/**
 * Reads where a read-only-classroom refusal records itself, for the guard
 * tests of the webapp (routes/__tests__/mutationRefusalAudit.test.ts), the
 * pages app and the slides app (tests/unit/write-refusal-audit.spec.ts): each
 * call of a mutation gate must be preceded, in the same function and since the
 * previous gate call of that function, by `await recordMutationRefusal(…)`
 * (`@classmoji/auth/refusal-audit`). A check of the text, not of a run.
 *
 * Test support only, on comment-free source (`stripComments`). Function
 * bodies are found by their braces in the source with its string, template
 * and regular-expression literals blanked (`maskLiterals`); a file whose
 * brackets do not balance that way throws (`bracesBalanced`), so a literal
 * the reader misreads fails the guard instead of loosening it.
 */

import { stripComments } from './routeActions.ts';

export { stripComments };

const RECORDER = /await\s+recordMutationRefusal\s*\(/;

/** Keywords whose `( … ) {` opens a block, not a function body. */
const BLOCK_KEYWORDS = new Set(['if', 'for', 'while', 'switch', 'catch', 'with']);

/** Words after which a `/` starts a regular expression, not a division. */
const REGEX_AFTER = new Set([
  'return',
  'typeof',
  'instanceof',
  'case',
  'in',
  'of',
  'delete',
  'void',
  'throw',
  'new',
  'await',
  'yield',
  'else',
  'do',
]);

/** Blank every character but line breaks. */
const blank = (text: string) => text.replace(/[^\n]/g, ' ');

/**
 * Comment-free `source` with the contents of its string, template and
 * regular-expression literals blanked (same length, line breaks kept), so
 * only code brackets remain. A template's `${…}` parts stay code. A `/` after
 * `<` or before `>` is a JSX tag (`</p>`, `<br />`), not a regular expression.
 */
export function maskLiterals(source: string): string {
  let out = '';
  let i = 0;
  let depth = 0;
  const templates: number[] = [];
  let prev = '';
  let word = '';
  const wordAt = /[A-Za-z_$][\w$]*/y;
  const n = source.length;

  const templateChunk = () => {
    while (i < n && source[i] !== '`') {
      if (source[i] === '\\') {
        out += blank(source.slice(i, i + 2));
        i += 2;
      } else if (source[i] === '$' && source[i + 1] === '{') {
        out += '${';
        i += 2;
        templates.push(depth);
        prev = '{';
        word = '';
        return;
      } else {
        out += blank(source[i]);
        i++;
      }
    }
    if (i < n) out += '`';
    i++;
    prev = '`';
    word = '';
  };

  while (i < n) {
    const c = source[i];
    if (c === "'" || c === '"') {
      let j = i + 1;
      while (j < n && source[j] !== c && source[j] !== '\n') j += source[j] === '\\' ? 2 : 1;
      const literal = source.slice(i, j + 1);
      out += c + blank(literal.slice(1, -1)) + (literal.length > 1 ? literal.slice(-1) : '');
      i = j + 1;
      prev = c;
      word = '';
    } else if (c === '`') {
      out += c;
      i++;
      templateChunk();
    } else if (c === '}' && templates.length > 0 && templates.at(-1) === depth) {
      templates.pop();
      out += c;
      i++;
      templateChunk();
    } else if (
      c === '/' &&
      source[i + 1] !== '>' &&
      (prev === '' || /[(,=:[!&|?{};+\-*%>~^]/.test(prev) || REGEX_AFTER.has(word))
    ) {
      let j = i + 1;
      let inClass = false;
      while (j < n && source[j] !== '\n') {
        if (source[j] === '\\') {
          j += 2;
          continue;
        }
        if (source[j] === '[') inClass = true;
        else if (source[j] === ']') inClass = false;
        else if (source[j] === '/' && !inClass) break;
        j++;
      }
      out += '/' + blank(source.slice(i + 1, j)) + (source[j] === '/' ? '/' : '');
      i = source[j] === '/' ? j + 1 : j;
      prev = 'a';
      word = '';
    } else if (/[A-Za-z_$]/.test(c)) {
      wordAt.lastIndex = i;
      word = wordAt.exec(source)?.[0] ?? c;
      out += word;
      i += word.length;
      prev = 'a';
    } else {
      if (c === '{') depth++;
      else if (c === '}') depth--;
      out += c;
      i++;
      if (!/\s/.test(c)) {
        prev = c;
        word = '';
      }
    }
  }
  return out;
}

/** Whether every `{`, `(` and `[` of masked `code` is closed, in order. */
export function bracesBalanced(code: string): boolean {
  const pairs: Record<string, string> = { '{': '}', '(': ')', '[': ']' };
  const stack: string[] = [];
  for (const c of code) {
    if (pairs[c]) stack.push(pairs[c]);
    else if (c === '}' || c === ')' || c === ']') {
      if (stack.pop() !== c) return false;
    }
  }
  return stack.length === 0;
}

/** The index of the `(` that the `)` at `close` closes in masked `code`, or -1. */
function matchingOpenParen(code: string, close: number): number {
  let depth = 0;
  for (let i = close; i >= 0; i--) {
    if (code[i] === ')') depth++;
    else if (code[i] === '(') {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/** Whether the `{` at `open` of masked `code` starts a function body (arrow, function, method). */
export function opensFunctionBody(code: string, open: number): boolean {
  let before = code.slice(0, open).trimEnd();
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

/** The `{` opening the innermost function body around `index` of masked `code`, or 0. */
function functionStartIn(code: string, index: number): number {
  const stack: Array<{ at: number; fn: boolean }> = [];
  for (let i = 0; i < index; i++) {
    if (code[i] === '{') stack.push({ at: i, fn: opensFunctionBody(code, i) });
    else if (code[i] === '}') stack.pop();
  }
  for (let k = stack.length - 1; k >= 0; k--) if (stack[k].fn) return stack[k].at;
  return 0;
}

/**
 * The index of the `{` opening the innermost function body around `index`
 * of comment-free `source`, or 0 at module scope.
 */
export function enclosingFunctionStart(source: string, index: number): number {
  return functionStartIn(maskLiterals(source), index);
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
 * Throws when the file's brackets do not balance once its literals are
 * blanked: its function bodies could not be read.
 */
export function gateSites(
  source: string,
  gates: RegExp,
  skip: (source: string, index: number) => boolean = () => false
): GateSite[] {
  const code = maskLiterals(source);
  if (!bracesBalanced(code)) {
    throw new Error('refusal guard: unbalanced brackets once literals are blanked');
  }
  const sites: GateSite[] = [];
  /** Per function body: where the last gate call there ended. */
  const lastGate = new Map<number, number>();
  for (const match of code.matchAll(gates)) {
    const index = match.index;
    if (skip(source, index)) continue;
    const fn = functionStartIn(code, index);
    const from = Math.max(fn, lastGate.get(fn) ?? fn);
    sites.push({
      line: code.slice(0, index).split('\n').length,
      recorded: RECORDER.test(code.slice(from, index)),
    });
    lastGate.set(fn, index + match[0].length);
  }
  return sites;
}

/** An import or export list naming the gate, or its own declaration: not a call. */
export function isNameNotCall(source: string, index: number): boolean {
  const line = source.slice(source.lastIndexOf('\n', index) + 1, index);
  return (
    /^\s*import\b/.test(line) || /^\s*export\s*(\{|\*)/.test(line) || /\bfunction\s*$/.test(line)
  );
}
