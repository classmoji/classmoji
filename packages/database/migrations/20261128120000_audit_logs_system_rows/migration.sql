-- Audit log rows written by a scheduled job or a webhook: no user, and
-- `data.actor` = 'system' with `data.tool` naming the job or webhook.
--
-- `user_id` may now be null, but only on such a row, and a row with a user
-- never carries the marker (audit_logs_system_actor_check: a null user if and
-- only if `data->>'actor'` is 'system'; COALESCE keeps it false, never null,
-- when `data` is null, has no `actor`, or is not an object). The role check is
-- widened so a system row needs no role; every other row keeps the rule it
-- had (a role, or ACCESS_DENIED). Its new term is `user_id IS NULL`, always
-- true or false, so it cannot let a null-role row with a user through.
--
-- The foreign key to users is unchanged (ON DELETE CASCADE): deleting a user
-- still deletes that user's rows and leaves system rows alone. Deleting a
-- classroom still deletes all of its rows, system rows included.
--
-- Additive for clients built against the previous schema: they always write a
-- user and never write the marker, so both checks hold for their rows, and no
-- row without a user exists until a later release writes one.
--
-- Locks: one ALTER TABLE, so one ACCESS EXCLUSIVE lock on audit_logs, held
-- to COMMIT and taken under a 5 s lock_timeout (the migration fails rather
-- than queue behind a long transaction and stall every writer behind it).
-- Everything under it is catalog-only: DROP NOT NULL scans nothing, dropping
-- a CHECK scans nothing, and both CHECKs are added NOT VALID, so they bind
-- every row written from now on without scanning the existing ones. Those all
-- have a user and no marker (user_id was NOT NULL until this statement, and
-- nothing wrote `actor`), so none breaks either check.

BEGIN;

SET LOCAL lock_timeout = '5s';

ALTER TABLE "audit_logs"
  ALTER COLUMN "user_id" DROP NOT NULL,
  DROP CONSTRAINT "audit_logs_role_required_check",
  ADD CONSTRAINT "audit_logs_role_required_check"
    CHECK ("role" IS NOT NULL OR "action" = 'ACCESS_DENIED' OR "user_id" IS NULL) NOT VALID,
  ADD CONSTRAINT "audit_logs_system_actor_check"
    CHECK (("user_id" IS NULL) = COALESCE("data"->>'actor' = 'system', false)) NOT VALID;

COMMIT;
