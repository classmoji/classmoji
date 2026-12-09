/**
 * templateImport.service pure helpers: parseTemplateRef, formatTemplateRef,
 * templateRefKey, groupTemplateRefs, templateNameCandidates, formatWarning,
 * parseSecondaryRateLimit.
 * No DB/GitHub — the orchestrator's IO paths are out of scope here (repo
 * pure-only test convention). The runtime-heavy imports the service pulls in at
 * module load are stubbed so importing it is cheap.
 */

import { describe, it, expect, vi } from 'vitest';

vi.mock('@classmoji/database', () => ({ default: () => ({}) }));
vi.mock('../../content/ContentService.ts', () => ({ ContentService: {} }));
vi.mock('../../git/index.ts', () => ({ getGitProvider: vi.fn() }));

const { lookupKnownTemplate, templateNameCandidates, parseSecondaryRateLimit } =
  await import('../templateImport.service.ts');
// The rule the copy phase, the plan and the create wizard share.
const {
  parseTemplateRef,
  formatTemplateRef,
  templateRefKey,
  groupTemplateRefs,
  formatWarning,
  templateCopyForecast,
  templateReaderFor,
} = await import('@classmoji/utils/import-templates');

describe('parseTemplateRef', () => {
  it('splits the canonical owner-qualified form the repo form writes', () => {
    expect(parseTemplateRef('cs101-org/lab1-template', 'fallback')).toEqual({
      owner: 'cs101-org',
      name: 'lab1-template',
    });
  });

  it('resolves a bare name (repo_create over MCP allows it) against the fallback owner', () => {
    expect(parseTemplateRef('lab1-template', 'src-org')).toEqual({
      owner: 'src-org',
      name: 'lab1-template',
    });
  });

  it('trims surrounding whitespace and stray slashes', () => {
    expect(parseTemplateRef('  org/lab1  ', 'x')).toEqual({ owner: 'org', name: 'lab1' });
    expect(parseTemplateRef('/org/lab1/', 'x')).toEqual({ owner: 'org', name: 'lab1' });
    expect(parseTemplateRef('org / lab1', 'x')).toEqual({ owner: 'org', name: 'lab1' });
  });

  it('recovers a half-written ref as a bare name — the read then 404s and keeps the link', () => {
    expect(parseTemplateRef('org/', 'fallback')).toEqual({ owner: 'fallback', name: 'org' });
  });

  it('returns null for empty, whitespace-only, or absent refs', () => {
    expect(parseTemplateRef('', 'org')).toBeNull();
    expect(parseTemplateRef('   ', 'org')).toBeNull();
    expect(parseTemplateRef(null, 'org')).toBeNull();
    expect(parseTemplateRef(undefined, 'org')).toBeNull();
  });

  it('returns null for a bare name with no fallback owner to resolve against', () => {
    expect(parseTemplateRef('lab1', '')).toBeNull();
  });

  it('reads a nested Gitlab group path as the owner (split on the last slash)', () => {
    expect(parseTemplateRef('cs/templates/lab1', 'x')).toEqual({
      owner: 'cs/templates',
      name: 'lab1',
    });
  });

  it('returns null for a URL, which is not a ref', () => {
    expect(parseTemplateRef('https://github.com/org/lab1', 'x')).toBeNull();
  });
});

describe('formatTemplateRef', () => {
  it("always produces owner/name — the format every template.split('/') consumer needs", () => {
    expect(formatTemplateRef({ owner: 'org', name: 'lab1' })).toBe('org/lab1');
  });
});

describe('templateRefKey', () => {
  it('lowercases both halves (GitHub logins and repo names are case-insensitive)', () => {
    expect(templateRefKey({ owner: 'CS101-Org', name: 'Lab1' })).toBe('cs101-org/lab1');
    expect(templateRefKey({ owner: 'cs101-org', name: 'lab1' })).toBe(
      templateRefKey({ owner: 'CS101-ORG', name: 'LAB1' })
    );
  });
});

describe('groupTemplateRefs', () => {
  it('collapses rows sharing one template into a single group', () => {
    const groups = groupTemplateRefs(
      [{ template: 'src/lab1' }, { template: 'src/lab1' }, { template: 'src/lab2' }],
      'src'
    );
    expect(groups).toHaveLength(2);
    expect(groups[0]).toEqual({ ref: { owner: 'src', name: 'lab1' }, rawRefs: ['src/lab1'] });
    expect(groups[1]!.ref.name).toBe('lab2');
  });

  it('groups bare and owner-qualified spellings of the same repo, keeping both raw refs', () => {
    const groups = groupTemplateRefs([{ template: 'lab1' }, { template: 'src/lab1' }], 'src');
    expect(groups).toHaveLength(1);
    expect(groups[0]!.ref).toEqual({ owner: 'src', name: 'lab1' });
    // Relinks match on the exact stored strings, so BOTH spellings are retained.
    expect(groups[0]!.rawRefs).toEqual(['lab1', 'src/lab1']);
  });

  it('groups case-variant spellings but keeps each distinct raw ref', () => {
    const groups = groupTemplateRefs([{ template: 'Src/Lab1' }, { template: 'src/lab1' }], 'src');
    expect(groups).toHaveLength(1);
    expect(groups[0]!.rawRefs).toEqual(['Src/Lab1', 'src/lab1']);
  });

  it('does not repeat an identical raw ref in rawRefs', () => {
    const groups = groupTemplateRefs([{ template: 'src/lab1' }, { template: 'src/lab1' }], 'src');
    expect(groups[0]!.rawRefs).toEqual(['src/lab1']);
  });

  it('skips null and empty templates', () => {
    expect(
      groupTemplateRefs([{ template: null }, { template: '' }, { template: '  ' }], 'src')
    ).toEqual([]);
  });

  it('keeps templates owned by a third org as their own group (the caller warns)', () => {
    const groups = groupTemplateRefs([{ template: 'other-org/lab1' }, { template: 'lab1' }], 'src');
    expect(groups).toHaveLength(2);
    expect(groups.map(g => g.ref.owner)).toEqual(['other-org', 'src']);
  });
});

describe('templateNameCandidates', () => {
  it('prefers the original name, then the namespace-qualified one, then numbers', () => {
    expect(templateNameCandidates('lab1-template', 'cs101-w26', 4)).toEqual([
      'lab1-template',
      'lab1-template-cs101-w26',
      'lab1-template-cs101-w26-2',
      'lab1-template-cs101-w26-3',
    ]);
  });

  it('skips the duplicate namespaced entry when there is no namespace', () => {
    expect(templateNameCandidates('lab1', '', 3)).toEqual(['lab1', 'lab1-2', 'lab1-3']);
  });

  it('never emits a duplicate candidate', () => {
    const candidates = templateNameCandidates('lab1', 'w26', 8);
    expect(new Set(candidates).size).toBe(candidates.length);
  });

  it("clamps every candidate to GitHub's 100-character repo-name limit", () => {
    const candidates = templateNameCandidates('a'.repeat(120), 'b'.repeat(40), 5);
    for (const candidate of candidates) {
      expect(candidate.length).toBeLessThanOrEqual(100);
    }
    expect(candidates[0]).toBe('a'.repeat(100));
    // Name and namespaced form clamp to the same 100 chars — deduped, so the
    // numbered variants start immediately rather than re-probing a dead name.
    expect(candidates[1]!.endsWith('-2')).toBe(true);
    expect(new Set(candidates).size).toBe(candidates.length);
  });

  it('honours the candidate limit', () => {
    expect(templateNameCandidates('lab1', 'w26', 1)).toEqual(['lab1']);
    expect(templateNameCandidates('lab1', 'w26')).toHaveLength(10);
  });
});

describe('formatWarning', () => {
  it('joins scope and detail', () => {
    expect(formatWarning('template src/lab1', 'skipped')).toBe('template src/lab1: skipped');
  });

  it('truncates detail past 200 characters with an ellipsis', () => {
    const warning = formatWarning('scope', 'x'.repeat(250));
    expect(warning).toBe(`scope: ${'x'.repeat(200)}…`);
  });

  it('leaves detail at the limit untouched', () => {
    expect(formatWarning('scope', 'x'.repeat(200))).toBe(`scope: ${'x'.repeat(200)}`);
  });
});

describe('templateReaderFor: whose installation reads a template', () => {
  const target = { provider: 'GITHUB', login: 'Target-Org' };
  const source = { provider: 'GITHUB', login: 'source-org' };

  it("reads the target's or the source's own templates, whatever their case", () => {
    expect(templateReaderFor('target-org', target, source)).toBe(target);
    expect(templateReaderFor('SOURCE-ORG', target, source)).toBe(source);
  });

  it('reads nothing of a third organization or a personal account', () => {
    expect(templateReaderFor('elsewhere', target, source)).toBeNull();
    expect(templateReaderFor('elsewhere', target, null)).toBeNull();
  });

  it("reads a Gitlab template in a group under the organization's, as that group", () => {
    const group = { provider: 'GITLAB', login: 'school' };
    expect(templateReaderFor('school/templates', group, null)).toEqual({
      provider: 'GITLAB',
      login: 'school/templates',
    });
    // A Github organization reads no deeper path.
    expect(templateReaderFor('source-org/sub', target, source)).toBeNull();
  });
});

describe('templateCopyForecast: what the template phase says before Github', () => {
  const targetOrg = { provider: 'GITHUB', login: 'target-org' };
  const sourceOrg = { provider: 'GITHUB', login: 'source-org' };

  it('warns once per template no installation reads, in the words the phase uses', () => {
    expect(
      templateCopyForecast({
        rows: [
          { template: 'elsewhere/lab' },
          { template: 'Elsewhere/LAB' },
          { template: 'source-org/hw' },
          // Bare: the source's own (the phase's fallback owner).
          { template: 'starter' },
          { template: null },
        ],
        sourceOrg,
        targetOrg,
      })
    ).toEqual({
      warnings: [
        'template elsewhere/lab: not readable from target-org — keeping the original link',
      ],
      readable: 2,
    });
  });

  it('keeps no more warnings than the phase does', () => {
    const rows = Array.from({ length: 60 }, (_, n) => ({ template: `elsewhere/t${n}` }));
    expect(templateCopyForecast({ rows, sourceOrg, targetOrg }).warnings).toHaveLength(50);
  });
});

/**
 * parseSecondaryRateLimit encodes the fix for a real production stall: creating
 * ~14 template duplicates back-to-back tripped GitHub's secondary content-
 * creation limit, and the next create sat in octokit's backoff for 30+ minutes.
 * The clock is injected so reset-header arithmetic is deterministic.
 */
describe('parseSecondaryRateLimit', () => {
  const err = (status: number, message: string, headers?: Record<string, unknown>): unknown => ({
    status,
    message,
    response: headers ? { headers } : undefined,
  });

  it('detects a named secondary-limit trip with no headers and uses the 60s default', () => {
    expect(parseSecondaryRateLimit(err(403, 'You have exceeded a secondary rate limit'))).toEqual({
      retryAfterMs: 60_000,
    });
  });

  it('detects the abuse-detection wording GitHub also uses', () => {
    expect(parseSecondaryRateLimit(err(403, 'triggered an abuse detection mechanism'))).toEqual({
      retryAfterMs: 60_000,
    });
  });

  it('honors retry-after on a 429', () => {
    expect(parseSecondaryRateLimit(err(429, 'Too Many Requests', { 'retry-after': '30' }))).toEqual(
      { retryAfterMs: 30_000 }
    );
  });

  it('treats a retry-after header alone as a trip even without the named message', () => {
    // GitHub does not always name the limit; an explicit retry-after is an
    // unambiguous "wait this long" and is enough on its own.
    expect(parseSecondaryRateLimit(err(403, 'Forbidden', { 'retry-after': '12' }))).toEqual({
      retryAfterMs: 12_000,
    });
  });

  it('does NOT treat x-ratelimit-reset alone as a trip', () => {
    // The anti-false-positive case: x-ratelimit-reset rides on nearly every
    // GitHub response, an ordinary permissions 403 included. If it could
    // DETECT, every 403 would be retried as though it were a rate limit.
    expect(
      parseSecondaryRateLimit(
        err(403, 'Resource not accessible by integration', { 'x-ratelimit-reset': '2000' })
      )
    ).toBeNull();
  });

  it('sizes the wait from x-ratelimit-reset once the message names the limit', () => {
    const nowMs = 1_900_000;
    expect(
      parseSecondaryRateLimit(
        err(403, 'secondary rate limit', { 'x-ratelimit-reset': '2000' }),
        nowMs
      )
    ).toEqual({ retryAfterMs: 100_000 });
  });

  it('prefers retry-after over x-ratelimit-reset when both are present', () => {
    expect(
      parseSecondaryRateLimit(
        err(403, 'secondary rate limit', { 'retry-after': '5', 'x-ratelimit-reset': '999999' }),
        0
      )
    ).toEqual({ retryAfterMs: 5_000 });
  });

  it('floors an already-past reset at 1s rather than retrying instantly', () => {
    expect(
      parseSecondaryRateLimit(
        err(403, 'secondary rate limit', { 'x-ratelimit-reset': '1000' }),
        5_000_000
      )
    ).toEqual({ retryAfterMs: 1000 });
  });

  it('caps an absurd retry-after so one bad header cannot park the job', () => {
    expect(
      parseSecondaryRateLimit(err(403, 'secondary rate limit', { 'retry-after': '9999' }))
    ).toEqual({ retryAfterMs: 120_000 });
  });

  it('reads headers case-insensitively', () => {
    expect(parseSecondaryRateLimit(err(429, 'slow down', { 'Retry-After': '7' }))).toEqual({
      retryAfterMs: 7_000,
    });
  });

  it('ignores a non-numeric retry-after and falls back to the default', () => {
    expect(
      parseSecondaryRateLimit(err(403, 'secondary rate limit', { 'retry-after': 'soon' }))
    ).toEqual({ retryAfterMs: 60_000 });
  });

  it('returns null for statuses that are not 403/429', () => {
    expect(parseSecondaryRateLimit(err(500, 'secondary rate limit'))).toBeNull();
    expect(parseSecondaryRateLimit(err(404, 'Not Found'))).toBeNull();
  });

  it('returns null for an ordinary 403 with no limit signal at all', () => {
    expect(parseSecondaryRateLimit(err(403, 'Must have admin rights to Repository'))).toBeNull();
  });

  it('returns null for non-object errors', () => {
    expect(parseSecondaryRateLimit(null)).toBeNull();
    expect(parseSecondaryRateLimit(undefined)).toBeNull();
    expect(parseSecondaryRateLimit('secondary rate limit')).toBeNull();
  });
});

describe('lookupKnownTemplate', () => {
  const ref = { owner: 'src-org', name: 'lab1-template' };
  const known = (sourceRef: string, newName: string, relinked = false) => ({
    sourceRef,
    newName,
    relinked,
  });

  it('returns the duplicate a previous run already made', () => {
    expect(
      lookupKnownTemplate(
        { 'src-org/lab1-template': 'lab1-template-26w' },
        ref,
        'tgt-org',
        'tgt-org'
      )
    ).toEqual(known('src-org/lab1-template', 'lab1-template-26w'));
  });

  it('matches case-insensitively and hands back the key as recorded', () => {
    expect(
      lookupKnownTemplate({ 'SRC-ORG/Lab1-Template': 'lab1-26w' }, ref, 'tgt-org', 'tgt-org')
    ).toEqual(known('SRC-ORG/Lab1-Template', 'lab1-26w'));
  });

  it('recognises a ref that already names the recorded copy, ignoring case', () => {
    expect(
      lookupKnownTemplate(
        { 'src-org/lab1-template': 'Lab1-26w' },
        { owner: 'TGT-ORG', name: 'lab1-26W' },
        'tgt-org',
        'tgt-org'
      )
    ).toEqual(known('src-org/lab1-template', 'Lab1-26w', true));
    // A repository of that name under another owner is not the copy.
    expect(
      lookupKnownTemplate(
        { 'src-org/lab1-template': 'lab1-26w' },
        { owner: 'src-org', name: 'lab1-26w' },
        'tgt-org',
        'tgt-org'
      )
    ).toBeNull();
  });

  it('resolves a bare key against the fallback owner', () => {
    expect(lookupKnownTemplate({ 'lab1-template': 'lab1-26w' }, ref, 'src-org', 'tgt-org')).toEqual(
      known('lab1-template', 'lab1-26w')
    );
    // Same bare key, but the fallback now names a different org — not a match.
    expect(
      lookupKnownTemplate({ 'lab1-template': 'lab1-26w' }, ref, 'tgt-org', 'tgt-org')
    ).toBeNull();
  });

  it('returns null for an unknown template, an absent map, or an empty name', () => {
    expect(
      lookupKnownTemplate({ 'src-org/other': 'other-26w' }, ref, 'tgt-org', 'tgt-org')
    ).toBeNull();
    expect(lookupKnownTemplate(undefined, ref, 'tgt-org', 'tgt-org')).toBeNull();
    expect(lookupKnownTemplate({}, ref, 'tgt-org', 'tgt-org')).toBeNull();
    expect(
      lookupKnownTemplate({ 'src-org/lab1-template': '' }, ref, 'tgt-org', 'tgt-org')
    ).toBeNull();
  });

  it('ignores unusable keys instead of throwing', () => {
    expect(lookupKnownTemplate({ '': 'x', 'a/b/c': 'y' }, ref, 'tgt-org', 'tgt-org')).toBeNull();
  });
});
