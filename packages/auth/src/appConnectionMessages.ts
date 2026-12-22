/**
 * Messages for connecting apps, shared by the server-side refusal
 * (./appConnectionGuard.ts, in the shared better-auth `hooks.before`) and the
 * webapp's consent page. Plain strings only, so pages can import them.
 */
export const CONNECT_APP_VIEWING_AS_MESSAGE =
  "Connecting apps isn't available while viewing as another user.";

/** Shown when a launch session (an LMS learner's) is asked to connect an app. */
export const CONNECT_APP_LAUNCH_SESSION_MESSAGE = 'Sign in to Classmoji to connect an app.';

/** An LTI endpoint, or a sign-in from the link screen, that carries an authorization query. */
export const LAUNCH_NO_APP_CONNECTION_MESSAGE = 'Opening a class from your LMS connects no app.';
