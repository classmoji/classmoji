-- A notice to a student (or a team's members) when the teaching team comments
-- on their file upload submission's thread: a bell row, and an email unless
-- they turn it off.
--
-- The new enum value is not used inside this transaction.

BEGIN;

SET LOCAL lock_timeout = '5s';

ALTER TYPE "NotificationType" ADD VALUE IF NOT EXISTS 'SUBMISSION_COMMENT';

ALTER TABLE "notification_preferences"
  ADD COLUMN "email_submission_comment" BOOLEAN NOT NULL DEFAULT true;

COMMIT;
