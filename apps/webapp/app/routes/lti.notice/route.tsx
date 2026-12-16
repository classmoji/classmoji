import { useSearchParams } from 'react-router';

import { Logo, Panel } from '@classmoji/ui-components';
import { ltiNotice } from '@classmoji/utils/lti-notices';

/**
 * GET /lti/notice?reason= — what an LMS launch shows when it leads nowhere:
 * a fixed reason code from the launch steps (@classmoji/auth/lti), never the
 * error behind it, worded by `ltiNotice` (`@classmoji/utils/lti-notices`).
 * INTENTIONALLY PUBLIC: it reads nothing.
 */

export const headers = () => ({
  'Cache-Control': 'no-store',
  'X-Robots-Tag': 'noindex',
  'Referrer-Policy': 'no-referrer',
  'X-Frame-Options': 'DENY',
  'Content-Security-Policy': "frame-ancestors 'none'",
});

export const meta = () => [{ title: 'Classmoji' }];

const LtiNotice = () => {
  const [params] = useSearchParams();
  const notice = ltiNotice(params.get('reason'));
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
