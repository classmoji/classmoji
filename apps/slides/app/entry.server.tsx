/**
 * React Router's default Node server entry, plus a Content-Security-Policy:
 * every document gets a fresh nonce, carried by React's own inline scripts
 * (`renderToPipeableStream`), React Router's (`ServerRouter`) and the root's
 * (through `NonceContext`), and named in the policy header (csp.server.ts).
 *
 * Also server-side error reports: `handleError` (loader, action and render
 * errors) and streaming render errors after the shell. Both log exactly what
 * the default did, then report; with Sentry off (no `SENTRY_DSN`) the reports
 * do nothing.
 */

import { randomBytes } from 'node:crypto';
import { PassThrough } from 'node:stream';
import { createElement } from 'react';

import type { EntryContext, HandleErrorFunction, RouterContextProvider } from 'react-router';
import { createReadableStreamFromReadable } from '@react-router/node';
import { ServerRouter } from 'react-router';
import { isbot } from 'isbot';
import type { RenderToPipeableStreamOptions } from 'react-dom/server';
import { renderToPipeableStream } from 'react-dom/server';
import { reportRenderError, reportRouteError } from '@classmoji/utils/sentry-server';

import { NonceContext } from '~/utils/cspNonce';
import { appContentSecurityPolicy, cspHeaderName } from '~/utils/csp.server';
import { frameAncestorsContext } from '~/utils/frameAncestors.server';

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
  // https://httpwg.org/specs/rfc9110.html#HEAD
  if (request.method.toUpperCase() === 'HEAD') {
    return new Response(null, {
      status: responseStatusCode,
      headers: responseHeaders,
    });
  }

  const nonce = randomBytes(16).toString('base64');
  const policyHeader = cspHeaderName();
  if (!responseHeaders.has(policyHeader)) {
    responseHeaders.set(
      policyHeader,
      appContentSecurityPolicy({
        nonce,
        url: new URL(request.url),
        // A confined launch session's deck: framed by its platform (root.server.ts).
        frameAncestors: loadContext?.get(frameAncestorsContext) ?? null,
      })
    );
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
      createElement(
        NonceContext.Provider,
        { value: nonce },
        createElement(ServerRouter, { context: routerContext, url: request.url, nonce })
      ),
      {
        nonce,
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
