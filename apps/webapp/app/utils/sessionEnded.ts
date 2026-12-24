import { data } from 'react-router';

/**
 * A form posted after its session ended (signed out in another tab, or a
 * launch from an LMS that has ended). The gate throws a 401, which would
 * replace the page and lose what was typed. An action whose page holds typed
 * text or chosen files answers it as data instead: React Router reloads
 * nothing after a returned 4xx, so the page stays and shows the message.
 */

export const SESSION_ENDED =
  'Your session has ended. Copy what you wrote, then open the class again.';

/** The gate's answer, or null when nobody is signed in. Any other refusal is thrown on. */
export const unlessSignedOut = <T>(gate: Promise<T>): Promise<T | null> =>
  gate.catch((error: unknown) => {
    if (error instanceof Response && error.status === 401) return null;
    throw error;
  });

/**
 * What such an action answers when `unlessSignedOut` is null. `signedOut`
 * tells the global fetcher to send nothing after it: a request that reloads
 * the page's loaders would leave for the sign-in page.
 */
export const signedOutAnswer = (message: string = SESSION_ENDED) =>
  data({ ok: false as const, error: message, signedOut: true as const }, { status: 401 });
