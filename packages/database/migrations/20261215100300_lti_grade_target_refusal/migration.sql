-- The score an LMS last refused for a grade target, and when: the daily
-- reconcile run does not send that same score to it again. New nullable
-- columns only.
BEGIN;

-- First, so the change cannot wait unbounded on the previous build, which
-- keeps serving while this runs.
SET LOCAL lock_timeout = '5s';

ALTER TABLE "lti_grade_targets"
  ADD COLUMN "refused_score" DOUBLE PRECISION,
  ADD COLUMN "refused_at" TIMESTAMP(3);

COMMIT;
