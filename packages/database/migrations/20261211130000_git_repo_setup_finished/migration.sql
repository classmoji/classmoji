-- When a student or team repo's set-up finished. The creating run claims the
-- row before the template is copied and anyone is given access, writing it
-- unset, and sets it once that is done; a row without it is re-run by Sync and
-- the release job, and no assignment is opened in it.
--
-- The default counts every other row as finished: the repos that exist today,
-- and any row an older worker writes while a deploy is under way (it wrote its
-- row only after access was given). CURRENT_TIMESTAMP is not volatile, so the
-- existing rows take it without a table rewrite.

BEGIN;

SET LOCAL lock_timeout = '5s';

ALTER TABLE "git_repos" ADD COLUMN "setup_finished_at" TIMESTAMP(3) DEFAULT CURRENT_TIMESTAMP;

COMMIT;
