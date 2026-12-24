#!/usr/bin/env node
// scripts/check-docs.mjs - the documentation does not drift from the repository.
//
// What it checks (each failure names the file and what to do):
//   1. Site docs links: every `/docs/...` link in a docs page, and every
//      `slug` in the Starlight sidebar (apps/site/astro.config.mjs), points at
//      a page that exists.
//   2. Sidebar coverage: every docs page is in the sidebar, except the section
//      index pages listed in UNLISTED below.
//   3. Fixture copies: the docs pages copied for the MDX extraction test
//      (packages/services/src/content/extract/__tests__/fixtures/docs) are
//      byte-identical to the live pages. Fix with `--fix-fixtures`.
//   4. File references: a `docs/<file>.md` path named in a Markdown file or a
//      source comment exists, and so does a relative Markdown link.
//   5. Environment variables: every variable in .env.example is named in the
//      self-hosting environment variables page.
//
// Run by `npm run lint` and by .github/workflows/pr-docs-check.yml. Plain Node,
// no dependencies. Outside a git checkout it checks nothing and exits 0 (it
// lists files with `git ls-files`).

import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, readFileSync } from 'node:fs';
import { dirname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const DOCS_ROOT = 'apps/site/src/content/docs';
const SIDEBAR_FILE = 'apps/site/astro.config.mjs';
const FIXTURES_ROOT = 'packages/services/src/content/extract/__tests__/fixtures/docs';
const ENV_EXAMPLE = '.env.example';
const ENV_PAGE = `${DOCS_ROOT}/docs/self-hosting/environment-variables.mdx`;

/** Docs pages that are deliberately not sidebar entries (slug form). */
const UNLISTED = new Set(['docs/instructors', 'docs/students']);

/** Files whose `docs/...md` strings are test data, not references. */
const NOT_REFERENCES = new Set(['apps/mcp/src/tools/__tests__/askMoji.test.ts']);

/** Variables in .env.example that the environment page need not name. */
const ENV_EXEMPT = new Set([]);

const fixFixtures = process.argv.includes('--fix-fixtures');

function gitFiles(...patterns) {
  try {
    return execFileSync('git', ['ls-files', '-z', '--', ...patterns], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
    })
      .split('\0')
      .filter(Boolean)
      .concat(untracked(patterns));
  } catch {
    return null;
  }
}

/** New files not yet added count too, so the check is right before a commit. */
function untracked(patterns) {
  return execFileSync(
    'git',
    ['ls-files', '-z', '--others', '--exclude-standard', '--', ...patterns],
    { cwd: REPO_ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }
  )
    .split('\0')
    .filter(Boolean);
}

const read = file => readFileSync(join(REPO_ROOT, file), 'utf8');
const exists = file => existsSync(join(REPO_ROOT, file));
const lineOf = (text, index) => text.slice(0, index).split('\n').length;

const problems = [];
const fail = (file, line, message) => problems.push(`${file}${line ? `:${line}` : ''}: ${message}`);

const pageFiles = gitFiles(`${DOCS_ROOT}/*.mdx`, `${DOCS_ROOT}/*.md`);
if (pageFiles === null) process.exit(0);

/** `apps/site/src/content/docs/docs/a/b.mdx` -> `docs/a/b`; `.../index.mdx` -> its folder. */
function slugOf(file) {
  return file
    .slice(DOCS_ROOT.length + 1)
    .replace(/\.mdx?$/, '')
    .replace(/(^|\/)index$/, '')
    .replace(/\/$/, '');
}
const pages = pageFiles.filter(exists);
const slugs = new Set(pages.map(slugOf));

// 1. Links between docs pages, and sidebar slugs.
for (const file of pages) {
  const text = read(file);
  for (const match of text.matchAll(/(?:\]\(|href=["'])(\/docs(?:\/[^)"'#?\s]*)?)/g)) {
    const slug = match[1].replace(/^\//, '').replace(/\/$/, '');
    if (!slugs.has(slug)) {
      fail(file, lineOf(text, match.index), `link to /${slug}, which is not a docs page`);
    }
  }
}

const sidebar = read(SIDEBAR_FILE);
const sidebarSlugs = new Set();
for (const match of sidebar.matchAll(/slug:\s*['"]([^'"]+)['"]/g)) {
  sidebarSlugs.add(match[1]);
  if (!slugs.has(match[1])) {
    fail(SIDEBAR_FILE, lineOf(sidebar, match.index), `sidebar slug '${match[1]}' has no page`);
  }
}

// 2. Every page is reachable from the sidebar.
for (const file of pages) {
  const slug = slugOf(file);
  if (!sidebarSlugs.has(slug) && !UNLISTED.has(slug)) {
    fail(file, 0, `not in the sidebar (${SIDEBAR_FILE}); add it, or list it in UNLISTED here`);
  }
}

// 3. Fixture copies of docs pages.
for (const fixture of gitFiles(`${FIXTURES_ROOT}/*.mdx`).filter(exists)) {
  const live = join(DOCS_ROOT, 'docs', fixture.slice(FIXTURES_ROOT.length + 1));
  if (!exists(live)) {
    fail(fixture, 0, `is a copy of ${live}, which no longer exists`);
  } else if (read(fixture) !== read(live)) {
    if (fixFixtures) {
      copyFileSync(join(REPO_ROOT, live), join(REPO_ROOT, fixture));
      process.stdout.write(`re-copied ${fixture}\n`);
    } else {
      fail(
        fixture,
        0,
        `differs from ${live}; run \`node scripts/check-docs.mjs --fix-fixtures\`, then the services mdx test`
      );
    }
  }
}

// 4. References to documentation files.
const referrers = gitFiles(
  '*.md',
  '*.mdx',
  '*.ts',
  '*.tsx',
  '*.js',
  '*.mjs',
  '*.css',
  '*.yml',
  '*.sh'
)
  .filter(exists)
  .filter(
    file =>
      !file.startsWith(FIXTURES_ROOT) &&
      !NOT_REFERENCES.has(file) &&
      file !== 'scripts/check-docs.mjs'
  );

for (const file of referrers) {
  const text = read(file);
  for (const match of text.matchAll(/(?<![\w./-])docs\/[\w./-]+\.md\b/g)) {
    if (!exists(match[0])) {
      fail(file, lineOf(text, match.index), `names ${match[0]}, which does not exist`);
    }
  }
  if (!file.endsWith('.md')) continue;
  // Relative Markdown links, outside fenced code.
  const prose = text.replace(/```[\s\S]*?```/g, block => block.replace(/[^\n]/g, ' '));
  for (const match of prose.matchAll(/\]\((\.{1,2}\/[^)#\s]+|[\w-][\w./-]*\.md)(#[^)\s]*)?\)/g)) {
    const target = normalize(join(dirname(file), decodeURIComponent(match[1])));
    if (!target.startsWith('..') && !exists(target)) {
      fail(file, lineOf(prose, match.index), `links to ${match[1]}, which does not exist`);
    }
  }
}

// 5. Environment variables.
if (exists(ENV_EXAMPLE) && exists(ENV_PAGE)) {
  const envPage = read(ENV_PAGE);
  const example = read(ENV_EXAMPLE);
  const seen = new Set();
  for (const match of example.matchAll(/^#?\s*([A-Z][A-Z0-9_]{2,})=/gm)) {
    const name = match[1];
    if (seen.has(name) || ENV_EXEMPT.has(name)) continue;
    seen.add(name);
    if (!new RegExp(`\\b${name}\\b`).test(envPage)) {
      fail(ENV_EXAMPLE, lineOf(example, match.index), `${name} is not in ${ENV_PAGE}`);
    }
  }
}

if (problems.length > 0) {
  console.error(`check-docs: ${problems.length} problem${problems.length === 1 ? '' : 's'}\n`);
  for (const problem of problems) console.error(`  ${problem}`);
  process.exit(1);
}
process.stdout.write(
  `check-docs: ${pages.length} docs pages, links, fixtures and references are in step\n`
);
