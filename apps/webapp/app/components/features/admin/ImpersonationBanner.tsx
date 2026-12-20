import { Button } from 'antd';
import { IconUserOff } from '@tabler/icons-react';
import { useState } from 'react';
import { useNavigate } from 'react-router';
import { clearImpersonationReturn, takeImpersonationReturn } from '~/utils/impersonationReturn';

interface ImpersonationBannerProps {
  session?: {
    session?: { impersonatedBy?: string };
    user?: { name?: string; email?: string };
  } | null;
  /**
   * Set when the impersonation was started from the standalone admin app
   * (apps/admin), which drops a `cm_impersonation_origin=admin` cookie before
   * handing off. Such a session has no originating classroom, so the
   * slug-based return below has nothing to work with.
   */
  returnToAdminUrl?: string | null;
  /**
   * Scope the breadcrumb cookie was set with, so it can be deleted with a
   * matching domain. Null in bare development (host-only cookies).
   */
  impersonationCookieDomain?: string | null;
}

/**
 * Stop viewing as: a plain JSON POST with an empty body. Not through the auth client:
 * on a page whose address carries the signed query of an app authorization
 * (the consent page, say), the auth client adds it to every POST
 * (`oauthProviderClient`), and better-auth then either refuses the stop (an
 * expired query) or tries to resume that authorization with the admin's own
 * session after the stop already happened, and answers with an error.
 */
export const STOP_VIEWING_AS_PATH = '/api/auth/admin/stop-impersonating';

async function stopViewingAs(): Promise<void> {
  // better-auth accepts a POST only as JSON (415 otherwise). An empty object,
  // not the page's signed query, which the auth client would add.
  const res = await fetch(STOP_VIEWING_AS_PATH, {
    method: 'POST',
    credentials: 'include',
    headers: { 'content-type': 'application/json' },
    body: '{}',
  });
  if (res.ok) return;
  const body = (await res.json().catch(() => null)) as { message?: unknown } | null;
  throw new Error(
    typeof body?.message === 'string' && body.message
      ? body.message
      : 'Failed to stop impersonating'
  );
}

/** Name must match apps/admin's `ORIGIN_COOKIE`. */
const ORIGIN_COOKIE = 'cm_impersonation_origin';

const clearImpersonationOrigin = (cookieDomain?: string | null) => {
  const parts = [`${ORIGIN_COOKIE}=`, 'path=/', 'max-age=0', 'samesite=lax'];
  if (cookieDomain) parts.push(`domain=${cookieDomain}`);
  if (window.location.protocol === 'https:') parts.push('secure');
  document.cookie = parts.join('; ');
};

const ImpersonationBanner = ({
  session,
  returnToAdminUrl,
  impersonationCookieDomain,
}: ImpersonationBannerProps) => {
  const navigate = useNavigate();
  const [stopping, setStopping] = useState(false);

  // Check if this is an impersonation session
  const isImpersonating = session?.session?.impersonatedBy;

  if (!isImpersonating) {
    return null;
  }

  const handleStopImpersonating = async () => {
    setStopping(true);
    try {
      await stopViewingAs();

      // Clear the breadcrumb apps/admin dropped before handing off. It carries
      // max-age=3600, so leaving it set would make the NEXT impersonation --
      // including an ordinary classroom "View as" -- return to the admin app
      // too. Deleting a cookie requires the same domain and path it was set
      // with, hence impersonationCookieDomain coming down from the loader.
      clearImpersonationOrigin(impersonationCookieDomain);

      // Started from the standalone admin app: send them back there. Checked
      // first because such a session has no originating page in this app.
      // A full navigation, not navigate() — different origin.
      if (returnToAdminUrl) {
        clearImpersonationReturn();
        window.location.href = returnToAdminUrl;
        return;
      }

      // Return to the page the "View as" was started FROM, recorded at that
      // moment by rememberImpersonationReturn.
      //
      // This used to be inferred from the CURRENT pathname instead: parse a
      // class slug out of wherever the session had wandered to, then jump to
      // /admin/<slug>/staff or /admin/<slug>/students. Both halves were
      // guesses. An impersonated session can move between classrooms, and
      // /admin/:class/** is closed to non-owner navigation — so an actor who
      // owns the classroom they started in but is only a teacher or assistant
      // in the one they ended up in was sent to a page that refuses them, just
      // after their elevated session ended. The recorded origin is a page they
      // demonstrably could open, so it needs no such inference.
      //
      // This component is mounted at the root, under every prefix, so a
      // hard-coded /admin/... destination here was the general hazard rather
      // than one bad branch.
      const returnPath = takeImpersonationReturn();
      navigate(returnPath ?? '/select-organization');
    } catch (error: unknown) {
      console.error('[STOP_IMPERSONATE] Failed to stop impersonating:', error);
      setStopping(false);
    }
  };

  return (
    <>
      {/* Spacer to push content below the fixed banner */}
      <div className="h-14" />
      {/* System-level, so it stays pinned to the top of the viewport, but only
          as wide as what it says, in the tone of every other standing notice.
          The page colour under the tint keeps scrolled content from showing through. */}
      <div className="cm-banner cm-banner-amber fixed top-3 left-1/2 z-50 w-max max-w-[calc(100vw-1rem)] -translate-x-1/2 py-1.5! [background:linear-gradient(var(--amber-bg),var(--amber-bg)),var(--bg-page)]!">
        <IconUserOff size={18} />
        <span className="font-medium">
          You are viewing as: <strong>{session?.user?.name || session?.user?.email}</strong>
        </span>
        <Button
          type="primary"
          size="small"
          danger
          onClick={handleStopImpersonating}
          loading={stopping}
          className="ml-2"
        >
          Stop viewing
        </Button>
      </div>
    </>
  );
};

export default ImpersonationBanner;
