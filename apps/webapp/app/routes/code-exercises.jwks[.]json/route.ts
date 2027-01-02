/**
 * GET /code-exercises/jwks.json — the public key the code exercise runner
 * checks tokens against (`@classmoji/services/code-exercises`). A key of its
 * own: not the LTI tool keys, nor those that sign MCP access tokens.
 *
 * INTENTIONALLY PUBLIC — a key set is a public document, and this one holds
 * public members only. Empty where the deployment has no runner.
 */

import { codeExerciseKeySet } from '@classmoji/services/code-exercises';

export async function loader() {
  return Response.json(codeExerciseKeySet(), {
    headers: {
      'cache-control': 'public, max-age=3600',
      'access-control-allow-origin': '*',
    },
  });
}
