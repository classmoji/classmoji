import { useEffect, useState } from 'react';
import { useFetcher } from 'react-router';

import { Button, Logo, Panel } from '@classmoji/ui-components';
import { ClassmojiService } from '@classmoji/services';
import { requestIp } from '@classmoji/services/address-code';
import type { Route } from './+types/route';

/**
 * Where the support confirmation link lands (apps/admin's Change address,
 * addressCode.service.ts): `/confirm-address#u=<user id>&t=<token>`. The user
 * id and token travel in the fragment, so no server log, error report or
 * Referer carries them; this page reads them in the browser.
 *
 * It needs no session: the person may be unable to sign in, and any browser,
 * signed in as anyone or not, works the same. Opening the page changes
 * nothing (a mail scanner that fetches the link confirms nothing): the page
 * asks the server what the link is for (`describe`) and shows the new
 * address with a Confirm button; only Confirm (`confirm`, a POST) changes the
 * address. Every `describe` and `confirm`, right link or wrong, counts
 * toward the per-IP try ceiling.
 */

export const headers = () => ({
  'Cache-Control': 'no-store',
  'X-Robots-Tag': 'noindex',
  'Referrer-Policy': 'no-referrer',
  'X-Frame-Options': 'DENY',
  'Content-Security-Policy': "frame-ancestors 'none'",
});

export const meta = () => [{ title: 'Confirm your address | Classmoji' }];

type Answer =
  | { state: 'describe'; newAddress: string }
  | { state: 'confirmed'; newAddress: string }
  | { state: 'refused'; message: string };

const INVALID_LINK_MESSAGE = 'This link has expired or was already used.';

const REFUSED_MESSAGES: Record<string, string> = {
  invalid: INVALID_LINK_MESSAGE,
  too_many_tries: 'Too many tries. Try again later.',
  address_taken: 'Another account now uses this address. Write to Classmoji support.',
  staff_powers: "This change can't be completed here. Write to Classmoji support.",
  launch_only: "This change can't be completed here. Write to Classmoji support.",
};

/** Public: the link itself is the proof. Its own tries are limited per IP by the service. */
export const action = async ({ request }: Route.ActionArgs): Promise<Answer> => {
  let body: { intent?: unknown; u?: unknown; t?: unknown };
  try {
    body = (await request.json()) as typeof body;
  } catch {
    return { state: 'refused', message: INVALID_LINK_MESSAGE };
  }
  const link = { userId: body.u, token: body.t, ip: requestIp(request) };

  if (body.intent === 'describe') {
    const result = await ClassmojiService.addressCode.describeSupportChange(link);
    return result.ok
      ? { state: 'describe', newAddress: result.newAddress }
      : { state: 'refused', message: REFUSED_MESSAGES[result.reason] };
  }

  if (body.intent === 'confirm') {
    // The service writes the user's own platform row after the change.
    const result = await ClassmojiService.addressCode.confirmSupportChange(link);
    return result.ok
      ? { state: 'confirmed', newAddress: result.newAddress }
      : { state: 'refused', message: REFUSED_MESSAGES[result.reason] };
  }

  return { state: 'refused', message: INVALID_LINK_MESSAGE };
};

/** The user id and token from the page's fragment, or null. */
const linkFromHash = (): { u: string; t: string } | null => {
  const params = new URLSearchParams(window.location.hash.replace(/^#/, ''));
  const u = params.get('u');
  const t = params.get('t');
  return u && t ? { u, t } : null;
};

const ConfirmAddress = () => {
  const describeFetcher = useFetcher<Answer>();
  const confirmFetcher = useFetcher<Answer>();
  const [link, setLink] = useState<{ u: string; t: string } | null | undefined>(undefined);

  useEffect(() => {
    const found = linkFromHash();
    setLink(found);
    if (found) {
      describeFetcher.submit(
        { intent: 'describe', ...found },
        { method: 'POST', encType: 'application/json' }
      );
    }
    // Runs once, on the page's first render in the browser.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const answer: Answer | undefined =
    confirmFetcher.data ??
    describeFetcher.data ??
    (link === null ? { state: 'refused', message: INVALID_LINK_MESSAGE } : undefined);
  const confirming = confirmFetcher.state !== 'idle';

  const confirm = () => {
    if (!link) return;
    confirmFetcher.submit(
      { intent: 'confirm', ...link },
      { method: 'POST', encType: 'application/json' }
    );
  };

  return (
    <main className="flex min-h-screen items-center justify-center bg-paper p-4">
      <Panel elevated className="w-full max-w-sm p-8 text-center">
        <div className="mb-5 flex justify-center">
          <Logo size={40} />
        </div>

        {!answer && <p className="text-sm text-ink-2">Checking your link…</p>}

        {answer?.state === 'describe' && (
          <>
            <h1 className="text-lg font-semibold text-ink-0">Confirm your new address</h1>
            <p className="mt-2 text-sm text-ink-2">
              Your Classmoji address will change to{' '}
              <span className="font-medium text-ink-0 break-all">{answer.newAddress}</span>.
            </p>
            <div className="mt-6">
              <Button
                variant="primary"
                className="w-full justify-center"
                onClick={confirm}
                disabled={confirming}
              >
                {confirming ? 'Confirming…' : 'Confirm'}
              </Button>
            </div>
          </>
        )}

        {answer?.state === 'confirmed' && (
          <>
            <h1 className="text-lg font-semibold text-ink-0">Your address is confirmed</h1>
            <p className="mt-2 text-sm text-ink-2">
              Your Classmoji address is now{' '}
              <span className="font-medium text-ink-0 break-all">{answer.newAddress}</span>.
            </p>
            <div className="mt-6">
              <a href="/" className="btn btn-primary w-full justify-center">
                Go to Classmoji
              </a>
            </div>
          </>
        )}

        {answer?.state === 'refused' && (
          <>
            <h1 className="text-lg font-semibold text-ink-0">This link can&rsquo;t be used</h1>
            <p className="mt-2 text-sm text-ink-2" role="alert">
              {answer.message}
            </p>
            <div className="mt-6">
              <a href="/" className="btn w-full justify-center">
                Go to Classmoji
              </a>
            </div>
          </>
        )}
      </Panel>
    </main>
  );
};

export default ConfirmAddress;
