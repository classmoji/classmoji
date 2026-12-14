// First: NODE_ENV's default, read by the libraries below as they load.
import { nodeEnv } from './server/productionEnv.ts';
// Then: starts server-side error tracking before anything else loads.
import { sentryEnabled } from './server/sentry.ts';

import path from 'node:path';
import { pathToFileURL } from 'node:url';
import express from 'express';
import compression from 'compression';
import { createRequestHandler } from '@react-router/express';
import { setupExpressErrorHandler } from '@classmoji/utils/sentry-node';
import { requestLogger } from './server/requestLog.ts';

/**
 * The webapp's production server: what react-router-serve did (compression,
 * the static files with its cache headers, its request log, the React Router
 * handler), plus the one-hop proxy trust Fly needs and a request log that
 * keeps LTI query strings out (server/requestLog.ts).
 *
 * Production only. `npm run dev` runs `react-router dev`, not this file.
 * Runs as TypeScript through Node's type stripping, from the directory that
 * holds `build/` (apps/webapp locally, /app in the image).
 */

const buildDir = path.join(import.meta.dirname, 'build');
const clientDir = path.join(buildDir, 'client');

const app = express();
app.disable('x-powered-by');

// Exactly one hop, the Fly proxy; never `true`. With it `request.url` carries
// the scheme the browser used (X-Forwarded-Proto), so it is `https://…` in
// production. Client IPs are read from `fly-client-ip`, not from Express.
app.set('trust proxy', 1);

// Trusting the proxy also makes @react-router/express build `request.url`
// from X-Forwarded-Host, which a client can send. Dropped before anything
// reads it, so the host is the Host header's, as it was without proxy trust.
app.use((req, _res, next) => {
  delete req.headers['x-forwarded-host'];
  next();
});

app.use(compression());

// Fingerprinted build assets: cached for a year, never revalidated.
app.use(
  '/assets',
  express.static(path.join(clientDir, 'assets'), { immutable: true, maxAge: '1y' })
);
// The rest of build/client (favicon and other public files): revalidated on
// every use (`max-age=0`), as react-router-serve served them.
app.use(express.static(clientDir));
app.use('/.well-known', express.static(path.join(clientDir, '.well-known')));

// After the static handlers, so only requests that reach the router are logged.
app.use(requestLogger());

// React Router's own checks run inside this handler unchanged: the action
// origin check (`allowedActionOrigins`, baked into the build from
// react-router.config.js) applies to document and `.data` submissions only;
// resource routes (no default export, no ErrorBoundary) answer their own POSTs.
const build = await import(pathToFileURL(path.join(buildDir, 'server', 'index.js')).href);
app.all('/{*splat}', createRequestHandler({ build, mode: nodeEnv }));

// After every route: reports an error that reaches Express (one the React
// Router handler did not answer itself) and passes it on with next(error), so
// Express's own handler still sends the response it always did.
if (sentryEnabled) setupExpressErrorHandler(app);

const port = Number(process.env.PORT) || 3000;
const host = process.env.HOST;
const onListen = (error?: Error) => {
  if (error) throw error;
  process.stdout.write(`[webapp] http://${host ?? 'localhost'}:${port}\n`);
};
const server = host ? app.listen(port, host, onListen) : app.listen(port, onListen);

for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.once(signal, () => {
    server.close(error => {
      if (error) console.error(error);
    });
  });
}
