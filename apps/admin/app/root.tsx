import { useEffect, useState } from 'react';
import {
  Links,
  Meta,
  Outlet,
  Scripts,
  ScrollRestoration,
  isRouteErrorResponse,
  useRouteError,
  useRouteLoaderData,
  type LoaderFunctionArgs,
} from 'react-router';
import { signOut } from '@classmoji/auth/client';
import { savedCodeUrls } from '@classmoji/services/code-exercises';
import { clearSavedCodeAt } from '@classmoji/ui-components/code-exercise-sign-out';
import { installClickBurst } from '@classmoji/ui-components/click-burst';
import {
  SENTRY_CONFIG_ELEMENT_ID,
  serializeSentryConfig,
  type SentryBrowserConfig,
} from '@classmoji/utils/sentry';
import { THEME_SCRIPT, useSystemTheme } from '~/hooks/useSystemTheme';
import { browserSentryConfig } from '~/utils/sentryConfig.server';
import { captureRouteError } from '~/utils/sentry.client';

import '@fontsource-variable/mona-sans';
import '~/styles/tailwind.css';

export const meta = () => [{ title: 'Admin · Classmoji' }];

/**
 * Deliberately auth-free: it runs before every child loader, including the ones
 * that throw 401/403, so the ErrorBoundary below still has a webapp URL to send
 * a rejected visitor to.
 *
 * `now` is the instant the server rendered at: ~/hooks/useNow hands it to
 * "how long ago" text while hydrating, so both renders say the same thing.
 *
 * `sentry` is the browser's error-tracking config (null when off), read by
 * entry.client.tsx from the block both documents render.
 */
export const loader = ({ context }: LoaderFunctionArgs) => ({
  webappUrl: process.env.WEBAPP_URL ?? 'http://localhost:3000',
  now: Date.now(),
  sentry: browserSentryConfig(context),
  // What signing out opens, to delete the exercise code kept on the device.
  savedCodeUrls: savedCodeUrls(),
});

/** The browser's Sentry settings as a JSON data block (not a script that runs). */
const SentryConfigScript = ({ config }: { config: SentryBrowserConfig | null | undefined }) =>
  config ? (
    <script
      type="application/json"
      id={SENTRY_CONFIG_ELEMENT_ID}
      dangerouslySetInnerHTML={{ __html: serializeSentryConfig(config) }}
    />
  ) : null;

const Document = ({ children }: { children: React.ReactNode }) => {
  // Follows the OS color scheme; see ~/hooks/useSystemTheme for why the
  // pre-paint script needs this companion.
  useSystemTheme();
  // The burst every click of a control gives (one document listener).
  useEffect(() => installClickBurst(), []);
  // Present unless the root loader itself threw.
  const sentry = useRouteLoaderData<typeof loader>('root')?.sentry;
  return (
    <html lang="en" suppressHydrationWarning>
      <head>
        <meta charSet="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        {/* Internal tool with account-takeover powers — keep it out of indexes. */}
        <meta name="robots" content="noindex, nofollow" />
        <Meta />
        <Links />
        <SentryConfigScript config={sentry} />
        <script dangerouslySetInnerHTML={{ __html: THEME_SCRIPT }} />
      </head>
      <body suppressHydrationWarning>
        {children}
        <ScrollRestoration />
        <Scripts />
      </body>
    </html>
  );
};

const App = () => (
  <Document>
    <Outlet />
  </Document>
);

export const ErrorBoundary = () => {
  const error = useRouteError();
  // The root loader takes no auth, so this survives a child loader throwing.
  const rootData = useRouteLoaderData<typeof loader>('root');
  const webappUrl = rootData?.webappUrl ?? 'http://localhost:3000';
  const [signingOut, setSigningOut] = useState(false);

  // 4xx (the 401/403 below) are skipped; real errors and 5xx are reported once.
  useEffect(() => captureRouteError(error), [error]);

  // Without this a rejected visitor is stuck: signed in as the wrong account,
  // no nav rendered, and no way to switch. Signing out drops the shared cookie
  // and returns them to the webapp's sign-in.
  const switchAccount = async () => {
    setSigningOut(true);
    try {
      await signOut();
      await clearSavedCodeAt(rootData?.savedCodeUrls);
    } finally {
      window.location.href = webappUrl;
    }
  };

  // requirePlatformAdmin throws bare 401/403 Responses. Render them here rather
  // than redirecting to the webapp's sign-in: a signed-in non-admin sent to
  // login would just bounce straight back and loop.
  if (isRouteErrorResponse(error)) {
    const denied = error.status === 401 || error.status === 403;
    return (
      <Document>
        <div className="min-h-screen flex items-center justify-center p-6">
          <div className="rounded-2xl bg-panel ring-1 ring-line p-8 max-w-md text-center">
            <h1 className="text-lg font-semibold text-ink-0 mb-2">
              {denied ? 'Not authorized' : `Error ${error.status}`}
            </h1>
            <p className="text-sm text-ink-2">
              {denied
                ? 'This tool is restricted to platform admins.'
                : (error.statusText ?? 'Something went wrong.')}
            </p>
            {denied ? (
              <div className="mt-5 flex items-center justify-center gap-3">
                <button
                  type="button"
                  onClick={switchAccount}
                  disabled={signingOut}
                  className="rounded-md border border-line px-3 py-1.5 text-sm text-ink-1 hover:bg-nav-hover transition-colors disabled:opacity-60"
                >
                  {signingOut ? 'Signing out…' : 'Sign in as someone else'}
                </button>
                <a
                  href={webappUrl}
                  className="text-sm text-ink-2 hover:text-ink-0 transition-colors"
                >
                  Back to Classmoji →
                </a>
              </div>
            ) : null}
          </div>
        </div>
      </Document>
    );
  }

  return (
    <Document>
      <div className="min-h-screen flex items-center justify-center p-6">
        <div className="rounded-2xl bg-panel ring-1 ring-line p-8 max-w-2xl">
          <h1 className="text-lg font-semibold text-ink-0 mb-2">Unexpected error</h1>
          {import.meta.env.MODE === 'development' && error instanceof Error ? (
            <pre className="text-xs text-ink-2 overflow-x-auto whitespace-pre-wrap">
              {error.stack ?? error.message}
            </pre>
          ) : null}
        </div>
      </div>
    </Document>
  );
};

export default App;
