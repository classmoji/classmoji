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

  /**
   * The body of one create, from its implementation's signature to the end
   * of the function, with comments removed: not the helpers, not the dry
   * run's own steps, not the documentation.
   */
  const bodyOf = (name: 'createGithub' | 'createGitlab') => {
    const start = SOURCE.indexOf(`export async function ${name}({`);
    expect(start, name).toBeGreaterThan(-1);
    const end = SOURCE.indexOf('\n}\n', start);
    expect(end, name).toBeGreaterThan(start);
    return SOURCE.slice(start, end)
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/^\s*\/\/.*$/gm, '');
  };

  /** The reasons a body refuses with: directly, or through the plan limit's helpers. */
  const reasonsIn = (body: string) => {
    const given = new Set([...body.matchAll(/refuse\(\s*'([a-z_]+)'/g)].map(match => match[1]));
    if (/limitRefusal\(/.test(body)) given.add('active_class_limit');
    if (/gateRefusal\(/.test(body)) {
      given.add('active_class_limit');
      given.add('not_active_class');
    }
    return given;
  };

  it('lists exactly the reasons the two creates refuse with', () => {
    const github = reasonsIn(bodyOf('createGithub'));
    const gitlab = reasonsIn(bodyOf('createGitlab'));
    // Not vacuous: each body gives many.
    expect(github.size).toBeGreaterThanOrEqual(15);
    expect(gitlab.size).toBeGreaterThanOrEqual(10);
    expect([...new Set([...github, ...gitlab])].sort()).toEqual([...CREATE_REFUSAL_REASONS].sort());
  });

  it("settles nothing a provider's create actually refuses with, but what the request decides", () => {
    for (const [provider, name] of [
      ['GITHUB', 'createGithub'],
      ['GITLAB', 'createGitlab'],
    ] as const) {
      const notOurs = CREATE_REFUSAL_REASONS.filter(r => {
        const row = REFUSALS_AFTER_DRY_RUN[r][provider];
        return 'settled' in row && /^not a (Github|Gitlab) refusal$/.test(row.settled);
      });
      for (const reason of reasonsIn(bodyOf(name))) {
        expect(notOurs, `${provider} refuses ${reason}`).not.toContain(reason);
      }
    }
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
