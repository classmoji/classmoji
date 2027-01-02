// node --test scripts/compile-mojishell.test.mjs
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';

const SCRIPT = path.join(import.meta.dirname, 'compile-mojishell.mjs');

const roots = [];
after(() => {
  for (const root of roots) fs.rmSync(root, { recursive: true, force: true });
});

/** Runs a copy of the script in a tiny repo holding `files` and an empty submodule directory. */
function compile({ files = {}, require } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'compile-mojishell-'));
  roots.push(root);
  const write = (rel, body) => {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), body);
  };
  fs.mkdirSync(path.join(root, 'vendor/mojishell'), { recursive: true });
  write('scripts/compile-mojishell.mjs', fs.readFileSync(SCRIPT, 'utf8'));
  for (const [rel, body] of Object.entries(files)) write(rel, body);

  const env = { ...process.env };
  delete env.REQUIRE_MOJISHELL;
  if (require !== undefined) env.REQUIRE_MOJISHELL = require;
  return spawnSync(process.execPath, [path.join(root, 'scripts/compile-mojishell.mjs')], {
    env,
    encoding: 'utf8',
  });
}

const populated = { 'vendor/mojishell/packages/react/package.json': '{}' };
const compilerExiting = code => ({
  'node_modules/typescript/bin/tsc': `process.exit(${code});`,
});

test('an empty submodule is only a warning by default, and says what cannot be built', () => {
  // An image build that passes no build argument sets the variable to ''.
  for (const require of [undefined, '']) {
    const { status, stderr } = compile({ require });
    assert.equal(status, 0);
    assert.match(stderr, /pages, slides, mcp and packages\/services cannot be built/);
    assert.match(stderr, /git submodule update --init/);
  }
});

test('REQUIRE_MOJISHELL=1 refuses an empty submodule, and says how to go on', () => {
  const { status, stderr } = compile({ require: '1' });
  assert.equal(status, 1);
  assert.match(stderr, /cannot be built/);
  assert.match(stderr, /git submodule update --init/);
});

test('REQUIRE_MOJISHELL=1 accepts a submodule that compiles', () => {
  const { status } = compile({ files: { ...populated, ...compilerExiting(0) }, require: '1' });
  assert.equal(status, 0);
});

test('a failed compile fails, and says to install', () => {
  const { status, stderr } = compile({ files: { ...populated, ...compilerExiting(2) } });
  assert.equal(status, 2);
  assert.match(stderr, /npm install/);
});
