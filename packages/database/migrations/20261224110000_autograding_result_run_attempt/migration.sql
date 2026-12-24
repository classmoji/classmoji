BEGIN;

-- Which attempt of a CI run reported the result. The workflow retries its
-- post, so the ingest task skips a second report of the same attempt.
ALTER TABLE "autograding_results" ADD COLUMN "run_attempt" TEXT;

COMMIT;
