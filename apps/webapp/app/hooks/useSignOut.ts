import { useRef, useState } from 'react';
import { useRouteLoaderData } from 'react-router';
import { signOut } from '@classmoji/auth/client';
import { clearSavedCodeAt } from '@classmoji/ui-components/code-exercise-sign-out';

/**
 * Signs out, deletes the exercise code this device keeps for the person, and
 * goes to `to`. `signingOut` is true from the call until the page is left: what
 * was pressed shows it, and a second call does nothing.
 */
export function useSignOut() {
  const root = useRouteLoaderData('root') as { savedCodeUrls?: string[] } | undefined;
  const started = useRef(false);
  const [signingOut, setSigningOut] = useState(false);

  const leaveFor = async (to: string = window.location.origin) => {
    if (started.current) return;
    started.current = true;
    setSigningOut(true);
    try {
      await signOut();
    } catch (error) {
      // The request never completed: still signed in, so it can be tried again.
      console.error('Could not sign out:', error);
      started.current = false;
      setSigningOut(false);
      return;
    }
    await clearSavedCodeAt(root?.savedCodeUrls);
    window.location.href = to;
  };

  return { signOut: leaveFor, signingOut };
}
