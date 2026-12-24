/**
 * Whether an account has registration left to do: a confirmed contact address
 * and a name. The webapp's root loader sends such an account to
 * `/registration`; the LTI screens, which it leaves alone, ask for themselves
 * where the act needs a confirmed address (linking a course, picking a class's
 * items for the LMS).
 */
export const needsRegistration = (user: {
  email?: string | null;
  emailVerified?: boolean | null;
  name?: string | null;
}): boolean => !user.email || !user.emailVerified || !user.name?.trim();
