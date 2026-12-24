-- Hand-in files go from the browser straight to the media bucket. Each upload
-- is reserved here first (`assignment_submission_uploads`): the row counts
-- toward the classroom's hand-in storage until the student hands it in (it
-- becomes an `assignment_submission_files` row) or it is swept.

BEGIN;

SET LOCAL lock_timeout = '5s';

CREATE TABLE "assignment_submission_uploads" (
    "id" TEXT NOT NULL,
    "classroom_id" TEXT NOT NULL,
    "assignment_id" TEXT NOT NULL,
    "student_id" TEXT NOT NULL,
    "filename" TEXT NOT NULL,
    "content_type" TEXT NOT NULL,
    "size_bytes" INTEGER NOT NULL,
    "storage_key" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "used_at" TIMESTAMP(3),

    CONSTRAINT "assignment_submission_uploads_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "assignment_submission_uploads_classroom_id_created_at_idx" ON "assignment_submission_uploads"("classroom_id", "created_at");
CREATE INDEX "assignment_submission_uploads_assignment_id_student_id_idx" ON "assignment_submission_uploads"("assignment_id", "student_id");

ALTER TABLE "assignment_submission_uploads" ADD CONSTRAINT "assignment_submission_uploads_classroom_id_fkey" FOREIGN KEY ("classroom_id") REFERENCES "classrooms"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "assignment_submission_uploads" ADD CONSTRAINT "assignment_submission_uploads_assignment_id_fkey" FOREIGN KEY ("assignment_id") REFERENCES "assignments"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "assignment_submission_uploads" ADD CONSTRAINT "assignment_submission_uploads_student_id_fkey" FOREIGN KEY ("student_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

COMMIT;
