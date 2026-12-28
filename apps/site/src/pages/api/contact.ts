import type { APIRoute } from 'astro';
// On Cloudflare the Worker's bindings; the Node build aliases this module to
// an empty stub (astro.config.mjs), so `env` is {} there and unused.
import { env } from 'cloudflare:workers';
import { createMemoryLimiter, type ContactBindings, type Runtime } from '../../lib/contactGuard';
import { contactConfig, handleContact } from '../../lib/contactHandler';

// The one route on this site that runs on the server; every page is still
// static. The route itself is src/lib/contactHandler.ts.
export const prerender = false;

// Fixed at build time (astro.config.mjs): Fly's Node server or a Cloudflare Worker.
const RUNTIME: Runtime = __CF_BUILD__ ? 'workerd' : 'node';

// A few messages per address per hour, in memory (per machine on Fly, per
// isolate on Workers, where the rate-limit bindings add per-minute limits).
const memory = createMemoryLimiter({ max: 5, windowMs: 60 * 60 * 1000 });

// The secrets (RESEND_API_KEY, TURNSTILE_*), read per request: process.env on
// Fly, and on Workers too (wrangler.jsonc: nodejs_compat fills it from secrets).
export const GET: APIRoute = () => contactConfig({ env: process.env });

export const POST: APIRoute = ({ request, clientAddress }) =>
  handleContact(request, {
    runtime: RUNTIME,
    env: process.env,
    memory,
    bindings: env as ContactBindings,
    clientAddress: () => clientAddress,
  });
