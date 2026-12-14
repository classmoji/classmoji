import { useSearchParams } from 'react-router';

import { Logo, Panel } from '@classmoji/ui-components';

/**
 * GET /lti/notice?reason= — what an LMS launch shows when it leads nowhere:
 * a fixed reason code from the launch steps (@classmoji/auth/lti), never the
 * error behind it. INTENTIONALLY PUBLIC: it reads nothing.
 */

export const headers = () => ({
  'Cache-Control': 'no-store',
  'X-Robots-Tag': 'noindex',
  'Referrer-Policy': 'no-referrer',
  'X-Frame-Options': 'DENY',
  'Content-Security-Policy': "frame-ancestors 'none'",
});

export const meta = () => [{ title: 'Classmoji' }];

const NOTICES: Record<string, { title: string; body: string }> = {
  not_set_up: {
    title: 'Not set up yet',
    body: "This course isn't connected to Classmoji yet. Ask your instructor.",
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
    title: 'Too many launches right now',
    body: 'Open it again from your LMS in a minute.',
  },
  refused: {
    title: "This launch couldn't be checked",
    body: 'Open it again from your LMS. If it keeps happening, ask your instructor.',
  },
  staff_account: {
    title: "This account can't open the class here",
    body: 'Ask your instructor.',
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
};

const LtiNotice = () => {
  const [params] = useSearchParams();
  const notice = NOTICES[params.get('reason') ?? ''] ?? NOTICES.refused!;
  return (
    <main className="flex min-h-screen items-center justify-center bg-paper p-4">
      <Panel elevated className="w-full max-w-sm p-8 text-center">
        <div className="mb-5 flex justify-center">
          <Logo size={40} />
        </div>
        <h1 className="text-lg font-semibold text-ink-0">{notice.title}</h1>
        <p className="mt-2 text-sm text-ink-2" role="status">
          {notice.body}
        </p>
      </Panel>
    </main>
  );
};

export default LtiNotice;
