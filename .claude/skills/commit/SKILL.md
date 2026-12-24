---
name: commit
description: Create a conventional commit
disable-model-invocation: true
allowed-tools: Bash(git *)
---

Create a conventional commit using the format:
`<type>(<scope>): <subject>`

Types: feat, fix, docs, style, refactor, perf, chore, ci, test

Steps:
1. Run `git status` to see what's changed, and `git branch --show-current`: never commit on `main` or `staging`. Feature branches start from `origin/staging`, and pull requests target `staging`.
2. Run `git diff` to understand the nature of the changes
3. Stage the files that belong to this change by name (`git add <path>…`). Do not stage with `git add .` or `git add -A` without reading `git status` first: they pick up unrelated files, and `package-lock.json`.
4. Analyze the changes to determine the best type, scope, and subject
5. Run `git commit -m "<type>(<scope>): <subject>"`

Rules (the commit rules in `AGENTS.md`, "Before the pull request"):
- Subject is imperative ("add", not "added" or "adds"), lowercase, no period at the end, at most 72 characters for the whole first line
- Scope is optional but preferred (e.g. env, auth, webapp, tasks, db)
- Do not stage `package-lock.json` unless the `apps/ai-agent` submodule is populated in this checkout (`git submodule status apps/ai-agent` shows no leading `-`) and the change needs it: an `npm install` without the submodule strips its dependencies from the lockfile and breaks the build after merge. Without the submodule, leave the lockfile out and say in the pull request which dependency changed.
- `.env.example` is safe to commit — it's a template with no secrets
- Never stage `.env` or `.env.real` — they contain real credentials
- Never use --no-verify
- Never commit directly to main or staging
