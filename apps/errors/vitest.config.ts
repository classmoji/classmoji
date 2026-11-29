import { defineConfig } from 'vitest/config';

/**
 * Unit tests only: the Worker's handler against fake `env` objects and a
 * stubbed `fetch`. No miniflare, no network.
 */
export default defineConfig({
  test: {
    include: ['tests/**/*.test.ts'],
    environment: 'node',
  },
});
