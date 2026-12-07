/**
 * The pure parts of the git-less content store: blob shas, path rules, refs,
 * and which classroom an organization row names. The store itself runs
 * against Postgres in `nativeContent.integration.test.ts`.
 */
import { describe, expect, it } from 'vitest';
import {
  gitBlobSha,
  isCurrentRef,
  nativeClassroomIdFor,
  normalizeNativePath,
} from '../nativeContent.ts';

describe('the git-less content store', () => {
  it("names bytes by git's blob sha", () => {
    // `printf hello | git hash-object --stdin`; and the empty blob.
    expect(gitBlobSha(Buffer.from('hello'))).toBe('b6fc4c620b67d95f953a5c1c1230aaab5db5a1b0');
    expect(gitBlobSha(Buffer.alloc(0))).toBe('e69de29bb2d1d6434b8b29ae775ad8c2e48c5391');
  });

  it('keeps every path inside the tree', () => {
    expect(normalizeNativePath('/pages/intro/content.json/')).toBe('pages/intro/content.json');
    for (const bad of ['../x', 'pages/../x', 'a//b', './a', 'a\\b', 'a\0b', '']) {
      expect(() => normalizeNativePath(bad)).toThrow();
    }
    expect(normalizeNativePath('', { allowRoot: true })).toBe('');
  });

  it('reads only its one tree', () => {
    for (const ref of [undefined, null, '', 'main', 'HEAD']) expect(isCurrentRef(ref)).toBe(true);
    for (const ref of ['preview/pages/x', 'a'.repeat(40), 'master'])
      expect(isCurrentRef(ref)).toBe(false);
  });

  it("takes the classroom from the organization's own provider id", async () => {
    await expect(
      nativeClassroomIdFor({
        provider: 'NATIVE',
        provider_id: 'native:class-1',
        login: 'x',
      })
    ).resolves.toBe('class-1');
    await expect(
      nativeClassroomIdFor({
        provider: 'GITHUB',
        provider_id: 'native:class-1',
        login: 'x',
      })
    ).rejects.toThrow();
  });
});
