-- When an assignment's grades were last released to its students (null while
-- hidden). Null on a released row means the release predates this column or was
-- written by code that does not set it: readers fall back to the grading date.

BEGIN;

SET LOCAL lock_timeout = '5s';

ALTER TABLE "assignments" ADD COLUMN "grades_released_at" TIMESTAMP(3);

COMMIT;
