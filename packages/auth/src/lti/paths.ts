/**
 * The LTI plugin's endpoint paths (under better-auth's `/api/auth`). A leaf
 * module: the plugin and the confined-session hooks both import it.
 */

export const LTI_CONTINUE_PATH = '/lti/continue';
export const LTI_CONTINUE_AS_PATH = '/lti/continue-as';
export const LTI_BIND_PATH = '/lti/bind';
/** Where a signed-out staff launch comes back to after sign-in. */
export const LTI_STAFF_LANDING_PATH = '/lti/staff-landing';
/** The create path's answer to whose LMS login it is, before its sign-up. */
export const LTI_LINK_NAME_PATH = '/lti/link/name';
export const LTI_LINK_SEND_PATH = '/lti/link/code/send';
export const LTI_LINK_VERIFY_PATH = '/lti/link/code/verify';
export const LTI_LINK_CONFIRM_PATH = '/lti/link/confirm';
/** "This isn't me": ends the link. */
export const LTI_LINK_CANCEL_PATH = '/lti/link/cancel';
export const LTI_JOIN_PATH = '/lti/join';
/**
 * The steps a launch goes through after `/lti/launch`. Each counts the
 * requests that carry a well-formed ticket cookie and state id, per address
 * (`step_ip`), and answers the `busy` notice past the limit; any other request
 * gets the `expired` notice uncounted (`stepRefusal`). So better-auth's
 * limiter, whose refusal is a bare 429, is off for them. Nothing here is
 * guessable: each takes a random state tied to the browser's cookie.
 */
export const LTI_STEP_PATHS = [
  LTI_CONTINUE_PATH,
  LTI_CONTINUE_AS_PATH,
  LTI_JOIN_PATH,
  LTI_STAFF_LANDING_PATH,
] as const;
/**
 * The steps a launch goes through inside the LMS page's frame, by their
 * address on the webapp: the login, the launch, the ticket's frame check, the
 * continue step, which sets the frame session cookie, and that cookie's own
 * check. Any of them may go out with the token another launch at the same
 * moment has just replaced.
 */
export const LTI_FRAMED_STEPS: ReadonlySet<string> = new Set([
  '/lti/login',
  '/lti/launch',
  '/lti/frame-check',
  `/api/auth${LTI_CONTINUE_PATH}`,
]);
/**
 * The LTI endpoints: a confined session, and a link session, may reach them
 * (BEFORE_HOOK_RULES); each checks the session it takes itself.
 */
export const LTI_ENDPOINT_PATHS: ReadonlySet<string> = new Set([
  LTI_CONTINUE_PATH,
  LTI_CONTINUE_AS_PATH,
  LTI_BIND_PATH,
  LTI_LINK_NAME_PATH,
  LTI_LINK_SEND_PATH,
  LTI_LINK_VERIFY_PATH,
  LTI_LINK_CONFIRM_PATH,
  LTI_LINK_CANCEL_PATH,
  LTI_JOIN_PATH,
]);
