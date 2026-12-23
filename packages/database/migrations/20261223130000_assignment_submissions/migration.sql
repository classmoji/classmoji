-- SUBMISSION assignments: students hand in text and/or files through
-- Classmoji itself (no git), and the teaching team grades them on the
-- classroom's scale. One `assignment_submissions` row per (assignment,
-- student); `assignment_submission_files` keeps each file's name, type, size
-- and where its bytes are in the media bucket.
--
-- The new enum value is not usable inside this transaction, so the type
-- check compares the column as text.

BEGIN;

SET LOCAL lock_timeout = '5s';

ALTER TYPE "AssignmentType" ADD VALUE IF NOT EXISTS 'SUBMISSION';

-- Exactly one target, matching the kind; a SUBMISSION assignment has none.
ALTER TABLE "assignments" DROP CONSTRAINT "assignments_type_target";
ALTER TABLE "assignments" ADD CONSTRAINT "assignments_type_target" CHECK (
  ("type"::text = 'REPO' AND "repository_id" IS NOT NULL AND "quiz_id" IS NULL AND "form_id" IS NULL) OR
  ("type"::text = 'QUIZ' AND "quiz_id" IS NOT NULL AND "repository_id" IS NULL AND "form_id" IS NULL) OR
  ("type"::text = 'FORM' AND "form_id" IS NOT NULL AND "repository_id" IS NULL AND "quiz_id" IS NULL) OR
  ("type"::text = 'SUBMISSION' AND "repository_id" IS NULL AND "quiz_id" IS NULL AND "form_id" IS NULL)
);

CREATE TABLE "assignment_submissions" (
    "id" TEXT NOT NULL,
    "assignment_id" TEXT NOT NULL,
    "student_id" TEXT NOT NULL,
    "classroom_id" TEXT NOT NULL,
    "body" TEXT NOT NULL DEFAULT '',
    "submitted_at" TIMESTAMP(3) NOT NULL,
    "first_submitted_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "submit_count" INTEGER NOT NULL DEFAULT 1,
    "is_late_override" BOOLEAN NOT NULL DEFAULT false,
    "grade_emoji" TEXT,
    "graded_by_id" TEXT,
    "graded_at" TIMESTAMP(3),
    "feedback" TEXT,
    "feedback_by_id" TEXT,
    "feedback_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "assignment_submissions_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "assignment_submission_files" (
    "id" TEXT NOT NULL,
    "submission_id" TEXT NOT NULL,
    "filename" TEXT NOT NULL,
    "content_type" TEXT NOT NULL,
    "size_bytes" INTEGER NOT NULL,
    "storage_key" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "assignment_submission_files_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "assignment_submissions_assignment_id_student_id_key" ON "assignment_submissions"("assignment_id", "student_id");
CREATE INDEX "assignment_submissions_classroom_id_idx" ON "assignment_submissions"("classroom_id");
CREATE INDEX "assignment_submissions_student_id_idx" ON "assignment_submissions"("student_id");
CREATE INDEX "assignment_submission_files_submission_id_idx" ON "assignment_submission_files"("submission_id");

ALTER TABLE "assignment_submissions" ADD CONSTRAINT "assignment_submissions_assignment_id_fkey" FOREIGN KEY ("assignment_id") REFERENCES "assignments"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "assignment_submissions" ADD CONSTRAINT "assignment_submissions_student_id_fkey" FOREIGN KEY ("student_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "assignment_submissions" ADD CONSTRAINT "assignment_submissions_classroom_id_fkey" FOREIGN KEY ("classroom_id") REFERENCES "classrooms"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "assignment_submissions" ADD CONSTRAINT "assignment_submissions_graded_by_id_fkey" FOREIGN KEY ("graded_by_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "assignment_submissions" ADD CONSTRAINT "assignment_submissions_feedback_by_id_fkey" FOREIGN KEY ("feedback_by_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "assignment_submission_files" ADD CONSTRAINT "assignment_submission_files_submission_id_fkey" FOREIGN KEY ("submission_id") REFERENCES "assignment_submissions"("id") ON DELETE CASCADE ON UPDATE CASCADE;

COMMIT;
