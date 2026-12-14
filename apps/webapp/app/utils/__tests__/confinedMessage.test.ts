/**
 * The webapp tells a confined launch session the same words the auth server's
 * own refusals do: the two copies are one message.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { CONFINED_REFUSED_MESSAGE } from '../confinedMessage';

const HOOKS = fileURLToPath(
  new URL('../../../../../packages/auth/src/lti/confinedHooks.ts', import.meta.url)
);

describe('CONFINED_REFUSED_MESSAGE', () => {
  it('is the auth server’s refusal message, word for word', () => {
    const source = readFileSync(HOOKS, 'utf8');
    const match = source.match(/export const CONFINED_REFUSED_MESSAGE = '([^']+)'/);
    expect(match?.[1]).toBe(CONFINED_REFUSED_MESSAGE);
  });
});
