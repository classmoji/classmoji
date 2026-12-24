/**
 * Server-side error tracking, started before anything else in server.ts runs.
 *
 * Imported first by server.ts (ESM evaluates imports in order, so this runs
 * before Express, React Router or the database client are loaded). Reads
 * `SENTRY_DSN` from the environment: Fly secrets in production, the root
 * `.env` locally. Without it Sentry stays off and this does nothing.
 *
 * The server build's entry (app/entry.server.tsx, through
 * app/utils/sentry.server.ts) calls `initServerSentry('webapp')` again when
 * server.ts loads the build; the call is idempotent across module copies
 * (its state lives on `globalThis`), so that second call returns this one's
 * answer. `react-router dev` never loads this file: there the entry's call is
 * the first.
 */
import { initServerSentry } from '@classmoji/utils/sentry-node';

export const sentryEnabled = initServerSentry('webapp');
