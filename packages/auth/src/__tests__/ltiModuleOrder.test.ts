/**
 * The LTI plugin and the confined-session hooks load in either order: the
 * hooks read the LTI endpoint paths from a module of their own, not from the
 * plugin, so loading the plugin first leaves nothing uninitialised.
 */

import { describe, expect, it } from 'vitest';

describe('LTI module load order', () => {
  it('loads the plugin before the confined-session hooks', async () => {
    const plugin = await import('../lti/plugin.ts');
    const hooks = await import('../lti/confinedHooks.ts');
    for (const path of plugin.LTI_ENDPOINT_PATHS) {
      expect(hooks.CONFINED_ALLOWED_PATHS.has(path)).toBe(true);
    }
    expect(hooks.CONFINED_ALLOWED_PATHS.has(plugin.LTI_JOIN_PATH)).toBe(true);
  });
});
