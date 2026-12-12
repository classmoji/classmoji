-- When a student or team repo's set-up finished. The creating run claims the
-- row before the template is copied and anyone is given access, and marks it
-- here once that is done; a row without the mark is re-run by Sync and the
-- release job, and no assignment is opened in it.
--
-- Every repo that exists today counts as finished: its row was written only
-- after access was given.
BEGIN;

ALTER TABLE "git_repos" ADD COLUMN "setup_finished_at" TIMESTAMP(3);

UPDATE "git_repos" SET "setup_finished_at" = "created_at" WHERE "setup_finished_at" IS NULL;

COMMIT;
