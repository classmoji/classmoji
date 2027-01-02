import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import record from '../release-record.json';
import { mojishellRelease } from '../release.js';
import { mojishellState } from '../vite.js';

const REPO_ROOT = path.resolve(import.meta.dirname, '../../../../..');

describe('the Mojishell release record', () => {
  it('gives the browser its release and sites', () => {
    expect(mojishellRelease).toEqual({
      id: record.release,
      site: record.runner,
      preview: record.preview,
    });
  });

  it.skipIf(mojishellState() === 'empty')('belongs to the vendor/mojishell commit', () => {
    const { status, stderr } = spawnSync(
      process.execPath,
      [
        path.join(REPO_ROOT, 'vendor/mojishell/scripts/release-record.mjs'),
        'check',
        '--record',
        path.resolve(import.meta.dirname, '../release-record.json'),
      ],
      { encoding: 'utf8' }
    );
    expect(stderr).toBe('');
    expect(status).toBe(0);
  });
});
