<div align="center">

![Classmoji](.github/assets/banner.png)

### Classroom management for coding courses, built on git

[Website](https://classmoji.io) | [Docs](https://classmoji.io/docs) | [Issues](https://github.com/classmoji/classmoji/issues) | [Self-hosting](https://classmoji.io/docs/self-hosting/docker)

[![Open Source](https://img.shields.io/badge/Open%20Source-%E2%9D%A4-red.svg)](https://github.com/classmoji/classmoji)
[![License: AGPL-3.0](https://img.shields.io/badge/license-AGPL--3.0-blue.svg)](./LICENSE)
[![PRs welcome](https://img.shields.io/badge/PRs-welcome-brightgreen.svg)](./CONTRIBUTING.md)
[![Last commit](https://img.shields.io/github/last-commit/classmoji/classmoji)](https://github.com/classmoji/classmoji/commits/main)
[![Github stars](https://img.shields.io/github/stars/classmoji/classmoji?style=social)](https://github.com/classmoji/classmoji)

</div>

## About Classmoji

Students use git for every assignment, the way developers actually work. Instructors get repositories, quizzes, pages, slides and grading in one open-source app.

![A Classmoji assignment page: each student's repository, commit count, last push and grade](.github/assets/assignment.png)

## Key features

- **[Assignments on Github or Gitlab](https://classmoji.io/docs/instructors/repositories)** - a repository per student or team, submitted by push or by closing an issue
- **[Autograding](https://classmoji.io/docs/instructors/autograding)** - tests run in Github Actions, results shown next to each submission
- **AI quizzes** - generated and graded with Claude, optionally reading the student's code
- **[Pages](https://classmoji.io/docs/instructors/pages) and slides** - course pages and Reveal.js decks, co-edited live
- **[Grading](https://classmoji.io/docs/instructors/grading)** - emoji or numeric scales, a page per assignment and a gradebook
- **[Ask Moji](https://classmoji.io/docs/instructors/ask-moji)** - a course assistant that answers from your class materials
- **[MCP server](https://classmoji.io/docs/instructors/mcp-server)** - everything in the app, available to AI clients

## Getting started

Sign in at [classmoji.io](https://classmoji.io) and create a classroom. See [Create a classroom](https://classmoji.io/docs/instructors/create-classroom).

## Self-hosting

- [Self-hosting guide](https://classmoji.io/docs/self-hosting/docker) - the Dockerfiles and the Fly.io setup; there is no single `docker compose up` for the whole stack yet
- [Environment variables](https://classmoji.io/docs/self-hosting/environment-variables)

## Contributing

Contributions are welcome, especially from students. See [CONTRIBUTING.md](./CONTRIBUTING.md), the [local development guide](https://classmoji.io/docs/open-source/local-development) and the [Code of Conduct](./CODE_OF_CONDUCT.md).

[AGENTS.md](./AGENTS.md) holds the detailed project rules (written for AI coding agents, and they apply to people too). By opening a pull request you agree to the [Contributor License Agreement](./CLA.md).

## Supported by

<p align="center">
  <a href="https://trigger.dev"><img src=".github/assets/trigger-dev.svg" alt="Trigger.dev" height="32"></a>
  &nbsp;&nbsp;&nbsp;&nbsp;
  <a href="https://neon.com"><img src=".github/assets/neon.svg" alt="Neon" height="32"></a>
  <br>
  Background jobs powered by <a href="https://trigger.dev">Trigger.dev</a>. Postgres powered by <a href="https://neon.com">Neon</a>.
</p>
