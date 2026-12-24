import type { SupportChangeRefusal } from '@classmoji/services/address-code';

/** What each refusal of Change address says to the admin. */
export const CHANGE_ADDRESS_REFUSALS: Record<SupportChangeRefusal, string> = {
  not_found: 'No such person.',
  invalid_address: 'Enter a valid email address.',
  same_address: 'That is already their verified address.',
  launch_only: 'This account was made by an LMS launch and has no address to change.',
  staff_powers: 'This person has staff powers somewhere, so their address cannot be changed here.',
  address_taken: 'Another account already uses that address.',
};
