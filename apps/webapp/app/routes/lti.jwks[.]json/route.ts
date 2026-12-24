/**
 * GET /lti/jwks.json — the public keys Classmoji signs with as an LTI tool
 * (`lti_tool_keys`, @classmoji/auth/lti-tool-key): the "public JWK URL" an
 * LMS is given at registration. Not the OAuth server's keys (`jwks`), which
 * sign MCP access tokens.
 *
 * INTENTIONALLY PUBLIC — a key set is a public document: the public members
 * of each key only (kty, n, e, kid, alg, use).
 */

import { publishedJwks } from '@classmoji/auth/lti-tool-key';

export async function loader() {
  return Response.json(await publishedJwks(), {
    headers: {
      'cache-control': 'public, max-age=3600',
      'access-control-allow-origin': '*',
    },
  });
}
