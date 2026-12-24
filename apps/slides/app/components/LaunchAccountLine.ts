import { createElement as h } from 'react';

import type { DeckLaunchAccount } from '~/utils/launchAccount.server';

/**
 * A deck opened by an LMS launch: who is signed in (the name and the masked
 * account) and, for a regular account (not one an LMS launch made), "This
 * isn't my account". The link opens the webapp's page that asks first, where
 * the deck is: inside the LMS page's frame it is the frame's own navigation,
 * so the frame's session cookie rides along. Nothing for any other viewer
 * (`account` null).
 *
 * Written with `createElement`, not JSX, so the slides unit suite (which
 * runs without a JSX build) renders it as it ships.
 */
export default function LaunchAccountLine({ account }: { account: DeckLaunchAccount | null }) {
  if (!account) return null;
  const { name, masked, reportUrl } = account;
  return h(
    'div',
    { 'data-launch-account': '', className: 'flex min-w-0 items-center gap-3 text-sm' },
    h(
      'span',
      { className: 'truncate text-gray-600 dark:text-gray-300' },
      name && h('span', { className: 'font-medium text-gray-900 dark:text-white' }, name),
      masked &&
        h('span', { className: 'text-gray-500 dark:text-gray-400' }, name ? ' · ' : '', masked)
    ),
    reportUrl &&
      h(
        'a',
        {
          'data-lti-report': '',
          href: reportUrl,
          className:
            'shrink-0 text-gray-600 hover:text-rose-600 dark:text-gray-300 dark:hover:text-rose-400',
        },
        "This isn't my account"
      )
  );
}
