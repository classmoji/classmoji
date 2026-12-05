BEGIN;

-- Owner memberships written before the first public release (2026-02-16)
-- that never recorded an acceptance.
UPDATE "classroom_memberships"
SET "has_accepted_invite" = true
WHERE "role" = 'OWNER'
  AND "has_accepted_invite" = false
  AND "created_at" < TIMESTAMP '2026-02-16 00:00:00';

COMMIT;
