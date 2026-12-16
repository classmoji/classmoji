/**
 * Who may frame a deck a confined launch session is served (a slide of its
 * own classroom): its course link's platform origins plus this deployment's
 * own hosts (`confinedFrameSources`, `@classmoji/utils/lti-frame`), since a
 * deck can sit inside a page inside the webapp in the LMS page. The root loader
 * names them on the request's context; `appContentSecurityPolicy` writes them.
 * Every other document keeps the framing it has (csp.server.ts).
 */
import { createContext, type RouterContextProvider } from 'react-router';
import { confinedFrameSources } from '@classmoji/utils/lti-frame';

/** The `frame-ancestors` sources the root loader allowed this request, or null (unchanged). */
export const frameAncestorsContext = createContext<string[] | null>(null);

/** For a confined session's deck: its platform may frame it. */
export function allowConfinedFrame(
  context: Readonly<RouterContextProvider> | undefined,
  confined: unknown
) {
  if (!context) return;
  const origins = (confined as { frameOrigins?: unknown } | null | undefined)?.frameOrigins;
  const platformOrigins = Array.isArray(origins)
    ? origins.filter((o): o is string => typeof o === 'string')
    : [];
  (context as RouterContextProvider).set(
    frameAncestorsContext,
    confinedFrameSources(platformOrigins)
  );
}
