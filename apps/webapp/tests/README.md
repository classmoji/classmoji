# Webapp tests

The webapp has two suites:

- **Playwright end-to-end tests**, in this folder (`*.spec.ts`). They drive a browser against a running dev stack and a seeded database.
- **Vitest unit tests**, beside the code they test under `apps/webapp/app` (`*.test.ts`, `*.test.tsx`; config in `apps/webapp/vitest.config.ts`). They need no browser and no running server.

No pull-request workflow runs either one. The `E2E Tests` workflow (`.github/workflows/e2e.yml`) is manual-only, so run what your change touches before you open a pull request.

## Unit tests (Vitest)

```bash
# From the monorepo root
./scripts/devport.sh run npm run web:test:unit -w apps/webapp

# One file, from apps/webapp
npx vitest run app/__tests__/actionOrigins.test.ts
```

`./scripts/devport.sh run` points the command at the current checkout's database (the worktree's own in a devport worktree). The root `npm run test` runs these first, then the Playwright suite.

## End-to-end tests (Playwright)

### One-time setup

1. **Install the browser.** From `apps/webapp`: `npx playwright install chromium`.
2. **Turn on the test login.** In `.env`:

   ```bash
   ENABLE_TEST_LOGIN="true"
   ```

   The tests sign in through `/test-login`, which answers 404 unless `ENABLE_TEST_LOGIN` is `true` **and** `NODE_ENV` is `development` (`npm run dev` sets that). Never set `ENABLE_TEST_LOGIN` on a deployed environment.
3. **Add one token per role** to `.env`. These are not in `.env.example`:

   ```bash
   GITHUB_PROF_TOKEN="..."        # owner
   GITHUB_INSTRUCTOR_TOKEN="..."  # teacher
   GITHUB_TA_TOKEN="..."          # assistant
   GITHUB_STUDENT_TOKEN="..."     # student
   ```

   `/test-login` first looks for the account that has this token stored in the database, and the seed script below stores it. So for tests that stay inside the app, any four distinct strings work and GitHub is never called (CI uses made-up values). Use real GitHub personal access tokens only for specs that reach GitHub's API.
4. **Seed the database**, including the test users:

   ```bash
   npm run db:deploy
   npm run db:seed
   npx dotenv -e .env -- node packages/database/scripts/seed-test-user.js
   ```

   `db:seed` creates the dev classroom. `seed-test-user.js` is a second, required step: it creates one user per role in that classroom and stores each role's token, so `/test-login` resolves each role to a different person. It refuses to run if a token is unset or the classroom is missing. In a devport worktree, run all three through `./scripts/devport.sh run …` so they reach the worktree's database, not the main checkout's.

### Running

Start the stack first (`npm run dev` from the root). The tests read the webapp's URL and the database from `.dev-context`, which `npm run dev` writes, so they follow a devport's ports by themselves.

```bash
# From the monorepo root
npm run web:test          # the webapp's Playwright suite
npm run web:test:ui       # the same, in Playwright's interactive UI
npm run test              # every workspace's tests (slow)

# From apps/webapp
npx playwright test                              # everything
npx playwright test owner/dashboard.spec.ts      # one file
npx playwright test --project=owner-tests        # one project
npx playwright test --headed                     # with a visible browser
npx playwright test --debug owner/dashboard.spec.ts
```

Tests run serially (one worker): the specs share one database and a small set of users.

### Playwright projects

Defined in `apps/webapp/playwright.config.ts`. Every project except `dashboard-scenarios` depends on `auth-setup`.

| Project | Folder | Signed in as |
|---|---|---|
| `auth-setup` | `auth.setup.ts` | Runs first: signs in each role and saves its session |
| `owner-tests` | `tests/owner` | Owner |
| `teacher-tests` | `tests/teacher` | Teacher |
| `assistant-tests` | `tests/assistant` | Assistant |
| `student-tests` | `tests/student` | Student |
| `smoke-tests` | `tests/smoke` | Owner |
| `auth-tests` | `tests/auth` | Nobody: each spec manages its own sign-in |
| `access-control-tests` | `tests/access-control` | Set per `describe`; signed-out cases use a clean context |
| `regression-tests` | `tests/regression` | Owner by default; specs override per test |
| `mobile-tests` | `tests/mobile` | Student, on a Pixel 5 viewport (no specs yet) |
| `dashboard-scenarios` | `tests/visual` | Dev-only screenshot stress test; signs in per test with `/test-login?as=`. Not part of any CI run |

### Folder layout

```
tests/
├── auth.setup.ts         # Signs in each role through /test-login (runs first)
├── fixtures/
│   └── auth.fixture.ts   # `test` with authenticatedPage, testUser, testOrg
├── helpers/
│   ├── auth.helpers.ts       # Test users per role, dashboard URLs
│   ├── authCache.helpers.ts  # When a saved session may be reused
│   ├── env.helpers.ts        # .dev-context reader, classroom and user defaults
│   ├── prisma.helpers.ts     # A Prisma client on the test database
│   ├── repos.helpers.ts
│   ├── request.helpers.ts
│   └── wait.helpers.ts       # waitForDataLoad and friends
├── owner/                # Owner specs (assignments, grading, modules, pages, …)
├── teacher/
├── assistant/
├── student/
├── smoke/                # Critical paths
├── auth/                 # Sign-in flows
├── access-control/       # Role gating, signed-out access
├── regression/
├── visual/               # dashboard-scenarios (dev-only)
└── .auth/                # Saved sessions per role (generated, gitignored)
```

There are no shared mock files: specs talk to the real dev stack.

## How sign-in works

`auth.setup.ts` opens `/test-login?role=admin|teacher|ta|student` once per role. The route finds the user who holds that role's token, creates a session, and redirects to that role's dashboard. The session is saved to `tests/.auth/<role>.json`, and each project loads the file for its role (`storageState` in the config).

A saved session is reused for an hour, as long as it still belongs to the same user. Delete `tests/.auth/` to force a fresh sign-in, for example after `npm run db:reset`.

`/test-login?as=<github username>` signs in as any existing user without a token. It never creates a user.

### Test users and classroom

| Role | User | Token variable |
|---|---|---|
| owner | `prof-classmoji` (also Assistant and Student in the dev classroom) | `GITHUB_PROF_TOKEN` |
| teacher | `fake-teacher` | `GITHUB_INSTRUCTOR_TOKEN` |
| assistant | `fake-ta` | `GITHUB_TA_TOKEN` |
| student | `fake-student-1` | `GITHUB_STUDENT_TOKEN` |

The teacher, assistant and student hold that one role only, so a "refused for this role" assertion means something.

The classroom is `classmoji-dev-winter-2025` (name "Dev Classroom", git organization `dev-org`), created by `npm run db:seed`. Defaults live in `tests/helpers/env.helpers.ts`.

### Optional overrides

| Variable | Default | What it changes |
|---|---|---|
| `TEST_CLASSROOM` | `classmoji-dev-winter-2025` | Classroom slug in URLs (also read by `seed-test-user.js`) |
| `TEST_CLASSROOM_NAME` | `Dev Classroom` | Name matched on classroom cards |
| `TEST_GIT_ORG` | `dev-org` | Organization login matched on classroom cards |
| `TEST_USER_LOGIN`, `TEST_USER_ID` | `prof-classmoji`, `220514774` | The owner `seed-test-user.js` creates |
| `TEST_TEACHER_USER_LOGIN`, `TEST_TEACHER_USER_ID` | `fake-teacher`, `10000005` | The teacher |
| `TEST_TA_USER_LOGIN`, `TEST_TA_USER_ID` | `fake-ta`, `10000001` | The assistant |
| `TEST_STUDENT_USER_LOGIN`, `TEST_STUDENT_USER_ID` | `fake-student-1`, `10000002` | The student |
| `WEBAPP_URL`, `PAGES_URL`, `DATABASE_URL` | | Used when there is no `.dev-context` (CI) |

## Writing a new test

1. Put the spec in the folder of the role it runs as (`owner/`, `teacher/`, `assistant/`, `student/`). The fixture works out the role from the folder, and refuses a spec whose role it cannot tell.
2. Import the fixture: `import { test, expect } from '../fixtures/auth.fixture';`
3. Use `authenticatedPage` (already signed in), `testOrg` (the classroom slug) and `testUser`.
4. Call `waitForDataLoad()` after navigation.
5. For a rule about who may do something, test the refused role too, not only the allowed one.

```typescript
import { test, expect } from '../fixtures/auth.fixture';
import { waitForDataLoad } from '../helpers/wait.helpers';

test.describe('My Feature', () => {
  test.beforeEach(async ({ authenticatedPage: page, testOrg }) => {
    await page.goto(`/admin/${testOrg}/my-feature`);
    await waitForDataLoad(page);
  });

  test('does something', async ({ authenticatedPage: page }) => {
    await expect(page.getByText('Expected Text')).toBeVisible();
  });
});
```

## Troubleshooting

### `/test-login` answers 404

`ENABLE_TEST_LOGIN="true"` is missing from `.env`, or the dev server was not restarted after you added it.

### "GITHUB_PROF_TOKEN is not set" (or another role's token)

Add the four tokens to `.env`, run `seed-test-user.js` again, and restart the dev server.

### "User with GitHub ID … not found in database"

The token is not stored in this database, so the route asked GitHub who it belongs to. Run `seed-test-user.js` against the database the dev server uses (check `.dev-context`).

### Every test fails at sign-in after a database reset

The saved sessions in `tests/.auth/` point at sessions that no longer exist. Delete the folder and run again.

### Tests hit the wrong port or database

`.dev-context` is from another run. Start `npm run dev` in this checkout and run the tests from it.

### "Element not found" and flaky tests

- Add `waitForDataLoad(page)` after navigation instead of a fixed delay.
- Use `expect.poll()` for content that arrives later.
- Check whether the element sits in a modal or tab that must be opened first.
