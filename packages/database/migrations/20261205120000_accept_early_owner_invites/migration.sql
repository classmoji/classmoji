BEGIN;

-- Owner memberships written before the first public release (2026-02-16)
-- that never recorded an acceptance.
--
-- First, a classroom with no plan owner in which this migration accepts an
-- owner gets the oldest owner accepted once it has run (membership
-- `created_at`, then `id`), the rule `pickEffectivePlanOwner` and
-- 20261021200000_classroom_plan_owner use. It runs before the acceptance so
-- it can still tell those classrooms by their pending rows.
UPDATE "classrooms" c
SET "plan_owner_id" = o."user_id"
FROM (
  SELECT DISTINCT ON (m."classroom_id") m."classroom_id", m."user_id"
  FROM "classroom_memberships" m
  WHERE m."role" = 'OWNER'
    AND (m."has_accepted_invite" = true
      OR m."created_at" < TIMESTAMP '2026-02-16 00:00:00')
  ORDER BY m."classroom_id", m."created_at" ASC, m."id" ASC
) o
WHERE o."classroom_id" = c."id"
  AND c."plan_owner_id" IS NULL
  AND EXISTS (
    SELECT 1
    FROM "classroom_memberships" p
    WHERE p."classroom_id" = c."id"
      AND p."role" = 'OWNER'
      AND p."has_accepted_invite" = false
      AND p."created_at" < TIMESTAMP '2026-02-16 00:00:00'
  );

UPDATE "classroom_memberships"
SET "has_accepted_invite" = true
WHERE "role" = 'OWNER'
  AND "has_accepted_invite" = false
  AND "created_at" < TIMESTAMP '2026-02-16 00:00:00';

COMMIT;
