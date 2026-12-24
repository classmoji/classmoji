/**
 * Types used by the Classrooms Landing screen.
 */

export type LandingRole = 'OWNER' | 'TEACHER' | 'ASSISTANT' | 'STUDENT' | 'PENDING INVITE';

export interface LandingClass {
  id: string;
  /** Bare classroom UUID for API calls (pin/reorder, archive). `id` is composite `${classroomId}:${role}` for UI dedup. */
  classroomId: string;
  /** Underlying DB role on the membership (OWNER/ASSISTANT/STUDENT/TEACHER) used to disambiguate pin/archive calls for users with multiple memberships per classroom. */
  membershipRole: string;
  name: string;
  subtitle: string;
  slug: string;
  /** GitHub organization login (shown under the class name). */
  githubOrg: string;
  /** Where the class lives; its logo sits in the card's bottom-right corner. */
  provider: 'GITHUB' | 'GITLAB';
  /** Students of the class need no git account: the card shows no provider logo. */
  noGit?: boolean;
  role: LandingRole;
  hue: number;
  /** Organization avatar URL (GitHub org image); falls back to the ClassMark when absent. */
  avatar: string | null;
  updated: string;
  archived: boolean;
  pin_order: number | null;
  status: 'ACTIVE' | 'LOCKED' | 'UNPUBLISHED';
  is_archived: boolean;
  /** True for the auto-provisioned "Example Course" sandbox (onboarding hand-off target). */
  is_example: boolean;
  updated_at: string | Date;
  // Pass-through for navigation handler
  organization: {
    id: string;
    login: string;
    name?: string | null;
  };
  hasAcceptedInvite: boolean;
  /** A pending invite to a class on a provider this person has not connected. */
  needsConnect?: boolean;
  /** A staff invitation, not a membership yet: its pill, and its link while it is open. */
  staffInvite?: { label: string; token: string | null; invitedBy: string | null };
  /** Github's page for the org invitation already sent: clicking the card goes there. */
  acceptUrl?: string;
}
