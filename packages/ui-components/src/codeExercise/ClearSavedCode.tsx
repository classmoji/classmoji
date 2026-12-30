import { useEffect } from 'react';
import { clearSavedCode, followClearedCode } from './savedCode.ts';
import { SAVED_CODE_CLEARED } from './signOut.ts';

/**
 * The signed-out page of an app that shows exercises (`SIGNED_OUT_PATH`):
 * deletes the code kept here for anyone but `user`, who is still signed in
 * when this was not opened by signing out.
 */
export function ClearSavedCode({ user }: { user: string | null }) {
  useEffect(() => {
    clearSavedCode(user)
      .catch(error => console.error('Could not clear saved code:', error))
      .finally(() => window.parent.postMessage({ type: SAVED_CODE_CLEARED }, '*'));
  }, [user]);
  return null;
}

/**
 * For the root of an app that shows exercises: someone else's code goes when
 * `user` is signed in, and an open exercise stops saving when its user signs
 * out in another tab. Null while nobody is known to be signed in (a public
 * page does not say, and a session can lapse), or someone is viewed as.
 */
export function useSavedCodeOf(user: string | null) {
  useEffect(() => {
    if (!user) return;
    clearSavedCode(user).catch(error => console.error('Could not clear saved code:', error));
  }, [user]);
  useEffect(followClearedCode, []);
}
