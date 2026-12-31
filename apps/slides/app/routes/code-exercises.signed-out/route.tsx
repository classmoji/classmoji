import type { LoaderFunctionArgs } from 'react-router';
import { getAuthSession } from '@classmoji/auth/server';
import { ClearSavedCode } from '@classmoji/ui-components/code-exercise';

/**
 * PUBLIC. Opened in a hidden frame by an app that has just signed someone out:
 * deletes the exercise code this device keeps for anyone not signed in. A
 * session that cannot be read fails the request, and nothing is deleted.
 */
export const loader = async ({ request }: LoaderFunctionArgs) => {
  const session = await getAuthSession(request, { allowConfined: true });
  return { user: session?.userId ?? null };
};

export default function SignedOut({ loaderData }: { loaderData: { user: string | null } }) {
  return <ClearSavedCode user={loaderData.user} />;
}
