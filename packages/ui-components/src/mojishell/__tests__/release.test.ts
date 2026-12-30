import { describe, expect, it } from 'vitest';
import { mojishellRelease } from '../release.js';

// SEAM: see release.js. The todo becomes a real test with the first record.
describe('the Mojishell release record', () => {
  it('is absent', () => {
    expect(mojishellRelease).toBeNull();
  });

  it.todo("names the commit that vendor/mojishell is pinned to (`git ls-tree HEAD`'s)");
});
