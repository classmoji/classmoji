/**
 * The one place a retired LTI tool key loses its private half
 * (`lti_tool_keys.private_key`). Called only where a key is made
 * (`createToolKey` in `@classmoji/auth/lti-tool-key`) and where one is picked
 * to sign: never on a read that only lists or publishes the keys (the public
 * `GET /lti/jwks.json`, apps/admin's list), so nothing a visitor can trigger
 * writes. A key past its `retired_at` signs nothing whether or not its half
 * is still stored.
 */

import type getPrisma from '@classmoji/database';

type ToolKeyWriter = Pick<ReturnType<typeof getPrisma>, 'ltiToolKey'>;

/** Deletes the private half of every key retired by `now` (one statement; batch or interactive). */
export const dropRetiredPrivateHalves = (now: Date, db: ToolKeyWriter) =>
  db.ltiToolKey.updateMany({
    where: { retired_at: { lte: now }, private_key: { not: null } },
    data: { private_key: null },
  });
