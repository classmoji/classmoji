/**
 * Who may frame a pages response a confined launch session is served: its
 * course link's platform origins plus this deployment's own hosts
 * (`confinedFrameSources`, `@classmoji/utils/lti-frame`), since in the LMS page
 * the reader sits inside the webapp's frame. Every root read that admits a
 * confined session names them on the request's context (`allowConfinedFrame`);
 * the root middleware adds the directive.
 *
 * Every other pages response names no `frame-ancestors`: any site may frame
 * it. A full session's cookie is `SameSite=Lax`, so a cross-site frame is
 * always signed out. The class site and `_render/page` send their own.
 */
import { createContext, type MiddlewareFunction, type RouterContextProvider } from 'react-router';
import { confinedFrameSources, withFrameAncestors } from '@classmoji/utils/lti-frame';
import { confinementOf } from '~/utils/confined.ts';

/** The `frame-ancestors` sources the root loader allowed this request, or null (unchanged). */
export const frameAncestorsContext = createContext<string[] | null>(null);

/**
 * The LMS origins of a confined session whose links stay in the frame (its
 * `frameOrigins`), or null (the root loader found none).
 */
export const keepInFrameContext = createContext<string[] | null>(null);

/**
 * For a response a confined session is served: only its platform and our own
 * hosts may frame it. Answers `authData` unchanged, so a read can pass
 * through it.
 */
export function allowConfinedFrame<T>(
  context: Readonly<RouterContextProvider> | undefined,
  authData: T
): T {
  const confined = confinementOf(authData);
  if (confined && context) {
    (context as RouterContextProvider).set(
      frameAncestorsContext,
      confinedFrameSources(confined.frameOrigins ?? [])
    );
    (context as RouterContextProvider).set(
      keepInFrameContext,
      confined.linksStayInFrame === true ? (confined.frameOrigins ?? []) : null
    );
  }
  return authData;
}

/** The root middleware: a confined session's response leaves with its platform's `frame-ancestors`. */
export const frameAncestorsMiddleware: MiddlewareFunction<Response> = async ({ context }, next) => {
  const response = await next();
  const sources = context.get(frameAncestorsContext);
  return sources ? withFrameAncestors(response, sources) : response;
};
