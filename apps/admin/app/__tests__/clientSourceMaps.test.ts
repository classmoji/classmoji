import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { removeClientSourceMaps } from '../../clientSourceMaps.js';

let directory: string | undefined;

afterEach(() => {
  if (directory) rmSync(directory, { recursive: true, force: true });
  directory = undefined;
});

function clientBuild(files: string[]): string {
  directory = mkdtempSync(join(tmpdir(), 'admin-client-build-'));
  for (const file of files) {
    const path = join(directory, file);
    mkdirSync(join(path, '..'), { recursive: true });
    writeFileSync(path, 'x');
  }
  return directory;
}

describe('removeClientSourceMaps', () => {
  it('removes every map, at any depth, and nothing else', () => {
    const client = clientBuild([
      'assets/entry.client-abc.js',
      'assets/entry.client-abc.js.map',
      'assets/root-def.css',
      'assets/root-def.css.map',
      'assets/nested/chunk-ghi.js.map',
      'favicon.ico',
    ]);

    expect(removeClientSourceMaps(client)).toBe(3);

    expect(existsSync(join(client, 'assets/entry.client-abc.js'))).toBe(true);
    expect(existsSync(join(client, 'assets/root-def.css'))).toBe(true);
    expect(existsSync(join(client, 'favicon.ico'))).toBe(true);
    expect(existsSync(join(client, 'assets/entry.client-abc.js.map'))).toBe(false);
    expect(existsSync(join(client, 'assets/root-def.css.map'))).toBe(false);
    expect(existsSync(join(client, 'assets/nested/chunk-ghi.js.map'))).toBe(false);
  });

  it('removes nothing from a build without maps', () => {
    const client = clientBuild(['assets/entry.client-abc.js']);
    expect(removeClientSourceMaps(client)).toBe(0);
    expect(existsSync(join(client, 'assets/entry.client-abc.js'))).toBe(true);
  });

  it('answers 0 when there is no client directory', () => {
    expect(removeClientSourceMaps(join(tmpdir(), 'admin-no-such-client-build'))).toBe(0);
  });
});
