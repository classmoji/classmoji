import { useState } from 'react';
import { signOut } from '@classmoji/auth/client';

/**
 * The picker's "Sign in to Classmoji" for a browser holding a learner's
 * launch session: it signs that session out, then goes to `href` (the sign-in
 * page). A failed sign-out says so and stays on the picker, since the sign-in
 * page sends a launch session to its learner's class. `assign` opens an
 * address (the browser's own by default).
 */
export function SignOutThenSignIn({
  href,
  assign = to => window.location.assign(to),
}: {
  href: string;
  assign?: (to: string) => void;
}) {
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);

  const onClick = async () => {
    setBusy(true);
    setFailed(false);
    // better-auth's client answers an error response with `{ error }` and
    // rejects only when the request never completes.
    const result = await signOut().catch(() => null);
    if (!result || result.error) {
      setBusy(false);
      setFailed(true);
      return;
    }
    assign(href);
  };

  return (
    <>
      <button
        type="button"
        className="btn btn-primary w-full justify-center"
        disabled={busy}
        onClick={onClick}
      >
        Sign in to Classmoji
      </button>
      {failed ? (
        <p className="mt-3 text-center text-sm text-rose-ink" role="alert">
          Couldn&rsquo;t sign out of the learner session in this browser. Try again.
        </p>
      ) : null}
    </>
  );
}
