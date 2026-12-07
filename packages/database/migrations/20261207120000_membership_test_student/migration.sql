BEGIN;

-- A STUDENT membership that is the class creator's own "Student view".
ALTER TABLE "classroom_memberships" ADD COLUMN "is_test_student" BOOLEAN NOT NULL DEFAULT false;

COMMIT;
