BEGIN;

-- Whether only an LMS launch joined this student to the class (false for every other way of joining).
ALTER TABLE "classroom_memberships" ADD COLUMN "enrolled_by_launch" BOOLEAN NOT NULL DEFAULT false;

COMMIT;
