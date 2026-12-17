/**
 * What an LMS launch shows when it leads nowhere: a fixed reason code, never
 * the error behind it. One map for the notice screen (`/lti/notice`) and the
 * notice a launch inside the LMS page's frame is answered with
 * (`noticePage`), so both say the same.
 */

export const LTI_NOTICES = {
  not_set_up: {
    title: 'Not set up yet',
    body: "This course isn't connected to Classmoji yet.",
  },
  class_not_open: {
    title: "This class isn't open",
    body: 'Ask your instructor when it opens.',
  },
  ask_instructor: {
    title: 'Ask your instructor',
    body: "You can't open this class from here.",
  },
  viewing_as: {
    title: "You're viewing as someone",
    body: 'Stop viewing as them, then open the course from your LMS again.',
  },
  proven: {
    title: 'Connection checked',
    body: 'Classmoji approves this connection next. Launches open once it is approved.',
  },
  bind_waiting: {
    title: 'Waiting for approval',
    body: 'This course is linked to your class. It opens once Classmoji approves the link.',
  },
  expired: {
    title: 'This launch expired',
    body: 'Open it again from your LMS.',
  },
  lms_unreachable: {
    title: "Your LMS couldn't be reached",
    body: 'Try again in a moment.',
  },
  busy: {
    title: 'Too many requests right now',
    body: 'Try again from your LMS in a minute.',
  },
  refused: {
    title: "This launch couldn't be checked",
    body: 'Open it again from your LMS.',
  },
  staff_account: {
    title: "This account can't open the class here",
    body: 'An account with a staff role opens its classes in Classmoji itself.',
  },
  not_joined: {
    title: "You didn't join",
    body: 'Open the class from Canvas again whenever you want to join.',
  },
  signed_in_as_other: {
    title: 'You signed in as someone else',
    body: 'Sign out of Classmoji, then open the class from Canvas again to sign in as the linked account.',
  },
  reported: {
    title: 'Account unlinked',
    body: 'Open the class from Canvas again to link your own Classmoji account.',
  },
  deep_link_learner: {
    title: 'Only instructors add items',
    body: 'Ask your instructor to add Classmoji items to this course.',
  },
  deep_link_unsupported: {
    title: "Classmoji can't add items here",
    body: "Your LMS asked for items in a form Classmoji doesn't send. Add Classmoji items from another part of the course.",
  },
  deep_link_unreadable: {
    title: "Classmoji couldn't read this request",
    body: "Your LMS sent a request Classmoji can't use. Ask whoever set up Classmoji in your LMS to check its settings.",
  },
  deep_link_not_set_up: {
    title: "This course isn't linked to a class",
    body: 'Open Classmoji from this course to link it to your class. Once the link is approved and on, add the items again.',
  },
  deep_link_not_approved: {
    title: "Classmoji isn't on for this LMS",
    body: 'Items can be added once Classmoji approves this connection and turns it on.',
  },
  deep_link_not_proven: {
    title: 'Open Classmoji from this course first',
    body: 'Whoever set up Classmoji for this LMS opens it once from this course. Items can be added once Classmoji approves this connection and turns it on.',
  },
  deep_link_wrong_address: {
    title: "Classmoji isn't approved for this LMS address",
    body: 'Add the items from the LMS address Classmoji was approved for.',
  },
  deep_link_refused: {
    title: "This request couldn't be checked",
    body: 'Add the items again from your LMS.',
  },
} as const satisfies Record<string, { title: string; body: string }>;

export type LtiNoticeReason = keyof typeof LTI_NOTICES;

/** The notice for `reason`, or the `refused` one for a code it does not know. */
export const ltiNotice = (reason: string | null | undefined) =>
  LTI_NOTICES[(reason ?? '') as LtiNoticeReason] ?? LTI_NOTICES.refused;
