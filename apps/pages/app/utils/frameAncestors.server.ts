/**
 * Who may frame a reader document a confined launch session is served (a
 * page, or its classroom's page index, in its own classroom): its course
 * link's platform origins plus this deployment's own hosts
 * (`confinedFrameSources`, `@classmoji/utils/lti-frame`), since in the LMS page
 * the reader sits inside the webapp's frame. The root loader names them on the
 * request's context; the root middleware adds the directive.
 *
 * Every other pages response names the hosts that may frame it: `'self'`
 * plus this deployment's own webapp, pages and slides hosts (the webapp docks
 * the reader and the page editor in a frame). The class site and
 * `_render/page` send their own `frame-ancestors` and are left as they are.
 */
import { createContext, type MiddlewareFunction, type RouterContextProvider } from 'react-router';
import {
  addFrameAncestors,
  confinedFrameSources,
  withFrameAncestors,
} from '@classmoji/utils/lti-frame';
import { confinementOf } from '~/utils/confined.ts';

/** Paths whose routes name their own framing (the class site's `/_site` tree, `_render/page`). */
const OWN_FRAMING_PREFIXES = ['/_site', '/_render'];

const namesOwnFraming = (pathname: string) =>
  OWN_FRAMING_PREFIXES.some(prefix => pathname === prefix || pathname.startsWith(`${prefix}/`));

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

/**
 * The root middleware: a confined reader document leaves with its platform's
 * `frame-ancestors`; every other response with this deployment's own hosts,
 * unless its route named its own.
 */
export const frameAncestorsMiddleware: MiddlewareFunction<Response> = async (
  { context, request },
  next
) => {
  const response = await next();
  const sources = context.get(frameAncestorsContext);
  if (sources) return withFrameAncestors(response, sources);
  if (namesOwnFraming(new URL(request.url).pathname)) return response;
  return withFrameAncestors(response, confinedFrameSources([]));
};

/**
 * The document entry's part (entry.server.tsx): the same rule on a document's
 * headers, for the documents React Router renders without running the root
 * middleware (a page that matches no route). A document the middleware does
 * run gets the same answer from both.
 */
export function documentFrameAncestors(
  request: Request,
  headers: Headers,
  context: Readonly<RouterContextProvider> | undefined
) {
  const sources = context?.get(frameAncestorsContext) ?? null;
  if (sources) return addFrameAncestors(headers, sources);
  if (namesOwnFraming(new URL(request.url).pathname)) return;
  addFrameAncestors(headers, confinedFrameSources([]));
}
