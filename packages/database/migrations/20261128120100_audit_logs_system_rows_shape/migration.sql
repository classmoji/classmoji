-- Audit log system rows (no user): the database now holds the rest of the
-- shape `recordSystem` writes. A row without a user carries no role
-- (audit_logs_system_role_check) and records a change, never a read or a
-- refusal: its action is CREATE, UPDATE, DELETE or COLLAB_CHECKPOINT, the
-- actions the audit service allows on a system row
-- (audit_logs_system_action_check). Rows with a user are not affected.
--
-- Neither check can evaluate to null: `IS [NOT] NULL` is always true or
-- false, and `action` is NOT NULL, so its IN test is too.
--
-- Additive for clients built against the previous schema: they always write a
-- user, so both checks hold for their rows.
--
-- Locks: one ALTER TABLE, so one ACCESS EXCLUSIVE lock on audit_logs, held to
-- COMMIT and taken under a 5 s lock_timeout (the migration fails rather than
-- queue behind a long transaction and stall every writer behind it). Both
-- CHECKs are added NOT VALID: catalog-only, they bind every row written from
-- now on without scanning the existing ones.

BEGIN;

SET LOCAL lock_timeout = '5s';

ALTER TABLE "audit_logs"
  ADD CONSTRAINT "audit_logs_system_role_check"
    CHECK ("user_id" IS NOT NULL OR "role" IS NULL) NOT VALID,
  ADD CONSTRAINT "audit_logs_system_action_check"
    CHECK ("user_id" IS NOT NULL OR "action" IN ('CREATE', 'UPDATE', 'DELETE', 'COLLAB_CHECKPOINT')) NOT VALID;

COMMIT;
