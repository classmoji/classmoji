-- The hourly deadline run's mark on each LMS grade target: the passed
-- deadline (with the student's bought hours) it last handled, so it never
-- queues the same deadline twice. A new nullable column only.
BEGIN;

-- First, so the change cannot wait unbounded on the previous build, which
-- keeps serving while this runs.
SET LOCAL lock_timeout = '5s';

ALTER TABLE "lti_grade_targets" ADD COLUMN "deadline_handled_for" TIMESTAMP(3);

COMMIT;
