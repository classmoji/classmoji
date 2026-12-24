import { auth } from '@classmoji/auth/server';

/**
 * better-auth's own session read (`auth.api.getSession`), for the few loaders
 * that need its session object itself. A refusal (better-auth's `APIError`,
 * e.g. a confined launch session whose refresh ended it) is signed out, as
 * `getAuthSession` answers it, never a 500. Anything else still throws.
 */
export async function readBetterAuthSession(request: Request) {
  try {
    return await auth.api.getSession({ headers: request.headers });
  } catch (error: unknown) {
    if ((error as { name?: unknown } | null)?.name === 'APIError') return null;
    throw error;
  }
}
