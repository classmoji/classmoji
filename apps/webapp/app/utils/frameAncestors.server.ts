/**
 * Who may frame a webapp response (`frame-ancestors`), set on every response
 * by the root middleware:
 *
 *  - a confined launch session's student pages (its own classroom's
 *    `/student/<slug>` side): its course link's platform origins, plus this
 *    deployment's own hosts (`confinedFrameSources`). The root loader names
 *    them on the request's context (`allowFrameAncestors`);
 *  - a response whose route names its own `frame-ancestors` keeps it (the
 *    Ask Moji embed the pages and slides apps frame; the LTI embed page
 *    Coursera frames);
 *  - every other response: `'none'`, with `X-Frame-Options: DENY` (a full
 *    session, no session, the sign-in page, every LTI screen).
 */
import { createContext, type MiddlewareFunction, type RouterContextProvider } from 'react-router';
import {
  addFrameAncestors,
  confinedFrameSources,
  withFrameAncestors,
} from '@classmoji/utils/lti-frame';

/** The `frame-ancestors` sources the root loader allowed this request, or null (none). */
export const frameAncestorsContext = createContext<string[] | null>(null);

/**
 * Lets a confined session's student page be framed by its platform
 * (`platformOrigins`). With no context (a loader called outside React
 * Router) nothing is allowed, so the response keeps `'none'`.
 */
export function allowFrameAncestors(
  context: Readonly<RouterContextProvider> | undefined,
  platformOrigins: readonly string[]
) {
  if (!context) return;
  (context as RouterContextProvider).set(
    frameAncestorsContext,
    confinedFrameSources(platformOrigins)
  );
}

/** The root middleware: every response leaves with a deliberate `frame-ancestors`. */
export const frameAncestorsMiddleware: MiddlewareFunction<Response> = async ({ context }, next) =>
  withFrameAncestors(await next(), context.get(frameAncestorsContext) ?? []);

/**
 * The document entry's part (entry.server.tsx): the same rule on a document's
 * headers, for the documents React Router renders without running the root
 * middleware (a page that matches no route). A document the middleware does
 * run gets the same answer from both.
 */
export function documentFrameAncestors(
  headers: Headers,
  context: Readonly<RouterContextProvider> | undefined
) {
  addFrameAncestors(headers, context?.get(frameAncestorsContext) ?? []);
}
