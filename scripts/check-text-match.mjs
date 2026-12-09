#!/usr/bin/env node
// scripts/check-text-match.mjs - a case-insensitive match is written in one
// place: `equalsIgnoringCase` (packages/database/textMatch.ts).
//
// Outside tests, the value `insensitive` ('…', "…", `…` or `.insensitive`) may
// appear only in that helper and in the pattern searches listed below, which
// use `contains` / `startsWith` / `endsWith`; and in those, never within a few
// lines of an `equals`. How the filter object is written (one line or several,
// key order, shorthand, a shared object spread in) does not matter: the value
// is found wherever it is. Prose such as "case-insensitive" is not the value.
//
// Run by `npm run lint`, and by packages/database's textMatchGuard.test.ts.
// Plain Node, no dependencies. Outside a git checkout it checks nothing and
// exits 0 (it lists files with `git grep`).

import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));

const HELPER = 'packages/database/textMatch.ts';
const SELF = 'scripts/check-text-match.mjs';

/** Pattern searches over text (`contains`, `startsWith`, `endsWith`). */
const PATTERN_SEARCHES = [
  'apps/admin/app/routes/_shell.classrooms/route.server.ts',
  'apps/admin/app/routes/_shell.feedback/route.server.ts',
  'apps/admin/app/routes/_shell.ops.delivery/route.server.ts',
  'apps/admin/app/routes/_shell.people/route.server.ts',
  'apps/admin/app/routes/api.search/route.ts',
  'packages/services/src/classmoji/feedback.service.ts',
  'packages/services/src/classmoji/formResponse.service.ts',
];

/** The value as code writes it. */
const INSENSITIVE = /['"`]insensitive['"`]|\.insensitive(?![\w$])/;
const NEAR = 3;
const HOW =
  'Match exactly, ignoring case, with equalsIgnoringCase (@classmoji/database/text-match).';

const git = args =>
  execFileSync('git', args, {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });

/** A test by its own name (`x.test.ts`, `x.spec.tsx`); a route folder such as `api.test.x/` is not. */
const isTestFile = file => /\.(test|spec)\.[^./]+$/.test(file.split('/').pop() ?? '');

/** Source files (tracked or new, never tests) that hold the value. */
const filesHoldingInsensitive = () => {
  const pattern = `['"\`]insensitive['"\`]|\\.insensitive([^A-Za-z0-9_$]|$)`;
  const paths = ['*.ts', '*.tsx', '*.js', '*.mjs', '*.cjs'];
  const notTests = [':!**/__tests__/**', ':!**/tests/**'];
  try {
    return git(['grep', '--untracked', '-lE', pattern, '--', ...paths, ...notTests])
      .split('\n')
      .filter(Boolean)
      .filter(file => !isTestFile(file));
  } catch (error) {
    if (error.status === 1) return []; // no file matches
    throw error;
  }
};

const inGitCheckout = (() => {
  try {
    return git(['rev-parse', '--is-inside-work-tree']).trim() === 'true';
  } catch {
    return false;
  }
})();

if (!inGitCheckout) {
  process.stdout.write('check-text-match: not a git checkout, nothing checked.\n');
  process.exit(0);
}

const holding = filesHoldingInsensitive();
const failures = [];

const allowed = new Set([HELPER, SELF, ...PATTERN_SEARCHES]);
const elsewhere = holding.filter(file => !allowed.has(file));
if (elsewhere.length > 0) {
  failures.push(
    `only in the helper and the listed pattern searches: ${HOW} Found 'insensitive' in: ${elsewhere.join(', ')}`
  );
}

const held = new Set(holding);
const stale = PATTERN_SEARCHES.filter(file => !held.has(file));
if (stale.length > 0) {
  failures.push(
    `every listed file still searches: Remove from PATTERN_SEARCHES in scripts/check-text-match.mjs: ${stale.join(', ')}`
  );
}

const beside = [];
for (const file of PATTERN_SEARCHES) {
  let text;
  try {
    text = readFileSync(`${REPO_ROOT}${file}`, 'utf8');
  } catch {
    continue; // a listed file that is gone is reported above
  }
  const lines = text.split('\n');
  lines.forEach((line, i) => {
    if (!INSENSITIVE.test(line)) return;
    const around = lines.slice(Math.max(0, i - NEAR), i + NEAR + 1).join('\n');
    if (/\bequals\b/.test(around)) beside.push(`${file}:${i + 1}`);
  });
}
if (beside.length > 0) {
  failures.push(
    `never beside an equals in the listed pattern searches: ${HOW} An exact match next to: ${beside.join(', ')}`
  );
}

if (failures.length > 0) {
  for (const failure of failures) console.error(`check-text-match failed, ${failure}`);
  process.exit(1);
}
process.stdout.write('check-text-match: case-insensitive matches go through equalsIgnoringCase.\n');
