/**
 * Every `forbidden` this server throws is classified for the audit log, so a
 * new refusal cannot ship without someone deciding whether it is recorded.
 *
 * Read from disk, comments left out: each `new ToolError('forbidden', …)` in
 * src (tests aside) is recorded by the registry's refusal hook
 * (mcp/refusalAudit.ts) when it sets a `refusal` from REFUSAL_REASONS, or
 * passes a code REFUSAL_BY_CODE maps; otherwise it must be listed in EXEMPT
 * (file and a piece of its text) with the reason it writes nothing. An entry
 * that no longer matches a throw fails too. A `new ToolError(<expression>, …)`
 * whose kind is not written out is listed in DYNAMIC_KIND with how it is
 * classified, and that list is checked against the files both ways. A check
 * of the text, not of a run; refusalAudit.registry.test.ts and
 * refusalAudit.sites.test.ts run the hook.
 */

import { readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { matchingClose, stripComments } from '@classmoji/utils/testing/route-actions';

vi.mock('@classmoji/services', () => ({ ClassmojiService: {} }));

const { REFUSAL_REASONS } = await import('../errors.ts');
const { REFUSAL_BY_CODE } = await import('../refusalAudit.ts');

const SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

/** `file` (from src) → pieces of throw text that write nothing, and why. */
const EXEMPT: Record<string, Array<{ text: string; reason: string }>> = {
  'mcp/registry.ts': [
    { text: 'requires the', reason: "the token's scope: before any classroom is resolved" },
    {
      text: 'is not available to Ask Moji',
      reason: 'a surface hidden from the client: before any classroom',
    },
    {
      text: 'is not available in a class opened from an LMS',
      reason:
        'a surface that names no classroom, refused to a confined token: before any classroom',
    },
  ],
  'tools/feedback.ts': [
    {
      text: 'your own posts',
      reason: 'the feedback board has no classroom and writes no audit rows (#739)',
    },
    {
      text: 'your own comments',
      reason: 'the feedback board has no classroom and writes no audit rows (#739)',
    },
  ],
  'tools/pageSections.ts': [
    {
      text: 'TEACHING_TEAM',
      reason: 'staff unlocking a section they already see: nothing to refuse them',
    },
  ],
  'tools/settings.ts': [
    {
      text: 'MCP_GITHUB_SIGN_IN_AGAIN_MESSAGE',
      reason: 'upstream: Github no longer accepts the token',
    },
    {
      text: 'error.message, error.code',
      reason: 'upstream: Github says the caller does not own the org',
    },
  ],
  'tools/classroomCreate.ts': [
    {
      text: 'GITHUB_SIGN_IN_REQUIRED_MESSAGE',
      reason: 'the create has no classroom yet: the caller has no Github token',
    },
    {
      text: 'GITHUB_SIGN_IN_AGAIN_MESSAGE',
      reason: 'the create has no classroom yet: Github no longer accepts the token',
    },
    {
      text: 'NOT_ACTIVE_CLASS',
      reason: 'the create has no classroom yet: the class to archive is not one of theirs',
    },
  ],
  'tools/pageComments.ts': [
    {
      text: 'error.message, error.code',
      reason: 'by the service code it passes on (CLASSROOM_LOCKED, NOT_AUTHOR, NOT_TEACHING_TEAM)',
    },
  ],
};

/**
 * `file` (from src) → the kind expression of each `new ToolError(<expr>, …)`
 * there, and how what it builds is classified.
 */
const DYNAMIC_KIND: Record<string, Array<{ kind: string; reason: string }>> = {
  'mcp/registry.ts': [
    {
      kind: 'caller.kind',
      reason:
        'a service caller error (CALLER_ERROR_CODES, no forbidden kind), built after the refusal hook saw the original error',
    },
  ],
  'tools/pages.ts': [
    {
      kind: "error.reason === 'too_large' || error.reason === 'title_too_long' ? 'invalid_params' : 'internal'",
      reason: 'a page import failure: invalid_params or internal, never a refusal',
    },
  ],
  'tools/media.ts': [
    {
      kind: 'kind',
      reason:
        'mediaToolError: its only forbidden is PRO_REQUIRED, passed as the code (recorded: plan)',
    },
  ],
  'tools/classroomCreate.ts': [
    {
      kind: 'mapped.kind',
      reason:
        'a create refusal (CREATE_REFUSAL_ANSWERS): no classroom yet, so nothing is recorded, as on the web',
    },
  ],
  'tools/formTeams.ts': [
    {
      kind: 'mapped.kind',
      reason: 'TEAM_SET_ERRORS kinds are invalid_params, not_found or internal: never a refusal',
    },
  ],
};

/** The page comments service's forbidden codes, all recorded by code. */
const PAGE_COMMENT_CODES = ['CLASSROOM_LOCKED', 'NOT_AUTHOR', 'NOT_TEACHING_TEAM'];

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap(entry => {
    const full = path.join(dir, entry);
    if (statSync(full).isDirectory()) return entry === '__tests__' ? [] : sourceFiles(full);
    return entry.endsWith('.ts') && !entry.endsWith('.test.ts') ? [full] : [];
  });
}

interface Throw {
  file: string;
  text: string;
}

function forbiddenThrows(): Throw[] {
  const found: Throw[] = [];
  for (const full of sourceFiles(SRC)) {
    const source = stripComments(readFileSync(full, 'utf8'));
    for (const match of source.matchAll(/new\s+ToolError\(\s*'forbidden'/g)) {
      const open = source.indexOf('(', match.index);
      found.push({
        file: path.relative(SRC, full),
        text: source.slice(match.index, matchingClose(source, open)),
      });
    }
  }
  return found;
}

const throws = forbiddenThrows();

/** Every `new ToolError(<expression>, …)` in src (tests aside), by its kind expression. */
function dynamicKindThrows(): Array<{ file: string; kind: string }> {
  const found: Array<{ file: string; kind: string }> = [];
  for (const full of sourceFiles(SRC)) {
    const source = stripComments(readFileSync(full, 'utf8'));
    for (const match of source.matchAll(/new\s+ToolError\(\s*([^'\s,)][^,)]*)\s*,/g)) {
      found.push({ file: path.relative(SRC, full), kind: match[1].replace(/\s+/g, ' ').trim() });
    }
  }
  return found;
}

const dynamic = dynamicKindThrows();

function classify(t: Throw): string {
  // `refusal: 'x'`, or an expression choosing between such literals.
  const refusalExpr = /refusal:\s*([^}\n]+)/.exec(t.text)?.[1];
  if (refusalExpr) {
    const reasons = [...refusalExpr.matchAll(/'([a-z_]+)'/g)].map(m => m[1]);
    if (reasons.length === 0) return `refusal not written out: ${refusalExpr.trim()}`;
    const unknown = reasons.filter(r => !(REFUSAL_REASONS as readonly string[]).includes(r));
    return unknown.length
      ? `unknown refusal '${unknown.join("', '")}'`
      : `recorded:${reasons.join('|')}`;
  }
  const codes = [...t.text.matchAll(/'([A-Z][A-Z_]+)'/g)].map(m => m[1]);
  const mapped = codes.find(code => Object.hasOwn(REFUSAL_BY_CODE, code));
  if (mapped) return `recorded:${REFUSAL_BY_CODE[mapped]}`;
  const exempt = EXEMPT[t.file]?.find(e => t.text.includes(e.text));
  return exempt ? `exempt:${exempt.reason}` : 'unclassified';
}

describe('refusal audit manifest', () => {
  it('finds the throws, so this file cannot pass by finding nothing', () => {
    expect(throws.length).toBeGreaterThanOrEqual(40);
  });

  it('classifies every forbidden throw', () => {
    const problems = throws
      .map(t => ({ t, c: classify(t) }))
      .filter(({ c }) => !c.startsWith('recorded:') && !c.startsWith('exempt:'))
      .map(({ t, c }) => `${t.file}: ${c}: ${t.text.slice(0, 120).replace(/\s+/g, ' ')}`);
    expect(problems).toEqual([]);
  });

  it('lists no exemption that matches no throw', () => {
    const stale = Object.entries(EXEMPT).flatMap(([file, entries]) =>
      entries
        .filter(e => !throws.some(t => t.file === file && t.text.includes(e.text)))
        .map(e => `${file}: ${e.text}`)
    );
    expect(stale).toEqual([]);
  });

  it('lists every throw whose kind is not written out, and nothing else', () => {
    expect(dynamic.length).toBeGreaterThanOrEqual(3);
    const listed = Object.entries(DYNAMIC_KIND).flatMap(([file, entries]) =>
      entries.map(e => `${file}: ${e.kind}`)
    );
    const seen = dynamic.map(d => `${d.file}: ${d.kind}`);
    expect([...new Set(seen)].sort()).toEqual([...listed].sort());
  });

  it('records every code a passed-on service refusal can carry', () => {
    for (const code of [...PAGE_COMMENT_CODES, 'PRO_REQUIRED']) {
      expect(Object.hasOwn(REFUSAL_BY_CODE, code), code).toBe(true);
    }
  });

  it('looks codes up as own keys only', () => {
    expect(Object.hasOwn(REFUSAL_BY_CODE, 'constructor')).toBe(false);
  });

  it('maps codes only to reasons of the closed list (or the non-member row)', () => {
    const bad = Object.entries(REFUSAL_BY_CODE).filter(
      ([, reason]) =>
        reason !== 'not_member' && !(REFUSAL_REASONS as readonly string[]).includes(reason)
    );
    expect(bad).toEqual([]);
  });
});
