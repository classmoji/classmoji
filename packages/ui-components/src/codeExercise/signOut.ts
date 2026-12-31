/**
 * `@classmoji/ui-components/code-exercise-sign-out`: signing out deletes the
 * exercise code kept on the device. It is kept at the addresses of the pages
 * and slides apps, and signing out happens at others, so an app that signs out
 * opens both apps' signed-out page in a hidden frame and waits for them.
 */

/** What a signed-out page (`ClearSavedCode`) tells the app that framed it. */
export const SAVED_CODE_CLEARED = 'classmoji:saved-code-cleared';

/** The signed-out page's path in the pages and slides apps. */
export const SIGNED_OUT_PATH = '/code-exercises/signed-out';

/** One that does not answer may not keep anyone from leaving. */
const WAIT_MS = 5000;

function clearAt(url: string): Promise<void> {
  return new Promise(resolve => {
    const frame = document.createElement('iframe');
    const done = () => {
      clearTimeout(timer);
      window.removeEventListener('message', heard);
      frame.remove();
      resolve();
    };
    const heard = (event: MessageEvent) => {
      if (event.source !== frame.contentWindow || event.origin !== new URL(url).origin) return;
      if (event.data?.type === SAVED_CODE_CLEARED) done();
    };
    const timer = setTimeout(done, WAIT_MS);
    window.addEventListener('message', heard);
    frame.hidden = true;
    frame.title = 'Signing out';
    frame.src = url;
    document.body.append(frame);
  });
}

/** Call once the session has ended: a page that finds one keeps that user's code. */
export async function clearSavedCodeAt(urls: readonly string[] | null | undefined): Promise<void> {
  await Promise.all((urls ?? []).map(clearAt));
}
