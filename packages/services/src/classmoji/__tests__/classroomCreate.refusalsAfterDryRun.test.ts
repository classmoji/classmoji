import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

/**
 * `REFUSALS_AFTER_DRY_RUN` stays complete: one row for every create refusal
 * (its type is a `Record` over `CreateRefusalReason`, and this checks the
 * same at run time), and the refusals the two creates give, read from their
 * source, are exactly `CREATE_REFUSAL_REASONS`, so a new refusal cannot be
 * added without a row. Then what `refusalsStillPossible` derives from it.
 */

const { CREATE_REFUSAL_REASONS, REFUSALS_AFTER_DRY_RUN, refusalsStillPossible } =
  await import('../classroomCreate.service.ts');

const SOURCE = readFileSync(new URL('../classroomCreate.service.ts', import.meta.url), 'utf8');

describe('REFUSALS_AFTER_DRY_RUN', () => {
  it('has one row, for both providers, per refusal reason and no other', () => {
    expect(Object.keys(REFUSALS_AFTER_DRY_RUN).sort()).toEqual([...CREATE_REFUSAL_REASONS].sort());
    for (const reason of CREATE_REFUSAL_REASONS) {
      expect(Object.keys(REFUSALS_AFTER_DRY_RUN[reason]).sort()).toEqual(['GITHUB', 'GITLAB']);
    }
  });

  it('lists exactly the reasons the two creates refuse with', () => {
    const given = new Set([...SOURCE.matchAll(/refuse\(\s*'([a-z_]+)'/g)].map(match => match[1]));
    // The plan limit's two refusals come through their own helpers.
    if (/limitRefusal\(/.test(SOURCE)) given.add('active_class_limit');
    if (/refuse\('not_active_class'|gateRefusal\(/.test(SOURCE)) given.add('not_active_class');
    expect([...given].sort()).toEqual([...CREATE_REFUSAL_REASONS].sort());
  });

  it('gives every row a reason in words', () => {
    for (const reason of CREATE_REFUSAL_REASONS) {
      for (const row of Object.values(REFUSALS_AFTER_DRY_RUN[reason])) {
        const words = 'settled' in row ? row.settled : row.why;
        expect(words.length, reason).toBeGreaterThan(5);
      }
    }
  });

  it('settles only what follows from the request alone', () => {
    const settledFor = (provider: 'GITHUB' | 'GITLAB') =>
      CREATE_REFUSAL_REASONS.filter(r => 'settled' in REFUSALS_AFTER_DRY_RUN[r][provider]);
    expect(settledFor('GITHUB')).toEqual([
      'name_required',
      'empty_slug',
      'gitlab_group_required',
      'gitlab_not_connected',
      'gitlab_unreachable',
      'not_group_admin',
      'gitlab_subgroup_exists',
      'gitlab_subgroup_failed',
    ]);
    expect(settledFor('GITLAB')).toEqual([
      'name_required',
      'empty_slug',
      'no_github_token',
      'user_not_found',
      'git_org_not_found',
      'not_org_admin',
      'org_admin_check_failed',
      'github_app_not_connected',
      'github_org_renamed',
      'github_rate_limited',
      'content_repo_taken',
      'content_repo_exists',
      'content_repo_race',
      'gitlab_group_required',
    ]);
  });
});

describe('refusalsStillPossible', () => {
  it('on Gitlab, always the subgroup outcomes and what is read again', () => {
    expect(refusalsStillPossible('GITLAB', { import: false, archive: false })).toEqual([
      'active_class_limit',
      'slug_taken',
      'gitlab_not_connected',
      'gitlab_unreachable',
      'not_group_admin',
      'gitlab_subgroup_exists',
      'gitlab_subgroup_failed',
    ]);
  });

  it('adds import_refused with an import and not_active_class with a class to archive', () => {
    for (const provider of ['GITHUB', 'GITLAB'] as const) {
      const plain = refusalsStillPossible(provider, { import: false, archive: false });
      expect(plain).not.toContain('import_refused');
      expect(plain).not.toContain('not_active_class');
      expect(refusalsStillPossible(provider, { import: true, archive: false })).toEqual(
        CREATE_REFUSAL_REASONS.filter(r => plain.includes(r) || r === 'import_refused')
      );
      expect(refusalsStillPossible(provider, { import: false, archive: true })).toEqual(
        CREATE_REFUSAL_REASONS.filter(r => plain.includes(r) || r === 'not_active_class')
      );
    }
  });
});
