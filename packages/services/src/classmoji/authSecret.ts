/**
 * `BETTER_AUTH_SECRET`, for the keys derived from it (address codes, LTI tool
 * keys, the LTI install's request address hash). Read per call. The public
 * development secret stands in only when NODE_ENV is `development` or `test`;
 * anywhere else a missing secret throws, naming what needed it.
 */

const DEV_SECRET = 'dev-secret-change-in-production-32chars!';

export function authSecret(purpose: string): string {
  const secret = process.env.BETTER_AUTH_SECRET;
  if (secret) return secret;
  const env = process.env.NODE_ENV;
  if (env === 'development' || env === 'test') return DEV_SECRET;
  throw new Error(`BETTER_AUTH_SECRET is not set: ${purpose} cannot be keyed`);
}
