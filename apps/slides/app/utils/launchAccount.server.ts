import { reportToken } from '@classmoji/auth/lti-report';
import { launchAccountView } from '@classmoji/services/lti-pairing';

/** What the deck's account line shows. */
export interface DeckLaunchAccount {
  name: string | null;
  masked: string | null;
  reportUrl: string | null;
}

/**
 * The account an LMS launch opened, as the deck's account line shows it: the
 * user's name, the account masked (never its address), and for a regular
 * account (not one an LMS launch made) the webapp's "This isn't my account"
 * page. Its link carries the token made for this launch (`t`, `reportToken`),
 * without which the page does not open, and comes back to the deck at its
 * address on this app's public origin (`slidesUrl`, else the request's).
 * Null unless the viewer is a confined launch session counted on this deck
 * (`assertSlideAccess`'s `launchId`).
 */
export async function deckLaunchAccount({
  launchId,
  userId,
  deckAddress,
  webappUrl,
  slidesUrl,
}: {
  launchId: string | null;
  userId: string | null;
  deckAddress: URL;
  webappUrl: string;
  slidesUrl: string | undefined;
}): Promise<DeckLaunchAccount | null> {
  if (!launchId || !userId) return null;
  const account = await launchAccountView(userId);
  if (account.launchOnly) return { name: account.name, masked: account.masked, reportUrl: null };
  const back = new URL(
    `${deckAddress.pathname}${deckAddress.search}`,
    slidesUrl || deckAddress.origin
  );
  const report = new URL('/lti/report', webappUrl);
  report.searchParams.set('return', back.toString());
  report.searchParams.set('t', reportToken(launchId));
  return { name: account.name, masked: account.masked, reportUrl: report.toString() };
}
