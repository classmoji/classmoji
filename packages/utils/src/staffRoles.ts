/** The roles teaching staff hold, least powerful first. */
export const STAFF_ROLES = ['ASSISTANT', 'TEACHER', 'OWNER'] as const;
export type StaffRole = (typeof STAFF_ROLES)[number];

/** A staff role in a sentence ("Join X as a teacher"). */
export const STAFF_ROLE_NOUN = {
  ASSISTANT: 'an assistant',
  TEACHER: 'a teacher',
  OWNER: 'a co-owner',
} as const satisfies Record<StaffRole, string>;

const letters = (text: string | null | undefined) =>
  (text ?? '').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');

/**
 * What makes an open staff invitation read as this staff member's, from what
 * the owner sees of both: the address ("ada.lovelace@…" for Ada Lovelace, or
 * her username), or only the name typed on the invitation, which two people may
 * share. Null when neither does. A hint for the owner who is removing them,
 * never a check: a member's own address is not shown to owners.
 */
export const readsAsSamePerson = (
  member: { name?: string | null; login?: string | null },
  invite: { name?: string | null; email?: string | null }
): 'address' | 'name' | null => {
  const theirs = [letters(member.name), letters(member.login)].filter(Boolean);
  if (theirs.includes(letters(invite.email?.split('@')[0]))) return 'address';
  return theirs.includes(letters(invite.name)) ? 'name' : null;
};
