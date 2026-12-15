/**
 * Dashboard redesign scenario stress test — see
 * docs/plans/2026-11-30-dashboard-redesign-port-spec.md and the dashboard
 * scenario stress-test plan for why this exists.
 *
 * DEV-ONLY, intentionally NOT part of `npm run web:test:unit`. Its Playwright
 * project (`dashboard-scenarios`, playwright.config.ts) has no env-gate of
 * its own, so `.github/workflows/e2e.yml`'s "Run webapp E2E" step names
 * every OTHER project explicitly rather than a bare `playwright test` —
 * that is what actually keeps this out of CI; keep the two in sync.
 * - Requires `ENABLE_TEST_LOGIN=true` (the /test-login?as= route 404s
 *   otherwise) and a running dev stack with a seeded database — same
 *   requirement as every other dev-seed-*.js script.
 * - Before each (scenario, role) capture it shells out to
 *   `packages/database/scripts/dev-seed-dashboard-scenarios.js <scenario>`
 *   against the SAME database the running webapp is using, so a stale/wrong
 *   DATABASE_URL here silently seeds a different database than the one the
 *   browser is looking at. Reads `.dev-context` the same way the rest of
 *   this app's Playwright specs do (`tests/helpers/env.helpers.ts`).
 * - Not registered as a `--project=unit`-style suite: add its own Playwright
 *   project (`dashboard-scenarios`) to run it:
 *     npx playwright test --project=dashboard-scenarios
 *   from `apps/webapp`, with the dev stack already running and
 *   ENABLE_TEST_LOGIN=true in `.env`.
 * - Screenshots + a pass/fail manifest land in
 *   `test-results/dashboard-scenarios/` (gitignored, same as the rest of
 *   Playwright's own `test-results`/`playwright-report` output).
 *
 * Every "expected text" check here is SOFT (recorded into the manifest, never
 * thrown/asserted): this spec is a stress test looking for crashes, overflow
 * and data leaks across many scenarios, not a strict content assertion suite
 * — a wrong guess about exact UI copy should show up as a flagged check for a
 * human to look at, not fail the whole capture run.
 */
import { test } from '@playwright/test';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdirSync, writeFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { getDevContext } from '../helpers/env.helpers';

const execFileAsync = promisify(execFile);

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
// apps/webapp/tests/visual -> repo root
const REPO_ROOT = join(__dirname, '../../../..');
const SEED_SCRIPT = join(REPO_ROOT, 'packages/database/scripts/dev-seed-dashboard-scenarios.js');
const RESULTS_DIR = join(__dirname, '../../test-results/dashboard-scenarios');

/**
 * A Vite dev-server HMR artifact from this capture run itself ("Failed to
 * fetch manifest patches..."), unrelated to the app and not a real error —
 * excluded here so it never shows up as a flagged console error in the
 * manifest or the review gallery built from it.
 */
const isKnownBenignConsoleError = (text: string) => text.includes('Failed to fetch manifest patches');

type Role = 'owner' | 'teacher' | 'assistant' | 'student';

const ROLE_LOGIN: Record<Role, string> = {
  owner: 'fake-owner',
  teacher: 'fake-teacher',
  assistant: 'fake-ta',
  student: 'fake-student-1',
};
const ROLE_PREFIX: Record<Role, string> = {
  owner: 'admin',
  teacher: 'teacher',
  assistant: 'assistant',
  student: 'student',
};

/**
 * Mirrors `SCENARIO_CLASSROOM_SLUGS` in dev-seed-dashboard-scenarios.js — keep
 * the two in sync by hand (the seed script can't be imported here: its
 * `main()` runs unconditionally on import, reading `process.argv`, which
 * would misfire under Playwright's own argv).
 */
const SHARED_SCENARIO_SLUG = 'classmoji-dev-dash-scenario';
const SCENARIO_CLASSROOM_SLUGS: Record<string, string> = {
  'empty-week': 'classmoji-dev-dash-empty',
  'repo-only': 'classmoji-dev-dash-repo-only',
  'forms-only': 'classmoji-dev-dash-forms-only',
  'owner-banners': 'classmoji-dev-dash-banners',
};
const classroomSlugFor = (scenario: string) => SCENARIO_CLASSROOM_SLUGS[scenario] ?? SHARED_SCENARIO_SLUG;

interface ScenarioSpec {
  name: string;
  roles: Role[];
  narrow?: boolean;
  /** role -> soft text checks: `expect` should appear somewhere on the page, `refute` should not (data-leak-style checks). */
  checks?: (role: Role) => { expect?: string[]; refute?: string[] };
  /**
   * role -> a FolderTabBar tab button's exact accessible name to click before
   * checking/screenshotting, for a scenario whose entire point lives behind a
   * non-default tab (e.g. FeedbackResubmitCard defaults to "Feedback", not
   * "Regrade/Resubmit") — without this, the capture only ever shows each
   * card's default tab and the scenario's actual content is invisible in both
   * the checks and the screenshot. Re-clicked after every `setTheme` call,
   * since that reloads the page and resets tab state back to default.
   */
  activateTab?: (role: Role) => string | undefined;
}

const SCENARIOS: ScenarioSpec[] = [
  { name: 'empty-week', roles: ['owner', 'teacher', 'assistant', 'student'], narrow: true,
    checks: () => ({ expect: ['Nothing new'] }) },
  { name: 'repo-only', roles: ['student', 'owner'],
    checks: role => (role === 'student' ? { expect: ['Independent Project'] } : {}) },
  { name: 'dense-week', roles: ['owner', 'teacher', 'assistant', 'student'], narrow: true,
    checks: () => ({ expect: ['Linked Lists'] }) },
  { name: 'lecture-assessment-same-day', roles: ['owner', 'teacher', 'assistant', 'student'],
    checks: () => ({ expect: ['Recursion', 'Recursion and Backtracking'] }) },
  { name: 'generic-titles', roles: ['owner', 'teacher', 'assistant', 'student'],
    checks: () => ({ expect: ['Class', 'final exam'] }) },
  { name: 'lecture-today', roles: ['student', 'assistant'],
    checks: () => ({ expect: ['Binary Trees'] }) },
  { name: 'lecture-tomorrow', roles: ['student', 'assistant'],
    checks: () => ({ expect: ['Hash Tables'] }) },
  { name: 'lecture-later-this-week', roles: ['student', 'assistant'],
    checks: () => ({ expect: ['Graph Algorithms'] }) },
  { name: 'office-hours-only', roles: ['student', 'assistant'],
    checks: () => ({ refute: ['TA Office Hours'] }) },
  { name: 'many-daybook-rows', roles: ['owner', 'teacher', 'assistant', 'student'], narrow: true,
    checks: () => ({ expect: ['Arrays Assignment'] }) },
  { name: 'many-clauses', roles: ['owner', 'teacher', 'assistant', 'student'], narrow: true },
  { name: 'today-drafts-and-due', roles: ['owner', 'teacher', 'assistant'],
    checks: role =>
      role === 'assistant'
        ? { expect: ['Binary Search Assignment'], refute: ['still a draft'] }
        : { expect: ['Binary Search Assignment', 'still a draft'] } },
  { name: 'student-recent-grades', roles: ['student'],
    checks: () => ({ expect: ['Linked List Assignment', 'Quiz 1: Arrays'] }) },
  // The "Team" tab and its formed-team row were ReposTeamCard's, which no
  // longer renders here (replaced by RecentlyViewedCard) — only the week
  // summary's own "needs a team" clause is left to check.
  { name: 'student-team-formation', roles: ['student'],
    checks: () => ({ expect: ['Choose a team for Group Project'] }) },
  { name: 'student-regrade-requests', roles: ['student'],
    checks: () => ({ expect: ['Sorting Assignment'] }),
    activateTab: () => 'Regrade/Resubmit' },
  { name: 'owner-unpublished-due-soon', roles: ['owner', 'teacher', 'assistant'],
    checks: role =>
      role === 'owner'
        ? { expect: ['Recursion Assignment', 'Backtracking Assignment', 'set to open'] }
        : { refute: ['Recursion Assignment', 'Backtracking Assignment'] } },
  { name: 'grading-queue-empty', roles: ['assistant', 'owner', 'teacher'],
    checks: () => ({ expect: ['caught up'] }) },
  { name: 'grading-queue-full', roles: ['assistant', 'owner', 'teacher'] },
  // A draft page (linked to today's lecture) and an unpublished assignment
  // due this week: the owner sees both, the student neither.
  { name: 'student-drafts-hidden', roles: ['owner', 'student'],
    checks: role =>
      role === 'owner'
        ? { expect: ['Hash Table Internals', 'Heap Sort Assignment'] }
        : { refute: ['Hash Table Internals', 'Heap Sort Assignment'] } },
  { name: 'owner-banners', roles: ['owner'] },
  { name: 'forms-only', roles: ['student'],
    checks: () => ({ expect: ['Variables and Control Flow'] }) },
];

interface ManifestRow {
  scenario: string;
  role: Role;
  theme: 'light' | 'dark';
  viewport: 'desktop' | 'narrow';
  consoleErrors: string[];
  overflow: boolean;
  checks: { text: string; expected: boolean; found: boolean }[];
  screenshotPath: string;
}
const manifest: ManifestRow[] = [];

async function seedScenario(scenario: string, databaseUrl: string) {
  await execFileAsync('node', [SEED_SCRIPT, scenario], {
    env: { ...process.env, DATABASE_URL: databaseUrl },
    cwd: dirname(SEED_SCRIPT),
  });
}

/**
 * Sets the app's own dark-mode preference (`cm-tweaks` in localStorage) and
 * reloads — never forces the `.dark` class directly, matching this app's
 * established dark-mode verification convention. Also dismisses the global
 * feedback-board launch banner (`classmoji.feedbackLaunchBanner.dismissed`,
 * see `FeedbackLaunchBanner.tsx`) the same way a real click on it would, so
 * it never appears in a capture.
 */
async function setTheme(page: import('@playwright/test').Page, theme: 'light' | 'dark') {
  await page.evaluate(t => {
    const current = JSON.parse(window.localStorage.getItem('cm-tweaks') || '{}');
    window.localStorage.setItem(
      'cm-tweaks',
      JSON.stringify({
        theme: t,
        accent: '#21883d',
        background: 'default',
        uiFontSize: 17,
        translucentSidebar: false,
        uiContrast: 50,
        pointerCursors: true,
        _v: 2,
        ...current,
        ...{ theme: t }, // theme always wins over any stale stored value
      })
    );
    window.localStorage.setItem('classmoji.feedbackLaunchBanner.dismissed', '1');
  }, theme);
  await page.reload();
}

for (const scenario of SCENARIOS) {
  for (const role of scenario.roles) {
    test(`${scenario.name} / ${role}`, async ({ page }) => {
      const ctx = getDevContext();
      await seedScenario(scenario.name, ctx.databaseUrl);

      const classSlug = classroomSlugFor(scenario.name);
      const dashboardPath = `/${ROLE_PREFIX[role]}/${classSlug}/dashboard`;

      const consoleErrors: string[] = [];
      page.on('console', msg => {
        if (msg.type() === 'error' && !isKnownBenignConsoleError(msg.text())) {
          consoleErrors.push(msg.text());
        }
      });
      page.on('pageerror', err => {
        if (!isKnownBenignConsoleError(err.message)) consoleErrors.push(err.message);
      });

      await page.goto(
        `/test-login?as=${ROLE_LOGIN[role]}&redirect=${encodeURIComponent(dashboardPath)}`
      );
      // The dashboard's own Suspense fallback is an antd Skeleton; its
      // disappearance is the real "data resolved" signal (see
      // tests/helpers/wait.helpers.ts's own doc on why skeleton-absence
      // alone needs a concrete anchor too — the h1 is always present once
      // the route renders, Suspense or not).
      await page.locator('.ant-skeleton').first().waitFor({ state: 'detached', timeout: 20000 }).catch(() => {});
      await page.getByRole('heading', { level: 1 }).first().waitFor({ timeout: 15000 });

      const viewports: Array<'desktop' | 'narrow'> = scenario.narrow ? ['desktop', 'narrow'] : ['desktop'];
      const checks = scenario.checks?.(role) ?? {};

      for (const viewport of viewports) {
        if (viewport === 'narrow') await page.setViewportSize({ width: 390, height: 844 });
        else await page.setViewportSize({ width: 1440, height: 900 });

        // Light only — dark-mode capture dropped from this stress test per
        // the user's request; light is enough to review these scenarios.
        for (const theme of ['light'] as const) {
          await setTheme(page, theme);
          await page.getByRole('heading', { level: 1 }).first().waitFor({ timeout: 15000 });

          const tabLabel = scenario.activateTab?.(role);
          if (tabLabel) {
            await page.getByRole('button', { name: tabLabel, exact: true }).click();
          }

          const overflowOk = await page.evaluate(
            () => document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1
          );

          const checkResults: ManifestRow['checks'] = [];
          for (const text of checks.expect ?? []) {
            const found = (await page.getByText(text, { exact: false }).count()) > 0;
            checkResults.push({ text, expected: true, found });
          }
          for (const text of checks.refute ?? []) {
            const found = (await page.getByText(text, { exact: false }).count()) > 0;
            checkResults.push({ text, expected: false, found });
          }

          const dir = join(RESULTS_DIR, scenario.name);
          if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
          const fileName = `${role}-${theme}${viewport === 'narrow' ? '-narrow' : ''}.png`;
          const screenshotPath = join(dir, fileName);
          await page.screenshot({ path: screenshotPath, fullPage: true });

          manifest.push({
            scenario: scenario.name,
            role,
            theme,
            viewport,
            consoleErrors: [...consoleErrors],
            overflow: !overflowOk,
            checks: checkResults,
            screenshotPath,
          });
        }
      }
    });
  }
}

test.afterAll(() => {
  if (!existsSync(RESULTS_DIR)) mkdirSync(RESULTS_DIR, { recursive: true });
  writeFileSync(join(RESULTS_DIR, 'manifest.json'), JSON.stringify(manifest, null, 2));
});
