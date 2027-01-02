<!-- Base branch: `staging`. `main` only takes the maintainers' promote pull request. -->

## What changed?

<!-- A brief description of what this PR does -->

## Why?

<!-- Why is this change needed? What problem does it solve? -->

## Related Issue

<!-- Link to the issue this PR addresses -->
Fixes #

## Screenshots (if UI changes)

<!-- 📸 Drag & drop screenshots here - include both light and dark mode! -->

**Light mode:**

**Dark mode:**

## How to test

<!-- Steps for reviewers to test your changes -->

1.
2.
3.

## Checklist

- [ ] This pull request targets `staging`
- [ ] `npm run typecheck`, `npm run lint` and the tests of what I changed pass on my machine (no workflow runs them on pull requests)
- [ ] Tests added/updated (if applicable)
- [ ] Dark mode support added (if UI changes)
- [ ] Documentation updated (if needed): the docs site (`apps/site/src/content/docs`), `.env.example` for a new variable, `AGENTS.md` for a changed rule
- [ ] No `package-lock.json` changes, unless I have the `apps/ai-agent` and `vendor/mojishell` submodules (a needed dependency change is described above for a maintainer)
- [ ] For a new feature or action (see "Every new feature must" in `AGENTS.md`):
  - [ ] Each action and read checks who may do it
  - [ ] No data crosses users or classrooms, and students see nothing unreleased
  - [ ] Changes and staff reads are audit-logged
  - [ ] The MCP server offers the same thing, under the same rules
- [ ] Ready for review

---

💡 **First-time contributor?** Welcome! Don't worry if you're not sure about something - we're here to help. Feel free to ask questions in the comments!
