/**
 * What an LMS launch shows when it leads nowhere: a fixed reason code, never
 * the error behind it. One map for the notice screen (`/lti/notice`) and the
 * notice a launch inside the LMS page's frame is answered with
 * (`noticePage`), so both say the same.
 */

export const LTI_NOTICES = {
  // No link, or a link or connection (install, platform) that is turned off or
  // not approved yet; a waiting link's staff get `bind_waiting`.
  not_set_up: {
    title: 'Not connected',
    body: "This course isn't connected to Classmoji.",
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
  act_as: {
    title: "You're acting as another user in Canvas",
    body: 'Stop acting as them, then open the class from Canvas again.',
  },
  proven: {
    title: 'Connection checked',
    body: 'Classmoji approves this connection next. After that, open Classmoji from your course again to link the course to your class.',
  },
  wrong_address: {
    title: "This isn't the Canvas address you registered",
    body: 'Open Classmoji from the Canvas address you entered when you registered it, or withdraw the install in Classmoji under Settings, LTI and register it again with this address.',
  },
  // The login came from a Canvas address no install of the client names.
  other_address: {
    title: "This isn't the Canvas address Classmoji was set up with",
    body: "Open Classmoji from the address it was registered with. If this is your school's Canvas address, ask whoever set up Classmoji to check it in Classmoji under Settings, LTI, or to contact Classmoji support.",
  },
  register_again: {
    title: 'Register this install again',
    body: 'Classmoji needs your school’s Canvas address. Withdraw the install in Classmoji under Settings, LTI and register it again with your Canvas address.',
  },
  bind_waiting: {
    title: 'Waiting for approval',
    body: 'This course is linked to your class. It opens once Classmoji approves the link.',
  },
  expired: {
    title: 'This launch expired',
    body: 'Open it again from your LMS.',
  },
  // A launch session inside the LMS page that ended meanwhile (the link
  // undone, the course link off, the student removed).
  launch_ended: {
    title: 'Open the class again',
    body: 'Your session here has ended. Go back to your course in Canvas, or your LMS, and open the class from there again.',
  },
  not_me: {
    title: 'Nothing was opened',
    body: 'If you meant to open it, open it again from your course.',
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
  // A launch with no course role: Canvas sends a concluded enrollment so.
  not_enrolled: {
    title: "You're not enrolled in this course",
    body: 'If your enrollment ended, ask your instructor.',
  },
  // Read before roles, so instructors and learners alike get it.
  misconfigured: {
    title: "Classmoji isn't set up correctly in this course",
    body:
      'If you teach this course, add the masquerading_user custom field (in Classmoji under ' +
      'Settings, LTI) to the Classmoji tool in Canvas. Otherwise, tell your instructor.',
  },
  // Canvas shares a user's name and email as the tool's privacy level allows.
  no_identity: {
    title: "Canvas didn't say who you are",
    body:
      'To link your Classmoji account, the Classmoji tool in Canvas has to share names. Tell ' +
      "your instructor: your school's Canvas admin can set the tool's privacy level to Public.",
  },
  // An email claim that is not a plausible address: no link asks about it.
  unusable_email: {
    title: "Classmoji can't use your Canvas email",
    body:
      'To link your Classmoji account, Canvas has to give an email address Classmoji can use. ' +
      'Set one in your Canvas account settings, or ask your instructor, then open the class again.',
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

/**
 * The word a learner types to confirm "This isn't my account", on the
 * webapp's dialog and on its `/lti/report` page alike; the report's post is
 * refused without it. A framed page can be cropped to show one button, but
 * not made to type for the person.
 */
export const REPORT_CONFIRM_WORD = 'unlink';

/**
 * The one rule for the confirm word: the word in any case, with spaces around
 * it. Written as an HTML `pattern` (which has no flags and matches the whole
 * value), so the `/lti/report` page's input holds its button by it, and
 * `reportConfirmed` reads the same rule on the server.
 */
export const REPORT_CONFIRM_PATTERN = `\\s*${[...REPORT_CONFIRM_WORD]
  .map(c => `[${c.toLowerCase()}${c.toUpperCase()}]`)
  .join('')}\\s*`;

const REPORT_CONFIRM_RE = new RegExp(`^(?:${REPORT_CONFIRM_PATTERN})$`, 'u');

/** Whether `value` is the confirm word (`REPORT_CONFIRM_PATTERN`). */
export const reportConfirmed = (value: unknown): boolean =>
  typeof value === 'string' && REPORT_CONFIRM_RE.test(value);

/**
 * Why an instructor's Student View, sent from the LMS page's frame to a new
 * tab, opened their own sign-in there instead: the browser keeps no cookie of
 * this site inside the LMS's frame (`browser`), or the test student's launch
 * got that notice.
 */
export type StudentViewCause = 'browser' | 'class_not_open' | 'not_set_up' | 'ask_instructor';

/** The line the instructor's own landing page shows for each cause. */
export const STUDENT_VIEW_NOTES = {
  browser: "Student View can't open in this browser. Try Chrome or Firefox, or update Safari.",
  class_not_open: "Student View can't open this class: it isn't open to students.",
  not_set_up:
    "Student View can't open this class: this course isn't connected to Classmoji for students.",
  ask_instructor:
    "Student View can't open this class: the course's test student is blocked from it.",
} as const satisfies Record<StudentViewCause, string>;

/** The landing note's cause for a notice reason, or null for a notice that has none. */
export const studentViewCauseOf = (reason: string): StudentViewCause | null =>
  Object.hasOwn(LTI_NOTICES, reason) && Object.hasOwn(STUDENT_VIEW_NOTES, reason)
    ? (reason as StudentViewCause)
    : null;

const LANDING_NOTE_PARAM = 'lti_note';
const NOTE_PREFIX = 'student_view_';

/**
 * `path` (a path on this site) with the Student View note for `cause` added.
 * The landing carries the cause's own name, never text.
 */
export function withStudentViewNote(path: string, cause: StudentViewCause): string {
  const url = new URL(path, 'http://landing.invalid');
  url.searchParams.set(LANDING_NOTE_PARAM, `${NOTE_PREFIX}${cause}`);
  return `${url.pathname}${url.search}${url.hash}`;
}

/** The Student View line a page's query string asks for, or null. */
export function studentViewNoteText(search: string): string | null {
  const value = new URLSearchParams(search).get(LANDING_NOTE_PARAM);
  const cause = value?.startsWith(NOTE_PREFIX) ? value.slice(NOTE_PREFIX.length) : null;
  return cause && Object.hasOwn(STUDENT_VIEW_NOTES, cause)
    ? STUDENT_VIEW_NOTES[cause as StudentViewCause]
    : null;
}
