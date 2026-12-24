-- A learner's launch session marks whether its launch opened the whole class
-- (named no item) rather than one item. A new column on sessions, false by
-- default, so every existing session reads as a single item's.
BEGIN;

-- First, so the change cannot wait unbounded on the previous build, which
-- keeps serving while this runs.
SET LOCAL lock_timeout = '5s';

ALTER TABLE "sessions" ADD COLUMN "lti_whole_class" BOOLEAN NOT NULL DEFAULT false;

COMMIT;
