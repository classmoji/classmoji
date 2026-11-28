/**
 * Every `forbidden` this server throws is classified for the audit log, so a
 * new refusal cannot ship without someone deciding whether it is recorded.
 *
 * Read from disk, comments left out: each `new ToolError('forbidden', …)` in
 * src (tests aside) is recorded by the registry's refusal hook
 * (mcp/refusalAudit.ts) when it sets a `refusal` from REFUSAL_REASONS, or
 * passes a code REFUSAL_BY_CODE maps; otherwise it must be listed in EXEMPT
 * (file and a piece of its text) with the reason it writes nothing. An entry
 * that no longer matches a throw fails too. A check of the text, not of a
 * run; refusalAudit.registry.test.ts runs the hook.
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
  'tools/pageComments.ts': [
    {
      text: 'error.message, error.code',
      reason: 'by the service code it passes on (CLASSROOM_LOCKED, NOT_AUTHOR, NOT_TEACHING_TEAM)',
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

function classify(t: Throw): string {
  const refusal = /refusal:\s*'([a-z_]+)'/.exec(t.text)?.[1];
  if (refusal) {
    return (REFUSAL_REASONS as readonly string[]).includes(refusal)
      ? `recorded:${refusal}`
      : `unknown refusal '${refusal}'`;
  }
  const codes = [...t.text.matchAll(/'([A-Z][A-Z_]+)'/g)].map(m => m[1]);
  const mapped = codes.find(code => REFUSAL_BY_CODE[code]);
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

  it('records every code a passed-on service refusal can carry', () => {
    for (const code of [...PAGE_COMMENT_CODES, 'PRO_REQUIRED']) {
      expect(REFUSAL_BY_CODE[code], code).toBeTruthy();
    }
  });

  it('maps codes only to reasons of the closed list (or the non-member row)', () => {
    const bad = Object.entries(REFUSAL_BY_CODE).filter(
      ([, reason]) =>
        reason !== 'not_member' && !(REFUSAL_REASONS as readonly string[]).includes(reason)
    );
    expect(bad).toEqual([]);
  });
});
