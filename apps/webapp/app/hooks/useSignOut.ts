import { useCallback } from 'react';
import { useRouteLoaderData } from 'react-router';
import { signOut } from '@classmoji/auth/client';
import { clearSavedCodeAt } from '@classmoji/ui-components/code-exercise-sign-out';

/**
 * Signs out, and deletes the exercise code this device keeps for the person.
 * The caller then leaves the page.
 */
export function useSignOut(): () => Promise<void> {
  const root = useRouteLoaderData('root') as { savedCodeUrls?: string[] } | undefined;
  const urls = root?.savedCodeUrls;
  return useCallback(async () => {
    await signOut();
    await clearSavedCodeAt(urls);
  }, [urls]);
}
