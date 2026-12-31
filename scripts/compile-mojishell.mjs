#!/usr/bin/env node
// scripts/compile-mojishell.mjs - compile the packages Classmoji uses from the
// vendor/mojishell submodule (contract, core, react) into their dist/, which
// is not in git.
//
// Does nothing when the submodule is empty, unless REQUIRE_MOJISHELL=1: then
// it fails. The deploy jobs and `npm run fly:pages` / `fly:slides` set that on
// the images, so one whose build context lost the submodule is never deployed.
//
// `tsc -b` writes only what is out of date, so running it again is cheap and
// does not disturb a dev server. Turbo runs it (`mojishell:ensure` in
// packages/ui-components) before the pages and slides dev servers and builds.
//
// It uses this repo's TypeScript and node_modules: never run `npm install`
// inside vendor/mojishell, which would add second copies of React and
// CodeMirror.
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const project = path.join(root, 'vendor/mojishell/packages/react');

if (!existsSync(path.join(project, 'package.json'))) {
  if (process.env.REQUIRE_MOJISHELL === '1') {
    console.error(
      'vendor/mojishell is empty, and REQUIRE_MOJISHELL=1 needs it in this build. ' +
        'Run `git submodule update --init vendor/mojishell`, or build without ' +
        'REQUIRE_MOJISHELL to leave out code exercises.'
    );
    process.exit(1);
  }
  console.warn('vendor/mojishell is empty: building without code exercises.');
  process.exit(0);
}

const tsc = path.join(root, 'node_modules/typescript/bin/tsc');
// react's tsconfig references contract and core, so -b builds all three.
const { status, error } = spawnSync(process.execPath, [tsc, '-b', project], {
  cwd: root,
  stdio: 'inherit',
});
if (error) throw error;
if (status !== 0) {
  console.error(
    'Could not compile vendor/mojishell. If a module is missing, run `npm install` at the repo root.'
  );
}
process.exit(status ?? 1);
