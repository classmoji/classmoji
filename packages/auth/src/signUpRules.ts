/**
 * The password lengths an email sign-up takes: `emailAndPassword` in
 * `./server.ts` sets them, and the LTI link screen's sign-up hook
 * (`./lti/linkHooks.ts`) reads them to tell which sign-ups better-auth runs.
 * Its own module so both import it without importing each other.
 */
export const SIGN_UP_PASSWORD_LENGTH = { min: 8, max: 128 } as const;
