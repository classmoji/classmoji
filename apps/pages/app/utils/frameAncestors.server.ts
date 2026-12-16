/**
 * Who may frame a reader document a confined launch session is served (a
 * page, or its classroom's page index, in its own classroom): its course
 * link's platform origins plus this deployment's own hosts
 * (`confinedFrameSources`, `@classmoji/utils/lti-frame`), since in the LMS page
 * the reader sits inside the webapp's frame. The root loader names them on the
 * request's context; the root middleware adds the directive.
 *
 * Every other response keeps the framing it has: the webapp frames the
 * reader for every signed-in user, the class site and `_render/page` send
 * their own `frame-ancestors`.
 */
import { createContext, type MiddlewareFunction, type RouterContextProvider } from 'react-router';
import { confinedFrameSources, withFrameAncestors } from '@classmoji/utils/lti-frame';
import { confinementOf } from '~/utils/confined.ts';

/** The `frame-ancestors` sources the root loader allowed this request, or null (unchanged). */
export const frameAncestorsContext = createContext<string[] | null>(null);

/** For a confined session's reader document: its platform may frame it. */
export function allowConfinedFrame(
  context: Readonly<RouterContextProvider> | undefined,
  authData: unknown
) {
  const confined = confinementOf(authData);
  if (!confined || !context) return;
  const sources = confinedFrameSources(confined.frameOrigins ?? []);
  (context as RouterContextProvider).set(frameAncestorsContext, sources);
}

/** The root middleware: a confined reader document leaves with its `frame-ancestors`. */
export const frameAncestorsMiddleware: MiddlewareFunction<Response> = async ({ context }, next) => {
  const response = await next();
  const sources = context.get(frameAncestorsContext);
  return sources ? withFrameAncestors(response, sources) : response;
};
