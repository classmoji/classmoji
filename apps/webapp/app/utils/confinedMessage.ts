/**
 * What a confined launch session (an LMS learner's) is told wherever this app
 * refuses it: the same words the auth server's own refusals use
 * (`packages/auth/src/lti/confinedHooks.ts`; a test keeps the two equal).
 */
export const CONFINED_REFUSED_MESSAGE = 'Open this class from your LMS, or sign in.';
