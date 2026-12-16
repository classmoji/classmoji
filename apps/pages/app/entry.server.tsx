/**
 * React Router's default Node server entry (`@react-router/dev`'s
 * `entry.server.node.tsx`), plus server-side error reports: `handleError`
 * (loader, action and render errors) and streaming render errors after the
 * shell. Both log exactly what the default did, then report; with Sentry off
 * (no `SENTRY_DSN`) the reports do nothing.
 *
 * Every document also says who may frame it (`documentFrameAncestors`), read
 * from the load context (`server/loadContext.ts`) the root middleware wrote.
 */

import { PassThrough } from 'node:stream';

import type { EntryContext, HandleErrorFunction, RouterContextProvider } from 'react-router';
import { createReadableStreamFromReadable } from '@react-router/node';
import { ServerRouter } from 'react-router';
import { isbot } from 'isbot';
import type { RenderToPipeableStreamOptions } from 'react-dom/server';
import { renderToPipeableStream } from 'react-dom/server';
import { reportRenderError, reportRouteError } from '@classmoji/utils/sentry-server';
import { documentFrameAncestors } from '~/utils/frameAncestors.server.ts';

export const streamTimeout = 5_000;

/**
 * Replaces React Router's default `handleError`: logs exactly what the
 * default logged, then reports real failures (`reportRouteError`). React
 * Router's mode is `NODE_ENV` under `@react-router/express`.
 */
export const handleError: HandleErrorFunction = (error, { request }) =>
  reportRouteError(error, request, { mode: process.env.NODE_ENV });

export default function handleRequest(
  request: Request,
  responseStatusCode: number,
  responseHeaders: Headers,
  routerContext: EntryContext,
  loadContext: RouterContextProvider
) {
  // Also on a document the root middleware never ran for (a page that matches
  // no route): every pages document names the hosts that may frame it.
  documentFrameAncestors(request, responseHeaders, loadContext);

  // https://httpwg.org/specs/rfc9110.html#HEAD
  if (request.method.toUpperCase() === 'HEAD') {
    return new Response(null, {
      status: responseStatusCode,
      headers: responseHeaders,
    });
  }

  return new Promise((resolve, reject) => {
    let shellRendered = false;
    const userAgent = request.headers.get('user-agent');

    // Ensure requests from bots and SPA Mode renders wait for all content to load before responding
    // https://react.dev/reference/react-dom/server/renderToPipeableStream#waiting-for-all-content-to-load-for-crawlers-and-static-generation
    const readyOption: keyof RenderToPipeableStreamOptions =
      (userAgent && isbot(userAgent)) || routerContext.isSpaMode ? 'onAllReady' : 'onShellReady';

    // Abort the rendering stream after the `streamTimeout` so it has time to
    // flush down the rejected boundaries
    let timeoutId: ReturnType<typeof setTimeout> | undefined = setTimeout(
      () => abort(),
      streamTimeout + 1000
    );

    const { pipe, abort } = renderToPipeableStream(
      <ServerRouter context={routerContext} url={request.url} />,
      {
        [readyOption]() {
          shellRendered = true;
          const body = new PassThrough({
            final(callback) {
              // Clear the timeout to prevent retaining the closure and memory leak
              clearTimeout(timeoutId);
              timeoutId = undefined;
              callback();
            },
          });
          const stream = createReadableStreamFromReadable(body);

          responseHeaders.set('Content-Type', 'text/html');

          pipe(body);

          resolve(
            new Response(stream, {
              headers: responseHeaders,
              status: responseStatusCode,
            })
          );
        },
        onShellError(error: unknown) {
          reject(error);
        },
        onError(error: unknown) {
          responseStatusCode = 500;
          // Log streaming rendering errors from inside the shell.  Don't log
          // errors encountered during initial shell rendering since they'll
          // reject and get logged in handleDocumentRequest.
          if (shellRendered) {
            console.error(error);
            // Reported here only: a shell error reaches handleError instead.
            // Not when the client went away or the stream timeout stopped it.
            reportRenderError(error, request);
          }
        },
      }
    );
  });
}
