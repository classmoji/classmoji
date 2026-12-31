# Contributing to Classmoji

Thanks for taking the time to contribute ❤️!

We especially encourage student contributors — this project was built for CS education, and students bring the most valuable perspective.

## Stack

React Router v8 (framework mode), Prisma, PostgreSQL, TailwindCSS, Node 24+. Monorepo via npm workspaces + Turbo.

## Local setup

See the [Local development guide](https://classmoji.io/docs/open-source/local-development) for step-by-step instructions — GitHub App setup, Docker database, seeding, and how roles work in the dev environment.

## Making a contribution

1. Fork the repo and create a feature branch off `staging` (not `main`): `git fetch upstream staging && git switch -c my-change upstream/staging`
2. Make your changes — keep PRs small and focused
3. Run the checks below on your machine
4. Open a pull request **against `staging`**, with the template filled in: what changed and why
5. For UI changes, include a screenshot in light and dark mode

`main` only takes the maintainers' promote pull request from `staging`; a pull request from any other branch into `main` is refused.

Discussing large new features in an issue before writing code is appreciated — it saves effort if the direction needs adjustment.

The [contributing guide](https://classmoji.io/docs/open-source/contributing) walks through each step in detail. [AGENTS.md](./AGENTS.md) is the full rulebook (project structure, coding rules, authorization and audit patterns); it is written for AI coding agents, and it applies to people too.

## Run the checks yourself

No pull-request workflow runs lint, type checks or tests, so "no checks reported" on your PR means nothing ran. Before you open it:

```bash
npm run typecheck
npm run lint
npm run format:check              # npm run format fixes it
npm run db:check-migrations       # if you added a migration
npm run test -- --filter=<package name>                          # a workspace's Vitest suite
./scripts/devport.sh run npm run web:test:unit -w apps/webapp    # the webapp's unit tests
npm run test:scripts              # if you changed a script in scripts/ that has a .test.mjs
```

The webapp, pages and slides also have Playwright suites. Which to run, and how to give the database suites a database, is in the [contributing guide](https://classmoji.io/docs/open-source/contributing#4-run-the-checks).

## Do not commit `package-lock.json`

The repo has two private submodules (`apps/ai-agent` and `vendor/mojishell`) that outside contributors cannot clone. Running `npm install` without them rewrites `package-lock.json` in a way that breaks the build after merge, so leave the lockfile out of your commits (`git checkout -- package-lock.json`). If your change needs a new or updated dependency, edit the `package.json`, say so in the PR, and a maintainer regenerates the lockfile. The `pr-lockfile-check` workflow checks this on every PR that touches a `package.json` or the lockfile.

## Contributor License Agreement

By opening a pull request you agree to the [Contributor License Agreement](./CLA.md). Please read it before your first contribution.

## Security issues

Please do not open a public issue or pull request that describes a vulnerability. Report it as [SECURITY.md](./SECURITY.md) says.

## What we're looking for

- Bug fixes
- Student-facing UX improvements
- Instructor workflow improvements
- Documentation
- Tests

## Questions

Open an issue or start a discussion on GitHub.
