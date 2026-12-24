-- A classroom whose students need no Github or Gitlab account: they join and
-- work with their Classmoji account alone. Existing classrooms keep git for
-- students (the default).

BEGIN;

-- Give up, not queue every read of the table, if it is held.
SET LOCAL lock_timeout = '5s';

ALTER TABLE "classrooms" ADD COLUMN "students_use_git" BOOLEAN NOT NULL DEFAULT true;

COMMIT;
